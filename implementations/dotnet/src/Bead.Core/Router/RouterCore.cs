using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text;

namespace Bead;

/// <summary>How a router's core is built, beyond its port.</summary>
internal sealed record RouterCoreOptions
{
    /// <summary>What it reads, writes and holds by; <see cref="RouterLimits.Default"/> when none.</summary>
    public RouterLimits? Limits { get; init; }

    /// <summary>The last call id it draws before its first again; its side's last when none.</summary>
    public uint? LastCallId { get; init; }

    /// <summary>What its timers run on; the system's clock when none.</summary>
    public TimeProvider? Clock { get; init; }

    /// <summary>
    /// What it counts its calls and its notifications through, at its gates (spec/debugging.md
    /// 7.1): its router's, attached to the registry that router was given; none counts nothing.
    /// </summary>
    internal RouterSeries? Metrics { get; init; }

    /// <summary>
    /// Where resolvers run: the thread pool when none. A test runs them on the router's own
    /// scheduler, so it knows when everything settled.
    /// </summary>
    internal TaskScheduler? ResolverScheduler { get; init; }

    /// <summary>The scheduler the core runs on; one of its own when none.</summary>
    internal SerialScheduler? Scheduler { get; init; }
}

/// <summary>
/// What both sides of a router do alike: write what goes out, take what comes in — read, checked,
/// traced, then dispatched by kind — pair each result and failure with its request by call id, send
/// a payload too large for one envelope as a transfer and put together one that comes as a transfer,
/// and hand each request to the resolver registered for it. What sets a side apart is its port.
/// Everything it holds is touched on its own serial scheduler, as Bead's TypeScript core is on its one thread;
/// its public methods may be called from any thread.
/// </summary>
internal sealed partial class RouterCore : IDisposable
{
    // constants

    /// <summary>Why a call made once its router was disposed fails unsent.</summary>
    internal const string Disposed = "the router was disposed";

    // what a relay that does not verify takes at step 1 of section 14.3: none and OPAQUE it resolves,
    // a JWT and an ELSEWHERE it forwards
    private static readonly CredentialScheme[] ForwardedSchemes = [CredentialScheme.Opaque, CredentialScheme.Jwt, CredentialScheme.Elsewhere];

    private readonly IRouterCorePort _port;
    private readonly RouterSide _side;
    private readonly RouterWriter _writer;
    private readonly PayloadPlacement _placement;
    private readonly TimeProvider _clock;

    // what it holds is timed on this one: a timer its clock does not let go of keeps no call from
    // settling
    private readonly TimeProvider _timing;
    private readonly TaskScheduler _resolverScheduler;
    private readonly ReceivingTransfers _receivings;
    private readonly SendingTransfers _sendings = new();
    private readonly RouterRequester _requester;
    private readonly AnsweringCalls _answeringCalls;

    // what registers a resolver, one thread at a time, held through resolvers registered together
    private readonly Lock _registering = new();

    // the resolvers registered together, none otherwise; under the lock
    private Dictionary<ProcedureAddress, Registered>? _together;

    // ! replaced whole as resolvers are registered together: a request reads it without the lock, and
    // meets all of them or none. One registered alone goes in the table as it is
    private volatile ResolverTable _resolvers = new();

    // the handler each request was routed to, by the very header dispatched
    private readonly ConditionalWeakTable<RequestHeader, IRequestHandler> _handlers = [];

    // the failure the router answered each request dispatched with in its resolver's place, by the
    // very header dispatched, never one its resolver answered: what its resolver's answer tells
    // (spec/debugging.md 4.2); read from the resolver's thread
    private readonly ConditionalWeakTable<RequestHeader, Failure> _failuresAnswered = [];

    // what it counts through, at its gates: its router's; none when its router was given no registry
    private readonly RouterSeries? _metrics;

    // ! two marks, never one (decision 0045): the handle's, set at once by its dispose, read where
    // an operation enters from the application; the state's, set by the dispose's own job, read by
    // what skips an answer, gates a send and sends a cancel, so the skip and the gate always agree
    private volatile bool _isDisposed;
    private bool _isStateDisposed;

    // the tokens of the calls made and not ended, which a close and the handle's mark read
    private readonly CallSignals _signals = new();

    // what its server heard of the message the turn running now takes
    private Heard _taking;

    // how many requests it took to their credential, read and drawn on its scheduler
    private long _taken;

    /// <summary>A core for the side <paramref name="port"/> is, with its options.</summary>
    public RouterCore(IRouterCorePort port, RouterCoreOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(port);

        _port = port;
        _side = port.Side;
        Limits = (options?.Limits ?? RouterLimits.Default).Validate();
#pragma warning disable RS0030 // the clock given defaults to the platform's, read where the stack starts
        _clock = options?.Clock ?? TimeProvider.System;
        _timing = new GuardedClock(_clock, (reason) =>
        {
            Post(() =>
            {
                _port.Report(reason, null);
            });
        });
#pragma warning restore RS0030
        Loop = options?.Scheduler ?? new SerialScheduler();
        Loop.OnUnhandled = (exception) =>
        {
            _port.Report(exception, null);
        };
        _resolverScheduler = options?.ResolverScheduler ?? TaskScheduler.Default;
        _metrics = options?.Metrics;

        _writer = new RouterWriter(_port, new RouterWriter.Options
        {
            Limits = Limits,
            IsDisposed = () =>
            {
                return _isStateDisposed;
            },
        });

        _placement = new PayloadPlacement(Limits);
        _receivings = new ReceivingTransfers(new ReceivingTransfersOptions
        {
            Limits = Limits,
            PayloadBytesPerChunk = _placement.PayloadBytesPerChunk,
            Post = Post,
            SendCredit = (call, creditEnd) =>
            {
                _writer.SendReporting(
                    new Envelope { Header = new CreditHeader { CallId = call.CallId, CreditEnd = creditEnd } },
                    call.ConnectionHandle);
            },
            Clock = _timing,
            OnUnarmed = _port.Report,
        });

        _requester = new RouterRequester(new RequesterPort(this), new RouterRequester.Options
        {
            Side = _side,
            Clock = _timing,
            Limits = Limits,
            Metrics = _metrics,
            LastCallId = options?.LastCallId,
            Writer = _writer,
            Placement = _placement,
            Receivings = _receivings,
            Sendings = _sendings,
        });
        _answeringCalls = new AnsweringCalls(new AnsweringCallsOptions
        {
            Limits = Limits,
            OnRemove = (receiving) =>
            {
                _receivings.Close(receiving.Transfer);
            },

            // a transfer whose call's resolver outlives the call keeps a place until that resolver
            // settles (spec 12.3)
            OnOutlive = (transfer) =>
            {
                _receivings.Outlive(transfer);
            },
            OnSettle = (transfer) =>
            {
                _receivings.Settle(transfer);
            },
            Post = Post,
            Clock = _timing,
            OnUnarmed = _port.Report,
        });
    }

    /// <summary>What it reads, writes and holds by.</summary>
    public RouterLimits Limits { get; }

    /// <summary>What its timers run on.</summary>
    public TimeProvider Clock
    {
        get
        {
            return _clock;
        }
    }

    /// <summary>Its clock, its timers never throwing as they are let go of: what one throws is reported in a turn of its own.</summary>
    internal TimeProvider Timing
    {
        get
        {
            return _timing;
        }
    }

    /// <summary>Which side it is.</summary>
    public RouterSide Side
    {
        get
        {
            return _side;
        }
    }

    /// <summary>
    /// Whether it was disposed, from the dispose on: what is made after it fails unsent, and what it
    /// holds is let go in the dispose's own job, behind what came before it.
    /// </summary>
    public bool IsDisposed
    {
        get
        {
            return _isDisposed;
        }
    }

    /// <summary>Whether its dispose's own job has run, read on its scheduler.</summary>
    internal bool IsStateDisposed
    {
        get
        {
            return _isStateDisposed;
        }
    }

    /// <summary>The scheduler everything the core holds is touched on.</summary>
    internal SerialScheduler Loop { get; }

    /// <summary>What its server heard of the message the turn running now takes; nothing in another turn.</summary>
    internal Heard Taking
    {
        get
        {
            return _taking;
        }

        set
        {
            _taking = value;
            Loop.Holding = value.Held;
        }
    }

    // helpers

    /// <summary>
    /// A header fit to be traced or thrown: its credential's scheme alone in place of its credential,
    /// a copy for a header that carries one, the header itself for any other.
    /// </summary>
    internal static IEnvelopeHeader Redact(IEnvelopeHeader header)
    {
        return header switch
        {
            RequestHeader { Credential: { } credential } request => request with { Credential = Credential.SchemeOf(credential.Scheme) },
            ResultHeader { Credential: { } credential } result => result with { Credential = Credential.SchemeOf(credential.Scheme) },
            FailureHeader { Credential: { } credential } failure => failure with { Credential = Credential.SchemeOf(credential.Scheme) },
            _ => header,
        };
    }

    // whether every byte of a transfer came
    private static bool IsWhole(Receiving receiving)
    {
        return receiving.Incoming.Contiguous == receiving.Incoming.Total;
    }

    private static Failure ProtocolFailureOf(ProtocolCode code, string detail = "")
    {
        return new Failure { Code = (ushort)code, Detail = detail, Scope = FailureScope.Protocol };
    }

    private static FailureException LocalOf(Failure failure, (RouterSide Side, IEnvelopeHeader? Header) raised)
    {
        return new FailureException(failure, new FailureException.Raised(FailureOrigin.Local, raised.Side))
        {
            Header = raised.Header is null ? null : Redact(raised.Header),
        };
    }

    // a call counted as it starts, under its series, at this instant
    private static StartedCall StartedOf(CallSeries series, TimeProvider clock)
    {
        series.Start();

        return new StartedCall { Clock = clock, Series = series, Timestamp = clock.GetTimestamp() };
    }

    // a call this side answers ends, once, whichever way it ends first
    private static void EndAnswered(AnsweringCall answering, (CallOutcome Outcome, Failure? Failure) ending)
    {
        if (answering.Counted is { } counted)
        {
            answering.Counted = null;
            counted.End(ending);
        }
    }

    // what the core raises itself about an envelope, for the side to hear
    private void Report(Failure failure, (string ConnectionHandle, IEnvelopeHeader Header) about)
    {
        _port.Report(LocalOf(failure, (_side, about.Header)), about.ConnectionHandle);
    }

    // whether a call id is the peer's to open on this connection, and free: a refusal on it is answered
    private bool IsAnswerable(uint callId, string connectionHandle)
    {
        return CallIds.SideOf(callId) == CallIds.PeerOf(_side)
            && !_answeringCalls.Has(new CallAddress(callId, connectionHandle))
            && !_port.IsCallIdInUse(callId, connectionHandle);
    }

    /// <summary>Runs <paramref name="action"/> on the core's scheduler, after what came before it.</summary>
    internal void Post(Action action)
    {
        Loop.Post(action);
    }

    private async Task RespondOnLoop((RouterAnswer Response, bool IsInPlace) answer, AnswerTarget target)
    {
        var (response, isInPlace) = answer;
        var (connectionHandle, header) = target;

        // ! as an admission's: a handler's SESSION_REQUIRED to a call that presented a credential is
        // told ACCESS_DENIED, a destination's behind a relay left as it came (spec 9.2, step 6)
        if (!isInPlace
            && header is { DestinationId: null, Credential: not null }
            && response.Failure is { Scope: FailureScope.Protocol, Code: (ushort)ProtocolCode.SessionRequired } told)
        {
            response = RouterAnswer.OfFailure(told with { Code = (ushort)ProtocolCode.AccessDenied });
        }

        var callId = header.CallId;
        var call = new CallAddress(callId, connectionHandle);

        // a failure's code must be one before anything is done for it
        if (response.Failure is { } written)
        {
            EnvelopeCodec.WriteFailure(written);
        }

        // ! the call this answer is for: an answer goes only to a request this side dispatched,
        // found again by the very header it was handed, never a copy (spec 9.3, 9.4)
        var answering = _answeringCalls.CallOf(header)
            ?? throw new ArgumentException(
                string.Create(CultureInfo.InvariantCulture, $"an answer goes only to a request this router dispatched, not to call {callId}"),
                nameof(target));

        // a call its requester cancelled, its connection took away, or whose call id another request
        // opened since, is answered by nothing; once its dispose's job ran, the answer goes on, to
        // throw a DisconnectException at the writer's gate, which reads the same mark
        if (!_isStateDisposed && !_answeringCalls.IsAnswering(target))
        {
            return;
        }

        // an answer names its call alone: never its procedure, never its destination
        var result = new ResultHeader { CallId = callId };

        // the handler its request was routed to; a request refused before it was routed finds its
        // procedure's
        IRequestHandler? resolver = _handlers.TryGetValue(header, out var routed)
            ? routed
            : header.DestinationId is null && _resolvers.ByAddress.TryGetValue(new ProcedureAddress(header.ServiceId, header.ProcedureId), out var registered)
                ? registered.Resolver
                : null;

        var transfer = response.Failure is null
            ? ResultTransferOf(response.Payload, (result, _placement.PayloadLimitOf(resolver?.MaximumPayloadBytes), header))
            : null;
        var isPastSession = response.Failure is null && answering.Life is { IsEnded: true };
        var undo = _port.BeforeAnswer(new AnswerInfo(target, response.Failure is not null, resolver) { Presented = answering.Presented, IsSessionEnded = isPastSession });

        // its answer going out: a second goes nowhere, and this one closes the call once done
        _answeringCalls.Answer(target);

        // * the router's own answer in its resolver's place, once it is the call's: what its resolver's
        // answer tells, whenever that settles (spec/debugging.md 4.2)
        if (isInPlace && response.Failure is { } answeredWith)
        {
            _failuresAnswered.AddOrUpdate(header, answeredWith);
        }

        // ! marked in the turn it goes, before its transport has it: a close its answer brings about
        // tells its resolver, which still owes the report of its failure (spec 9.0, 9.10)
        if (!_isStateDisposed
            && response.Failure is { Scope: FailureScope.Protocol } answeredFailed
            && answeredFailed.Code == (ushort)ProtocolCode.ProcedureFailed)
        {
            answering.IsFailedAnswered = true;
        }

        try
        {
            if (transfer is null)
            {
                await _writer.Deliver(
                    response.Failure is { } failure
                        ? new Envelope { Header = new FailureHeader { CallId = callId }, Failure = failure }
                        : new Envelope { Header = result, IsAnnouncing = header.ServiceId == Authentication.ProtocolService, Payload = response.Payload },
                    (connectionHandle,
                    () =>
                    {
                        // * answered: its call ends as its answer is handed to its transport
                        // (spec/debugging.md 9.1), and its call id is the peer's to open again
                        EndAnswered(answering, response.Failure is { } failed ? (CallOutcome.Failure, failed) : (CallOutcome.Result, null));
                        _answeringCalls.Close(call, answering);

                        if (isPastSession)
                        {
                            _port.OnAnsweredPastSession(target);
                        }
                    }
                ));
            }
            else
            {
                await SendResult(transfer, (connectionHandle, answering, result));
            }
        }
        catch
        {
            // an answer that did not go out leaves nothing done for it behind, and its call closed,
            // ended with no answer handed to its transport
            undo?.Invoke();
            EndAnswered(answering, (CallOutcome.Error, null));
            _answeringCalls.Close(call, answering);

            throw;
        }
    }

    // how a result goes, decided before anything is done for it: whole — none — or as a transfer on
    // the call it answers, which it keeps open; it throws as Respond says
    private OutgoingTransfer? ResultTransferOf(
        ReadOnlyMemory<byte> payload,
        (ResultHeader Header, int MaximumPayloadBytes, RequestHeader Request) going)
    {
        var (outgoing, refusal) = _placement.TransferOf(payload, (going.Header, going.MaximumPayloadBytes));

        if (refusal is not null)
        {
            throw LocalOf(refusal, (_side, going.Header));
        }

        if (outgoing is null)
        {
            return null;
        }

        if (going.Request.OpensSubscription)
        {
            throw LocalOf(
                ProtocolFailureOf(
                    ProtocolCode.PayloadTooLarge,
                    $"a subscription's result goes in one envelope, of {FailureException.ByteCountOf(_placement.WholeBytes)} at most"),
                (_side, going.Header));
        }

        return outgoing;
    }

    // a result as a transfer: its opening, then each chunk credited; its call stays open until the
    // last chunk is handed off, and the answer goes out once every envelope of it went, the last
    // chunk ending the call as it is handed off
    private Task SendResult(OutgoingTransfer outgoing, (string ConnectionHandle, AnsweringCall Answering, ResultHeader Header) answered)
    {
        var (connectionHandle, answering, header) = answered;
        var call = new CallAddress(header.CallId, connectionHandle);
        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var isOpen = true;
        var generation = 0;

        // the sends handed to the transport and not heard back from, and whether the last chunk went
        var pending = 0;
        var isLastGone = false;
        ITimer? timer = null;
        Sending? sending = null;

        // nothing more goes, and nothing more ends it
        void Stop()
        {
            isOpen = false;
            generation += 1;
            timer?.Dispose();
            answering.OnAbort = null;

            if (sending is not null)
            {
                _sendings.Close(sending);
            }
        }

        // the call goes with it, while open: its call id is the peer's to open again; the answer
        // fails with the first refusal, and one after it settled is dropped
        void Fail(Exception reason)
        {
            if (isOpen)
            {
                Stop();
                _answeringCalls.Close(call, answering);
            }

            completion.TrySetException(reason);
        }

        // ! every envelope of the transfer goes before its answer does: a refusal, whenever it comes,
        // fails it (spec 12.7)
        void Heard()
        {
            pending -= 1;

            if (isLastGone && pending == 0)
            {
                completion.TrySetResult();
            }
        }

        // it ends short of its result: its answer fails with `reason`, and the peer is told `failure`
        void Cut(Failure failure, Exception reason)
        {
            EndAnswered(answering, (CallOutcome.Failure, failure));
            Fail(reason);
            _writer.SendReporting(new Envelope { Header = new FailureHeader { CallId = header.CallId }, Failure = failure }, connectionHandle);
        }

        // what the transfer does sets its timer going again — never once it stopped. One the clock
        // refuses leaves the one before it running, reported, and ends the transfer with none
        // before: nothing would bound its wait for a credit (decision 0011)
        void Progress()
        {
            if (!isOpen)
            {
                return;
            }

            var armed = generation + 1;
            ITimer next;

            try
            {
                next = _timing.CreateTimer(
                    (_) =>
                    {
                        Post(() =>
                        {
                            if (armed != generation)
                            {
                                return;
                            }

                            // silent too long, it ends
                            var stalled = ProtocolFailureOf(
                                ProtocolCode.TransferStalled,
                                string.Create(CultureInfo.InvariantCulture, $"no credit came for {Limits.TransferInactivityTimeout.TotalMilliseconds} milliseconds"));

                            Cut(stalled, LocalOf(stalled, (_side, header)));
                        });
                    },
                    null,
                    Limits.TransferInactivityTimeout,
                    Timeout.InfiniteTimeSpan);
            }
            catch (Exception reason) when (timer is not null)
            {
                _port.Report(reason, connectionHandle);

                return;
            }
            catch (Exception reason)
            {
                Cut(ProtocolFailureOf(ProtocolCode.ProcedureFailed), reason);

                return;
            }

            timer?.Dispose();
            generation = armed;
            timer = next;
        }

        // the last one handed off answers the call, and ends it (spec/debugging.md 9.5)
        void Sent()
        {
            Stop();
            EndAnswered(answering, (CallOutcome.Result, null));
            _answeringCalls.Close(call, answering);
            isLastGone = true;
        }

        // * counted before it is handed off, so the last chunk's own send is in the count as it goes
        async Task SendChunk(Chunk chunk)
        {
            pending += 1;

            try
            {
                await _writer.Deliver(PayloadPlacement.ChunkEnvelopeOf(header.CallId, chunk), (connectionHandle, chunk.IsLast ? Sent : Progress));
            }
            catch (Exception reason)
            {
                Fail(reason);

                return;
            }

            Heard();
        }

        async Task SendOpening()
        {
            pending += 1;

            try
            {
                await _writer.Deliver(new Envelope { Header = header with { Total = outgoing.Total }, Payload = outgoing.Opening }, connectionHandle);
            }
            catch (Exception reason)
            {
                Fail(reason);

                return;
            }

            Heard();
        }

        void Send(Chunk chunk)
        {
            _ = SendChunk(chunk);
        }

        // the call's end ends it: a cancel, the connection gone
        void Aborted(Exception reason)
        {
            Stop();
            completion.TrySetException(reason);
        }

        // kept before its opening goes, so a credit that comes back as it goes finds it
        sending = _sendings.Open(outgoing, (call, Progress, Send));
        answering.OnAbort = Aborted;
        Progress();

        // a transfer its clock refused a timer ended before it opened
        if (isOpen)
        {
            _ = SendOpening();
        }

        return completion.Task;
    }

    // a refusal answers a request of the peer's; the answer that cannot go out is reported
    private void Refuse(Failure failure, (AnswerTarget Target, AnsweringCall Answering) dispatched)
    {
        _ = Refusing(failure, dispatched);
    }

    private async Task Refusing(Failure failure, (AnswerTarget Target, AnsweringCall Answering) dispatched)
    {
        var (target, answering) = dispatched;

        try
        {
            await AnswerInPlace(failure, target);
        }
        catch (Exception reason)
        {
            // a refusal that never reached the transport leaves no call open behind it
            _answeringCalls.Close(new CallAddress(target.Header.CallId, target.ConnectionHandle), answering);
            _port.Report(reason, target.ConnectionHandle);
        }
    }

    // ends a call this side answers before its answer: a result going as a transfer hears it at once,
    // and its signal is cancelled in this turn, its callbacks run off the core's scheduler, which
    // waits for them before it says itself idle: a resolver finds its signal cancelled whatever it
    // hears next, on any scheduler, and what hears it never runs here
    private void Abort(AnsweringCall answering, Exception reason)
    {
        answering.IsAborted = true;
        answering.OnAbort?.Invoke(reason);
        Loop.Cover(answering.Source.CancelAsync());
    }

    // hands a request to its resolver, where resolvers run, none if its call ended before that turn
    // came: one that throws before it returns fails as one whose task faults; one that fails before
    // it answers is reported and answered PROCEDURE_FAILED, its call id free once that answer goes; a
    // call cancelled, or gone with its connection, is not reported, and answered nothing, nor is one
    // told by its signal before its failure came, unless this side answered its call
    // PROCEDURE_FAILED. One that runs on past its call's end outlives it until it settles (spec 9.2,
    // steps 3 and 9)
    private void Dispatch(IRequestHandler resolver, (AnswerTarget Target, AnsweringCall Answering, ReadOnlyMemory<byte> Payload) dispatched)
    {
        var (target, answering, payload) = dispatched;

        if (Loop.Holding is not { } held)
        {
            Start();

            return;
        }

        // ! the one thing a turn queues elsewhere than on its scheduler, which would not hold it
        held.Then(() =>
        {
            try
            {
                Start();
            }
            catch (Exception reason)
            {
                Post(() =>
                {
                    _port.Report(reason, target.ConnectionHandle);
                    Refuse(ProtocolFailureOf(ProtocolCode.ProcedureFailed), (target, answering));
                });
            }
        });

        void Start()
        {
            var props = new RequestResolverProps
            {
                ClientAddress = answering.From.Address,
                ConnectionHandle = target.ConnectionHandle,
                Header = target.Header,
                IsAdmitted = true,
                Payload = payload,
                Session = answering.Session,
                Signal = answering.Source.Token,
                TransportCredential = answering.TransportCredential,
            };

            Task.Factory
                .StartNew(
                    () =>
                    {
                        // ! the turn that starts it races its call's end, off the core's scheduler: the
                        // call's own swap decides, and a call that ended before its turn starts no
                        // resolver
                        return AnsweringCalls.Run(answering) ? resolver.Handle(props) : Task.CompletedTask;
                    },
                    CancellationToken.None,
                    TaskCreationOptions.DenyChildAttach,
                    _resolverScheduler)
                .Unwrap()
                .ContinueWith(
                    (handled) =>
                    {
                        // * settled, it gives back the place it kept while it outlived its call
                        _answeringCalls.Settle(answering);

                        if (handled.IsCompletedSuccessfully)
                        {
                            return;
                        }

                        var reason = handled.Exception?.InnerException ?? new TaskCanceledException(handled);

                        if (!answering.IsAborted || answering.IsFailedAnswered)
                        {
                            _port.Report(reason, target.ConnectionHandle);
                        }

                        // ! a resolver that fails before it answers is answered PROCEDURE_FAILED, so its
                        // requester does not wait out its timeout (spec 9.5); a call cancelled, or gone
                        // with its connection, is answered nothing, and one answered keeps its answer
                        if (_answeringCalls.IsAnswering(target))
                        {
                            Refuse(ProtocolFailureOf(ProtocolCode.ProcedureFailed), (target, answering));
                        }
                    },
                    CancellationToken.None,
                    TaskContinuationOptions.DenyChildAttach,
                    Loop);
        }
    }

    /// <summary>The number drawn as a request opened, which orders what settles in any order.</summary>
    internal long NumberOf(AnswerTarget target)
    {
        return _answeringCalls.CallOf(target.Header)?.Number ?? 0;
    }

    // what refuses a request before its payload is read: its resolver's admission, on its header,
    // whatever the resolver; one that throws refuses it as failed, and is reported. Its
    // SESSION_REQUIRED to a call whose header presents a credential goes out ACCESS_DENIED, its
    // detail kept (spec 9.2, step 6)
    private (Failure? Refusal, AdmissionRefusals.Mark? Mark) RefusalOf(IRequestHandler resolver, AdmissionRequest request)
    {
        Failure? refusal;

        try
        {
            refusal = resolver.Admit(request);
        }
        catch (Exception reason)
        {
            _port.Report(reason, request.ConnectionHandle);

            return (ProtocolFailureOf(ProtocolCode.ProcedureFailed), null);
        }

        if (refusal is null)
        {
            return (null, null);
        }

        // what an admission refused, by its mark: told, where a route's refusal is not
        var mark = AdmissionRefusals.MarkOf(refusal);

        // ! never SESSION_REQUIRED to a call that presented a credential: it may hold, and its
        // requester would withdraw it (RFC 6750 §3.1, a token short of its scope answered 403)
        return refusal is { Scope: FailureScope.Protocol, Code: (ushort)ProtocolCode.SessionRequired } && request.Header.Credential is not null
            ? (refusal with { Code = (ushort)ProtocolCode.AccessDenied }, mark)
            : (refusal, mark);
    }

    // what did not read: a request of the peer's on a free call id is answered; an answer of this
    // layout ends the call it is for; anything else is reported, once, or dropped when late
    private void Gate(FailureException failure, (string ConnectionHandle, EnvelopePrefix Prefix, bool IsReported) received)
    {
        var (connectionHandle, (callId, kind, layout), isReported) = received;
        var isThisLayout = layout == (byte)EnvelopeLayout.First;

        // a request of the peer's, on a call id free?
        if (kind == (byte)EnvelopeKind.Request && IsAnswerable(callId, connectionHandle))
        {
            _ = AnsweringAtGate(failure.Failure, (connectionHandle, callId));

            return;
        }

        // a chunk of this layout, of a transfer this side receives?
        if (kind == (byte)EnvelopeKind.Chunk && isThisLayout)
        {
            GateChunk(failure, (new CallAddress(callId, connectionHandle), isReported));

            return;
        }

        // an answer of this layout, to a call waiting?
        var isAnswer = kind is (byte)EnvelopeKind.Result or (byte)EnvelopeKind.Failure && isThisLayout;

        if (isAnswer)
        {
            _requester.GateMalformedAnswer(failure, (new CallAddress(callId, connectionHandle), isReported));

            return;
        }

        if (!isReported)
        {
            _port.Report(failure, connectionHandle);
        }
    }

    // a request answered at the gate, its header unread: it starts and ends in one turn, under
    // _OTHER (spec/debugging.md 9.3), as its answer is handed to its transport; one that cannot go
    // out is reported
    private async Task AnsweringAtGate(Failure failure, (string ConnectionHandle, uint CallId) gated)
    {
        var counted = _metrics is { } metrics ? StartedOf(metrics.Answered, _clock) : (StartedCall?)null;
        var isHandedOff = false;

        try
        {
            await _writer.Deliver(
                new Envelope { Header = new FailureHeader { CallId = gated.CallId }, Failure = failure },
                (gated.ConnectionHandle,
                () =>
                {
                    isHandedOff = true;
                    counted?.End((CallOutcome.Failure, failure));
                }
            ));
        }
        catch (Exception reason)
        {
            if (!isHandedOff)
            {
                counted?.End((CallOutcome.Error, null));
            }

            _port.Report(reason, gated.ConnectionHandle);
        }
    }

    // a chunk that did not read ends the transfer it was for, as invalid — unless its payload came
    // whole already; on a call id reserved or abandoned, it is late, and dropped in silence; anywhere
    // else, it is reported, once
    private void GateChunk(FailureException failure, (CallAddress Call, bool IsReported) gated)
    {
        var (call, isReported) = gated;

        if (CallIds.SideOf(call.CallId) == _side)
        {
            _requester.GateMalformedResultChunk(failure, gated);

            return;
        }

        var invalid = ProtocolFailureOf(ProtocolCode.ChunkInvalid, failure.Failure.Detail);
        var receiving = _answeringCalls.ReceivingOf(call);

        if (receiving is not null && !IsWhole(receiving.Transfer))
        {
            Refuse(invalid, (receiving.Target, receiving.Answering));

            return;
        }

        if (_answeringCalls.AbandonedEndOf(call) is not null)
        {
            return;
        }

        if (!isReported)
        {
            _port.Report(failure, call.ConnectionHandle);
        }
    }

    // a cancel from the peer ends a call it opened: forgotten first, so an answer from what hears the
    // signal finds no call to answer, then offered to the side, then the signal cancelled
    private void ReceiveCancel(CancelHeader header, string connectionHandle)
    {
        var callId = header.CallId;

        if (CallIds.SideOf(callId) == _side)
        {
            Report(
                ProtocolFailureOf(ProtocolCode.EnvelopeMalformed, string.Create(CultureInfo.InvariantCulture, $"call {callId} is this side's, which the peer cannot cancel")),
                (connectionHandle, header));

            return;
        }

        var answering = _answeringCalls.Take(new CallAddress(callId, connectionHandle));

        _port.OnCancel(callId, connectionHandle);

        if (answering is not null)
        {
            EndAnswered(answering, (CallOutcome.Cancelled, null));
            Abort(answering, new OperationCanceledException(string.Create(CultureInfo.InvariantCulture, $"call {callId} was cancelled by its requester")));
        }
    }

    private void ReceiveRequest(RequestHeader arrived, (string ConnectionHandle, ReadOnlyMemory<byte> Payload, TransportMessage Message) received)
    {
        var (connectionHandle, payload, message) = received;
        var callId = arrived.CallId;

        // ! no bearer credential reaches a procedure (spec 13.1): one routed to a resolver of this
        // side's is handed a header its JWT's scheme alone, made once, here, the call's header from
        // now on, which every key the core holds of the call is; one that names a destination keeps
        // its header as it came, which its relay checks and moves to leg B (spec 14.2)
        var header = arrived.DestinationId is null ? CallSession.HandedHeaderOf(arrived) : arrived;
        var target = new AnswerTarget(connectionHandle, header);

        // a request of this side's own parity, or on a call id in use, would answer another call
        if (CallIds.SideOf(callId) == _side)
        {
            Report(
                ProtocolFailureOf(ProtocolCode.EnvelopeMalformed, string.Create(CultureInfo.InvariantCulture, $"call {callId} is this side's to open, not the peer's")),
                (connectionHandle, header));

            return;
        }

        if (_answeringCalls.Has(new CallAddress(callId, connectionHandle)) || _port.IsCallIdInUse(callId, connectionHandle))
        {
            Report(ProtocolFailureOf(ProtocolCode.EnvelopeMalformed, string.Create(CultureInfo.InvariantCulture, $"call {callId} is open already")), (connectionHandle, header));

            return;
        }

        var answering = _answeringCalls.Open(target);

        // a server alone reads its client's; what a client's transport hands tells of no client
        answering.From = (_side == RouterSide.Server ? message.ClientAddress : null, message.Port);
        var dispatched = (target, answering);

        // ! what its transport carried stands for ELSEWHERE alone, and stays here for any other: its
        // SessionOf alone is handed it, and a destination's handler, which the call keeps it for; a
        // resolver and its admission are handed nothing beside it (spec 13.1, 15.1)
        var carried = header.Credential?.Scheme == CredentialScheme.Elsewhere ? message.Credential : null;

        if (header.DestinationId is not null)
        {
            answering.TransportCredential = carried;
        }

        // one that names a destination goes to the handler this side has for it — a relay's
        Registered? registered = null;
        IRequestHandler? resolver = header.DestinationId is not null
            ? _port.HandlerOfDestination(header)
            : _resolvers.ByAddress.TryGetValue(new ProcedureAddress(header.ServiceId, header.ProcedureId), out registered)
                ? registered.Resolver
                : null;

        // * the call starts as its request opens it, timed from its arrival (spec/debugging.md
        // 9.1): its procedure's series, through the resolver it is routed to; _OTHER's for a route
        // refused or a call relayed
        if (_metrics is { } metrics)
        {
            answering.Counted = StartedOf(registered?.Series?.Calls ?? metrics.Answered, _clock);
        }

        // * step 3 of section 9.2: past the calls its peer has it answer on the connection, or past
        // twice as many with those whose resolvers outlive them, refused before anything else of it
        // is read — its route, its credential, its transfer — as an HTTP/2 endpoint refuses a stream
        // past those it lets its peer open (RFC 9113 §5.1.2, §8.7); counted after its own call
        // opened, the second ceiling first
        if (_answeringCalls.TrackedOn(connectionHandle) > 2L * Limits.MaximumAnsweringCalls)
        {
            RefusePastTracked(dispatched);

            return;
        }

        // any other request that reaches this step ends the run of refusals past the second count
        _answeringCalls.Admitted(connectionHandle);

        if (_answeringCalls.CountOn(connectionHandle) > Limits.MaximumAnsweringCalls)
        {
            Refuse(
                ProtocolFailureOf(
                    ProtocolCode.CapacityExceeded,
                    string.Create(CultureInfo.InvariantCulture, $"the calls a connection has answered at once are {Limits.MaximumAnsweringCalls} at most")),
                dispatched);

            return;
        }

        // one this side has no handler for: this peer relays nothing, to that destination or elsewhere
        if (header.DestinationId is { } unknown && resolver is null)
        {
            Refuse(
                ProtocolFailureOf(ProtocolCode.DestinationUnknown, string.Create(CultureInfo.InvariantCulture, $"this peer relays nothing, to {unknown} or elsewhere")),
                dispatched);

            return;
        }

        // ! the protocol's own service is this side's, never a destination's (spec 14.3)
        if (header is { DestinationId: not null, ServiceId: Authentication.ProtocolService })
        {
            Refuse(ProtocolFailureOf(ProtocolCode.ServiceUnknown, "no service 0"), dispatched);

            return;
        }

        // ! step 5 of section 9.2: a resolver its connection's transport does not take is none, its
        // series kept (spec 9.11; spec/debugging.md 8.3); one that names a destination is its relay's,
        // whatever its connection's transport takes
        bool isServiceKnown;

        try
        {
            if (header.DestinationId is null && header.ServiceId != Authentication.ProtocolService && resolver is not null && !_port.TakesProcedure(connectionHandle, new ProcedureAddress(header.ServiceId, header.ProcedureId)))
            {
                resolver = null;
            }

            isServiceKnown = resolver is null
                && (header.ServiceId == Authentication.ProtocolService
                    ? _resolvers.ByAddress.ContainsKey(Authentication.Procedure.Address)
                    : IsServiceKnown(header.ServiceId, connectionHandle));
        }
        catch (Exception reason)
        {
            // ! what its transport throws as it is asked: the call is open already, so it is
            // answered, or nothing would end it (spec 9.0)
            _port.Report(reason, connectionHandle);
            Refuse(ProtocolFailureOf(ProtocolCode.ProcedureFailed), dispatched);

            return;
        }

        if (resolver is null)
        {
            Refuse(
                isServiceKnown
                    ? ProtocolFailureOf(ProtocolCode.ProcedureUnknown, string.Create(CultureInfo.InvariantCulture, $"no procedure {header.ProcedureId} in service {header.ServiceId}"))
                    : ProtocolFailureOf(ProtocolCode.ServiceUnknown, string.Create(CultureInfo.InvariantCulture, $"no service {header.ServiceId}")),
                dispatched);

            return;
        }

        _handlers.AddOrUpdate(header, resolver);
        Resolve(resolver, new Arrival(target, answering, payload) { Arrived = arrived, TransportCredential = carried, From = answering.From });
    }

    // a request past the calls its connection answers and those its resolvers outlive is refused;
    // the refusal that makes twice maximumAnsweringCalls of them in a row, nothing admitted between,
    // reports it, and its connection is closed in a later turn, once that refusal is handed to its
    // transport, as RFC 9113 §10.5 lets an HTTP/2 endpoint treat "activity that is suspicious as a
    // connection error" of type ENHANCE_YOUR_CALM (spec 9.2, step 3)
    private void RefusePastTracked((AnswerTarget Target, AnsweringCall Answering) dispatched)
    {
        var (connectionHandle, header) = dispatched.Target;
        var tracked = 2L * Limits.MaximumAnsweringCalls;

        var refused = Refusing(
            ProtocolFailureOf(
                ProtocolCode.CapacityExceeded,
                string.Create(CultureInfo.InvariantCulture, $"the calls a connection answers and those its resolvers outlive are {tracked} at most")),
            dispatched);

        // ! once, as the run reaches it: a refusal after it, before the close lands, closes nothing more
        if (_answeringCalls.RefusedPast(connectionHandle) != tracked)
        {
            return;
        }

        Report(
            ProtocolFailureOf(
                ProtocolCode.CapacityExceeded,
                string.Create(
                    CultureInfo.InvariantCulture,
                    $"the calls a connection answers and those its resolvers outlive stayed at {tracked} for {tracked} requests: the connection is closed")),
            (connectionHandle, header));
        _ = Closing((refused, connectionHandle));
    }

    // closes a connection through its side in a later turn, once its transport settled the last
    // refusal, whether it went out or not; none once its router was disposed. What the close throws
    // or faults with is reported
    private async Task Closing((Task Refused, string ConnectionHandle) closing)
    {
        var (refused, connectionHandle) = closing;

        // ! a refusal that did not go out was reported as it failed: it never throws here
        await refused;

        try
        {
            // * behind what came before it, never at once, though its refusal settled in its turn
            await Loop.RunBehind(() =>
            {
                return _isStateDisposed ? Task.CompletedTask : _port.Close(connectionHandle);
            });
        }
        catch (Exception reason)
        {
            _port.Report(reason, connectionHandle);
        }
    }

    // whether a service is known on a connection (spec 9.11): a resolver of it registered whose
    // address its transport takes, the registry's procedures of it asked in the order of their ids,
    // on a refusal's path alone, until one is taken
    private bool IsServiceKnown(ushort serviceId, string connectionHandle)
    {
        var resolvers = _resolvers;

        return resolvers.Services.ContainsKey(serviceId) && resolvers.ByAddress.Keys.Where((address) =>
        {
            return address.ServiceId == serviceId;
        }).OrderBy((address) =>
        {
            return address.ProcedureId;
        }).Any((address) =>
        {
            return _port.TakesProcedure(connectionHandle, address);
        });
    }

    // whether a request whose credential resolves is still its call's: a cancel, its connection
    // closing or the router disposed ended it, and what its resolution brings is dropped
    private bool IsResolving(Arrival arrival)
    {
        return !_isStateDisposed
            && !arrival.Answering.IsAborted
            && ReferenceEquals(_answeringCalls.CallOf(arrival.Target.Header), arrival.Answering)
            && _answeringCalls.IsAnswering(arrival.Target);
    }

    // * an access refused, told as its refusal is answered, its record built only while someone
    // listens (spec 13.12): never the credential, nor a claim, nor an admission's detail
    private void TellRefused((AccessRefusalStage Stage, ProtocolCode Code, string? Reason, string? Hook) refused, Arrival arrival)
    {
        if (!_port.TellsAccessRefusals)
        {
            return;
        }

        var (connectionHandle, header) = arrival.Target;

        _port.TellAccessRefused(new AccessRefusal
        {
            Stage = refused.Stage,
            Code = refused.Code,
            Reason = refused.Reason,
            Hook = refused.Hook,
            CredentialScheme = header.Credential?.Scheme,
            ServiceId = header.ServiceId,
            ProcedureId = header.ProcedureId,
            DestinationId = header.DestinationId,
            ConnectionHandle = connectionHandle,
            Address = arrival.From.Address?.Text,
            Port = arrival.From.Port,
        });
    }

    // a resolution that failed: PROCEDURE_FAILED, and why reported, never SESSION_REQUIRED, which
    // would have its requester withdraw a credential that holds
    private void Fail(Exception reason, Arrival arrival)
    {
        _port.Report(reason, arrival.Target.ConnectionHandle);
        Refuse(ProtocolFailureOf(ProtocolCode.ProcedureFailed), (arrival.Target, arrival.Answering));
    }

    // runs what a resolution brings. ! What it throws, its transport's or its clock's, fails its
    // call, reported: nothing waits on the task it runs in, which would lose it
    private void Take(Action resolved, Arrival arrival)
    {
        try
        {
            resolved();
        }
        catch (Exception reason)
        {
            if (IsResolving(arrival))
            {
                Fail(reason, arrival);
            }
            else
            {
                _port.Report(reason, arrival.Target.ConnectionHandle);
            }
        }
    }

    // step 6 of section 9.2, its first two steps: a scheme the side takes none of is refused, then
    // the credential resolves to the call's session, none and OPAQUE in the turn they came, JWT and
    // ELSEWHERE in a later one, whether their verifier waits or not. Meanwhile its call id stays
    // held, a cancel or its connection closing cancels the call's signal, which tells the verifier,
    // and its transfer's opening gets no credit
    private void Resolve(IRequestHandler resolver, Arrival arrival)
    {
        var (target, answering, _) = arrival;
        var (connectionHandle, header) = target;
        var credential = header.Credential;

        // a relay that does not verify forwards a JWT and an ELSEWHERE, which it resolves not: a
        // destination's handler alone, never a procedure, which resolves its call's credential here
        var isForwarded = header.DestinationId is not null && resolver is IDestinationHandler { ForwardsCredentials: true };
        var schemes = isForwarded ? ForwardedSchemes : _port.CredentialSchemes;

        if (credential is { } presented && !schemes.Contains(presented.Scheme))
        {
            RefuseCredential((ProtocolFailureOf(ProtocolCode.CredentialUnsupported, CallSession.CredentialSchemesDetailOf(schemes)), "scheme"), arrival);

            return;
        }

        var waits = credential?.Scheme is CredentialScheme.Jwt or CredentialScheme.Elsewhere;

        // an ELSEWHERE whose transport carried nothing has nothing to resolve: no credential came
        if (credential?.Scheme == CredentialScheme.Elsewhere && arrival.TransportCredential is null)
        {
            Post(() =>
            {
                if (IsResolving(arrival))
                {
                    RefuseCredential((ProtocolFailureOf(ProtocolCode.SessionRequired, "no credential came"), "nothing-carried"), arrival);
                }
            });

            return;
        }

        // ! read from its scheme alone, it resolves to no session here, and its destination
        // verifies it; in a later turn all the same, as a JWT and an ELSEWHERE resolve on every side
        if (waits && isForwarded)
        {
            Post(() =>
            {
                if (IsResolving(arrival))
                {
                    Take(
                        () =>
                        {
                            Admit(resolver, arrival);
                        },
                        arrival);
                }
            });

            return;
        }

        // * a verifier that resolves later runs as a resolver does, in its call's place until it
        // settles; in the turn its request came, its call is open
        if (waits)
        {
            _ = AnsweringCalls.Run(answering);
        }

        // ! drawn as the request is taken, before any resolution: resolutions settle in any order
        answering.Number = _taken += 1;

        ValueTask<CredentialResolution> resolving;

        try
        {
            resolving = _port.ResolutionOf(
                new SessionRequest { ClientAddress = arrival.From.Address, ConnectionHandle = connectionHandle, Header = arrival.Arrived, TransportCredential = arrival.TransportCredential },
                answering.Source.Token);
        }
        catch (Exception reason)
        {
            // one that throws as it is asked fails as one that faults does, in the same turn
            resolving = ValueTask.FromException<CredentialResolution>(reason);
        }

        if (waits)
        {
            // * a later turn, even for a resolution that settled at once; one its call ended before
            // outlived it until now (spec 9.2, step 3)
            resolving.AsTask().ContinueWith(
                (resolved) =>
                {
                    _answeringCalls.Settle(answering);
                    Take(
                        () =>
                        {
                            Settle(resolver, (arrival, resolved));
                        },
                        arrival);
                },
                CancellationToken.None,
                TaskContinuationOptions.DenyChildAttach,
                Loop);

            return;
        }

        // ! none and OPAQUE resolve in the turn they came, on every side: a resolution that waits
        // would let a request sent after it be taken first. It fails its call, reported, and what it
        // settles with is dropped
        if (!resolving.IsCompleted)
        {
            resolving.AsTask().ContinueWith(
                static (abandoned) =>
                {
                    _ = abandoned.Exception;
                },
                CancellationToken.None,
                TaskContinuationOptions.DenyChildAttach,
                TaskScheduler.Default);
            Fail(new InvalidOperationException("a request presenting none or OPAQUE resolves in the turn it came, and its session waited"), arrival);

            return;
        }

        Take(
            () =>
            {
                Settle(resolver, (arrival, resolving.AsTask()));
            },
            arrival);
    }

    // a credential resolved: dropped once its call ended; refused when it does not hold, or as it
    // would wait past the calls the side lets wait; otherwise the call runs in the session it
    // resolved to, whatever befell its connection's meanwhile
    private void Settle(IRequestHandler resolver, (Arrival Arrival, Task<CredentialResolution> Resolution) resolved)
    {
        var (arrival, resolution) = resolved;

        if (!IsResolving(arrival))
        {
            _ = resolution.Exception;

            return;
        }

        // * a call refused as it would go past a bound of the side's own: nothing failed, and
        // nothing is reported
        if (resolution.Exception?.InnerException is RefusalException refused)
        {
            Refuse(refused.Failure, (arrival.Target, arrival.Answering));

            return;
        }

        if (!resolution.IsCompletedSuccessfully)
        {
            Fail(resolution.Exception?.InnerException ?? new TaskCanceledException(resolution), arrival);

            return;
        }

        var (resolvedSession, why) = resolution.Result;

        // a credential that resolves to no session does not hold, whatever the procedure requires
        if (resolvedSession is null && arrival.Target.Header.Credential is not null)
        {
            RefuseCredential((ProtocolFailureOf(ProtocolCode.SessionRequired, "the credential does not hold"), why), arrival);

            return;
        }

        arrival.Answering.Session = resolvedSession;
        arrival.Answering.OwnEnd = resolvedSession?.End;
        arrival.Answering.Life = resolution.Result.Life ?? (resolvedSession is { Identifier: null } ? Taking.Life : null);
        arrival.Answering.IsAuthentication = resolution.Result.IsAuthentication;

        // a credential's session runs with the end its side keeps for its identifier, renewed by it;
        // one a relay verified for its destination alone runs with its own
        if (arrival.Answering.Presented is { } presented && !resolution.Result.IsForDestination)
        {
            arrival.Answering.Session = _port.OnResolved(presented, arrival.Target.ConnectionHandle);
        }

        Admit(resolver, arrival);
    }

    // step 6 of section 9.2, its last: its admission, on the call's session; then the steps after
    // it, and its dispatch, or its transfer's first credit
    private void Admit(IRequestHandler resolver, Arrival arrival)
    {
        var (target, answering, _) = arrival;
        var (connectionHandle, header) = target;

        // routed, it is asked its admission, on its header and its call's session
        var judged = RefusalOf(resolver, new AdmissionRequest(connectionHandle, header) { ClientAddress = answering.From.Address, Session = answering.Session, TransportCredential = answering.TransportCredential });

        // the common call allocates nothing to wait with
        if (EventsToldOf(arrival) is not null)
        {
            var (admitted, by) = ((arrival, judged), resolver);

            OnceTold(
                arrival,
                () =>
                {
                    Admitted(by, admitted);
                });

            return;
        }

        Admitted(resolver, (arrival, judged));
    }

    private Task? EventsToldOf(Arrival arrival)
    {
        return _port.EventsToldOf(arrival.Target.ConnectionHandle, Limits.MaximumAnsweringCalls);
    }

    // a call its credential refuses, and why, which its refusal's listeners hear alone
    private void RefuseCredential((Failure Failure, string? Reason) refused, Arrival arrival)
    {
        OnceTold(
            arrival,
            () =>
            {
                Refuse(refused.Failure, (arrival.Target, arrival.Answering));
                TellRefused((AccessRefusalStage.Credential, (ProtocolCode)refused.Failure.Code, refused.Reason, null), arrival);
            });
    }

    // * what its connection's session has still to tell holds a call past its admission or its
    // credential's refusal, never a turn nor a count (spec 15.12): whatever the application writes
    // there, in an admission, a resolver or what hears a refusal, a peer has no more wait than its
    // calls hold (spec 9.2, step 3). ! marked running in this turn: a call cancelled meanwhile keeps
    // its place, as one its resolver outlives
    private void OnceTold(Arrival arrival, Action next)
    {
        if (EventsToldOf(arrival) is not { } told)
        {
            next();

            return;
        }

        _ = AnsweringCalls.Run(arrival.Answering);
        told.ContinueWith(
            (_) =>
            {
                _answeringCalls.Settle(arrival.Answering);

                if (IsResolving(arrival))
                {
                    Take(next, arrival);
                }
            },
            CancellationToken.None,
            TaskContinuationOptions.DenyChildAttach,
            Loop);
    }

    // a call its admission judged: refused, or dispatched, or its transfer's first credit
    private void Admitted(IRequestHandler resolver, (Arrival Arrival, (Failure? Refusal, AdmissionRefusals.Mark? Mark) Judged) admitted)
    {
        var (arrival, judged) = admitted;
        var (target, answering, payload) = arrival;
        var (connectionHandle, header) = target;
        var dispatched = (target, answering);

        if (judged is ({ } refusal, var mark))
        {
            Refuse(refusal, dispatched);

            // an admission's refusal, not a route's, nor an admission that failed
            if (mark is not null)
            {
                TellRefused((AccessRefusalStage.Admission, (ProtocolCode)refusal.Code, mark.Name, mark.Hook), arrival);
            }

            return;
        }

        // admitted, one that opens a subscription where nothing this side sends of its own goes is
        // refused: no notification could reach it
        if (header.OpensSubscription && !_port.IsTwoWay(connectionHandle))
        {
            Refuse(
                ProtocolFailureOf(ProtocolCode.SubscriptionUnsupported, "this connection carries no notification back"),
                dispatched);

            return;
        }

        // admitted, past its procedure's limit — or the router's — it is refused, a transfer on the
        // total it declares, before any credit
        var maximumPayloadBytes = _placement.PayloadLimitOf(resolver.MaximumPayloadBytes);
        var length = header.Total ?? payload.Length;

        if (length > maximumPayloadBytes)
        {
            Refuse(PayloadPlacement.TooLargeOf(length, maximumPayloadBytes), dispatched);

            return;
        }

        if (header.Total is not { } total)
        {
            Dispatch(resolver, (target, answering, payload));

            return;
        }

        // a transfer's opening is not its payload: refused once routed, before any credit goes;
        // opened, its call waits on the rest, which one silent too long ends, and one that waits for
        // the budget past its bound is refused, as any refusal of an opening is
        var call = new CallAddress(header.CallId, connectionHandle);
        var (receiving, refused) = _receivings.Open(payload, new TransferOpening
        {
            Call = call,
            Total = total,

            // * counted on its header as it came, the credential it carries among it
            OpeningBytes = _placement.OpeningBytesOf(arrival.Arrived),
            OnStall = () =>
            {
                Refuse(
                    ProtocolFailureOf(
                        ProtocolCode.TransferStalled,
                        string.Create(CultureInfo.InvariantCulture, $"nothing came for {Limits.TransferInactivityTimeout.TotalMilliseconds} milliseconds")),
                    dispatched);
            },
            OnRefused = (failure) =>
            {
                Refuse(failure, dispatched);
            },
        });

        if (receiving is null)
        {
            Refuse(refused ?? throw new UnreachableException(), dispatched);

            return;
        }

        // kept before its first credit goes, so a chunk that credit brings at once finds it; one that
        // waits for the budget is kept too, and granted nothing until it is admitted
        _answeringCalls.Attach(call, new RequestReceiving(target, answering, resolver, receiving));
        _receivings.Grant(receiving);
    }

    private void ReceiveNotification(Envelope envelope, string connectionHandle)
    {
        var header = (NotificationHeader)envelope.Header;

        if (!_port.TakesNotifications)
        {
            Report(ProtocolFailureOf(ProtocolCode.KindUnsupported, "this side takes no notification"), (connectionHandle, header));

            return;
        }

        // one on a call id reserved was on its way, and is dropped in silence
        if (_requester.IsReserved(header.CallId, connectionHandle))
        {
            return;
        }

        _port.OnNotification(header, (connectionHandle, envelope.Payload));
    }

    // a chunk no transfer takes: on a call abandoned, one under the credit it granted is late, and
    // dropped in silence, and one past it was never granted; on a call open without a transfer, or on
    // none, it is reported
    private void ReceiveUnplaced(Envelope envelope, (string ConnectionHandle, long? CreditEnd, bool IsOpen) unplaced)
    {
        var header = (ChunkHeader)envelope.Header;

        if (unplaced.CreditEnd is { } creditEnd)
        {
            if (envelope.Payload.Length <= creditEnd - header.Offset)
            {
                return;
            }

            Report(
                ProtocolFailureOf(ProtocolCode.CreditExceeded, string.Create(CultureInfo.InvariantCulture, $"bytes from {header.Offset} run past the credit's end of {creditEnd}")),
                (unplaced.ConnectionHandle, header));

            return;
        }

        Report(
            unplaced.IsOpen
                ? ProtocolFailureOf(ProtocolCode.EnvelopeMalformed, string.Create(CultureInfo.InvariantCulture, $"call {header.CallId} receives no transfer"))
                : ProtocolFailureOf(ProtocolCode.CallUnknown),
            (unplaced.ConnectionHandle, header));
    }

    // a chunk of a request's payload: the call is the peer's
    private void ReceiveRequestChunk(Envelope envelope, (CallAddress Call, Chunk Chunk) received)
    {
        var (call, chunk) = received;

        if (_answeringCalls.ReceivingOf(call) is not { } receiving)
        {
            ReceiveUnplaced(envelope, (call.ConnectionHandle, _answeringCalls.AbandonedEndOf(call), _answeringCalls.Has(call)));

            return;
        }

        // once whole, the payload went on to the resolver, which answers the call: a chunk ends nothing
        var wasWhole = IsWhole(receiving.Transfer);
        var (outcome, refusal) = _receivings.Place(receiving.Transfer, chunk);

        if (refusal is not null)
        {
            if (wasWhole)
            {
                Report(refusal, (call.ConnectionHandle, envelope.Header));
            }
            else
            {
                Refuse(refusal, (receiving.Target, receiving.Answering));
            }

            return;
        }

        switch (outcome)
        {
            case ChunkOutcome.Placed:
                _receivings.Grant(receiving.Transfer);
                break;
            case ChunkOutcome.Complete:
                Dispatch(receiving.Resolver, (receiving.Target, receiving.Answering, _receivings.Complete(receiving.Transfer)));
                break;

            // a chunk that brings nothing new is dropped in silence
            case ChunkOutcome.Duplicate:
                break;
        }
    }

    // a chunk of a transfer this side receives: on the peer's call id, of a request's payload; on
    // this side's, of a result's
    private void ReceiveChunk(Envelope envelope, string connectionHandle)
    {
        var header = (ChunkHeader)envelope.Header;
        var received = (new CallAddress(header.CallId, connectionHandle), new Chunk(envelope.Payload, header.IsLast, header.Offset));

        if (CallIds.SideOf(header.CallId) == _side)
        {
            _requester.ReceiveResultChunk(envelope, received);

            return;
        }

        ReceiveRequestChunk(envelope, received);
    }

    private void ReceiveCredit(CreditHeader header, string connectionHandle)
    {
        // one for no transfer this side sends may have crossed its end: dropped in silence
        if (!header.Paced)
        {
            _sendings.Credit(new CallAddress(header.CallId, connectionHandle), header.CreditEnd);

            return;
        }

        if (!_port.SendsNotifications)
        {
            Report(ProtocolFailureOf(ProtocolCode.KindUnsupported, "this side sends no notification"), (connectionHandle, header));

            return;
        }

        _port.OnSubscriptionCredit(header, connectionHandle);
    }

    private void ReceiveOnLoop(TransportMessage message, string connectionHandle)
    {
        // ! handed ahead of a dispose whose own turn came first: what that turn cleared would be kept
        // for good
        if (_isStateDisposed)
        {
            return;
        }

        var data = message.Bytes;
        EnvelopePrefix prefix;

        try
        {
            prefix = EnvelopeCodec.ReadPrefix(data.Span, _side);
        }
        catch (FailureException reason)
        {
            // what is not an envelope's prefix has no call to answer: it is reported
            _port.Report(reason, connectionHandle);

            return;
        }
        catch (Exception reason)
        {
            // as ENVELOPE_MALFORMED, its words with it, with the connection it came on
            var raised = new FailureException.Raised(FailureOrigin.Local, _side);

            _port.Report(
                // ! a detail of the side's own words: the codec's, for the side's report alone (spec 9.0)
                new FailureException(ProtocolFailureOf(ProtocolCode.EnvelopeMalformed, reason.Message), raised, new FailureExceptionOptions { Cause = reason }),
                connectionHandle);

            return;
        }

        Envelope? envelope;

        try
        {
            envelope = EnvelopeCodec.ReadEnvelope(
                data.Span,
                new EnvelopeReadOptions
                {
                    Side = _side,
                    ChunkBytes = Limits.ChunkBytes,
                    MaximumDetailBytes = Limits.MaximumDetailBytes,
                    MaximumEnvelopeBytes = Limits.MaximumEnvelopeBytes,
                });
        }
        catch (FailureException reason)
        {
            Gate(reason, (connectionHandle, prefix, false));

            return;
        }
        catch (Exception reason)
        {
            // ! a codec that throws other than a refusal throws an error of this side's own: reported,
            // its words with it, while what answers or ends a call for it is ENVELOPE_MALFORMED with
            // none of them, which a peer's bytes could reach (spec 9.0)
            var raised = new FailureException.Raised(FailureOrigin.Local, _side);

            _port.Report(
                // ! a detail of the side's own words: the codec's, for the side's report alone (spec 9.0)
                new FailureException(ProtocolFailureOf(ProtocolCode.EnvelopeMalformed, reason.Message), raised, new FailureExceptionOptions { Cause = reason }),
                connectionHandle);
            Gate(new FailureException(ProtocolFailureOf(ProtocolCode.EnvelopeMalformed), raised, new FailureExceptionOptions { Cause = reason }), (connectionHandle, prefix, true));

            return;
        }

        // an advisory kind is skipped
        if (envelope is null)
        {
            return;
        }

        // * one check an envelope while nobody listens: redacted for a listener alone
        if (_port.IsTracing)
        {
            _port.Trace(DebugDirection.Rx, new TracedEnvelope(connectionHandle, Redact(envelope.Header)));
        }

        switch (envelope.Header)
        {
            case RequestHeader request:
                ReceiveRequest(request, (connectionHandle, envelope.Payload, message));
                break;
            case ResultHeader or FailureHeader:
                _requester.ReceiveAnswer(envelope, (connectionHandle, message.MayOvertake));
                break;
            case NotificationHeader:
                ReceiveNotification(envelope, connectionHandle);
                break;
            case ChunkHeader:
                ReceiveChunk(envelope, connectionHandle);
                break;
            case CreditHeader credit:
                ReceiveCredit(credit, connectionHandle);
                break;
            case CancelHeader cancel:
                ReceiveCancel(cancel, connectionHandle);
                break;
        }
    }

    private void RejectPendingOnLoop(string reason, (string? ConnectionHandle, HashSet<CallSignals.CallSignal>? Cancelled) closed)
    {
        var connectionHandle = closed.ConnectionHandle;

        // what the connection receives and sends, what it opened, its call ids reserved and what it
        // was told of its session go with it, before anything hears of it; its transfers first, so
        // the budget the received give back grants no credit to one about to go
        _receivings.CloseAll(connectionHandle);
        _sendings.CloseAll(connectionHandle);

        var rejected = _requester.TakeAll(connectionHandle);

        _writer.Forget(connectionHandle);

        // ! the calls it answers taken last, each counted closed once all are out: nothing of the
        // connection is held as any is counted
        var aborted = _answeringCalls.TakeAll(connectionHandle);

        foreach (var answering in aborted)
        {
            EndAnswered(answering, (CallOutcome.Closed, null));
        }

        // then each call waiting settled, and each signal cancelled, application code last: a token
        // is cancelled in this turn, its callbacks after it, and a call given it settled already fails
        // as closed, not as a cancel; a resolver hears its call's rejection in a later turn, its
        // signal cancelled, a relay's leg B among them
        rejected.Reject(reason, closed.Cancelled);

        foreach (var answering in aborted)
        {
            Abort(answering, new DisconnectException(reason));
        }
    }

    // definition

    /// <summary>
    /// Cancels a call this side opened: one still waiting throws an
    /// <see cref="OperationCanceledException"/>, the peer is sent a cancel, and the call id is
    /// reserved for <paramref name="timeout"/> — the call's own when it is waiting and none is given.
    /// A call id reserved already, or a router disposed, sends nothing. A timeout is rounded to the
    /// nearest whole millisecond; infinite, a call that waited on, reserves it for the default time;
    /// any other that is not from 1 to <see cref="Clocks.LongestTimer"/>, zero among them, is an
    /// <see cref="ArgumentOutOfRangeException"/>, and nothing is done.
    /// </summary>
    public void Cancel(CallAddress call, TimeSpan? timeout = null)
    {
        var held = PendingCalls.AssertReservation(timeout);

        if (Loop.IsCurrent)
        {
            _requester.CancelOnLoop(call, held);

            return;
        }

        Post(() =>
        {
            _requester.CancelOnLoop(call, held);
        });
    }

    /// <summary>
    /// Reserves this side's call id on a connection for <paramref name="timeout"/>, rounded to the
    /// nearest whole millisecond, or for the default time for none or infinite: draws skip it, and
    /// what comes late on it is dropped in silence. Reserved twice, the later end stands. Any other
    /// timeout that is not from 1 to <see cref="Clocks.LongestTimer"/>, zero among them, is an
    /// <see cref="ArgumentOutOfRangeException"/>, as for <see cref="Cancel"/>.
    /// </summary>
    public void Reserve(CallAddress call, TimeSpan? timeout = null)
    {
        var held = PendingCalls.AssertReservation(timeout);

        if (Loop.IsCurrent)
        {
            _requester.Reserve(call, held);

            return;
        }

        Post(() =>
        {
            _requester.Reserve(call, held);
        });
    }

    /// <summary>
    /// Takes an envelope from a connection: read, traced, then dispatched by kind, on the core's
    /// scheduler, after what came before it. What does not read goes through the gate of section 9.6
    /// of the spec. The bytes must not change afterwards.
    /// </summary>
    public void Receive(ReadOnlyMemory<byte> data, string connectionHandle)
    {
        Receive(new TransportMessage(data, false), connectionHandle);
    }

    /// <summary>
    /// As <see cref="Receive(ReadOnlyMemory{byte}, string)"/>, with the credential its transport
    /// carried beside it, which a request presenting <see cref="CredentialScheme.Elsewhere"/>
    /// resolves.
    /// </summary>
    public void Receive(TransportMessage message, string connectionHandle)
    {
        Post(() =>
        {
            ReceiveOnLoop(message, connectionHandle);
        });
    }

    /// <summary>
    /// As <see cref="Receive(TransportMessage, string)"/>, with what its side runs once the job that
    /// takes it returned or threw: the release of its intake's count (spec 15.12, decision 0046).
    /// </summary>
    internal void Receive(TransportMessage message, (string ConnectionHandle, Heard Heard) received)
    {
        var (connectionHandle, heard) = received;

        Post(() =>
        {
            Taking = heard;

            try
            {
                ReceiveOnLoop(message, connectionHandle);
            }
            finally
            {
                Taking = default;
                heard.Taken?.Invoke();
            }
        });
    }

    /// <summary>
    /// Registers a resolver; a procedure out of its range, off its form or against its kind (spec
    /// 16.10), first, then a second one for its procedure, a payload's limit below 1, or a procedure
    /// its router's registry refuses to declare (spec/debugging.md 7.3), is an
    /// <see cref="ArgumentException"/>.
    /// </summary>
    public void RegisterResolver(IRequestResolver resolver)
    {
        ArgumentNullException.ThrowIfNull(resolver);

        var procedure = resolver.Procedure;

        // the call checked by the way it is declared: a resolver that notifies, or not, on this side
        Identity.Check(procedure, (Identity.ResolverWayOf(_port.Side, resolver is INotificationResolver), nameof(resolver)));

        if (resolver.MaximumPayloadBytes is < 1)
        {
            throw new ArgumentException(
                string.Create(CultureInfo.InvariantCulture, $"{procedure.ProcedureName}'s payload limit is a whole number above 0, not {resolver.MaximumPayloadBytes}"),
                nameof(resolver));
        }

        lock (_registering)
        {
            if (_resolvers.ByAddress.ContainsKey(procedure.Address) || _together?.ContainsKey(procedure.Address) is true)
            {
                throw new ArgumentException($"{procedure.ProcedureName} is already a registered resolver", nameof(resolver));
            }

            // declared as it is registered (spec/debugging.md 7.2): one its router's registry
            // refuses is not registered either
            var registered = new Registered(resolver, _metrics?.DeclareResolver(procedure, resolver is INotificationResolver));

            if (_together is { } together)
            {
                together.Add(procedure.Address, registered);
            }
            else
            {
                _resolvers.Add(registered);
            }
        }
    }

    /// <summary>
    /// Runs <paramref name="register"/>, whose resolvers and requesters this thread registers and
    /// declares are kept together: one that throws leaves none of them on the router, nor in its
    /// registry. A resolver another thread registers waits for its end. Nothing of the application's
    /// runs in it, so none is run within another.
    /// </summary>
    internal void Together(Action register)
    {
        lock (_registering)
        {
            Dictionary<ProcedureAddress, Registered> together = [];

            _together = together;

            try
            {
                if (_metrics is { } metrics)
                {
                    metrics.Together(register);
                }
                else
                {
                    register();
                }

                _resolvers = _resolvers.With(together.Values);
            }
            finally
            {
                _together = null;
            }
        }
    }

    /// <summary>Registers what answers a procedure of the protocol's own service, declared to none.</summary>
    internal void RegisterProtocolResolver(IRequestResolver resolver)
    {
        lock (_registering)
        {
            _resolvers.Add(new Registered(resolver, _metrics?.DeclareResolver(resolver.Procedure, false)));
        }
    }

    /// <summary>Refuses an authentication, told as a credential's refusal is.</summary>
    internal async Task RefuseAccess((Failure Failure, string? Reason) refused, AnswerTarget target)
    {
        if (!IsAnswering(target) || _answeringCalls.CallOf(target.Header) is not { } answering)
        {
            return;
        }

        var answered = AnswerInPlace(refused.Failure, target);

        TellRefused(
            (AccessRefusalStage.Credential, (ProtocolCode)refused.Failure.Code, refused.Reason, null),
            new Arrival(target, answering, ReadOnlyMemory<byte>.Empty) { Arrived = target.Header, From = answering.From });
        await answered;
    }

    /// <summary>
    /// Rejects what waits for an answer — from a connection only, when given — with a
    /// <see cref="DisconnectException"/> saying <paramref name="reason"/>, and forgets the calls the
    /// connection opened and the call ids it reserved; the signal of each call it opened is
    /// cancelled after, before anything waiting hears its rejection.
    /// </summary>
    public void RejectPending(string reason, string? connectionHandle = null)
    {
        RejectPending(reason, (connectionHandle, null));
    }

    /// <summary>
    /// As <see cref="RejectPending(string, string?)"/>, a close's: each call whose token was cancelled as
    /// that was told, as <see cref="CancelledOn"/> gave, fails as cancelled.
    /// </summary>
    internal void RejectPending(string reason, (string? ConnectionHandle, HashSet<CallSignals.CallSignal>? Cancelled) closed)
    {
        Post(() =>
        {
            RejectPendingOnLoop(reason, closed);
        });
    }

    /// <summary>
    /// Sends a request under a call id of this side's, and settles with its result. Throws a
    /// <see cref="FailureException"/> for a failure answered, a payload too large, or every call id
    /// taken; an <see cref="ArgumentException"/>, drawing nothing, for a procedure's limit below 1
    /// or a timeout no timer holds; a <see cref="TimeoutException"/> past its timeout, and an
    /// <see cref="OperationCanceledException"/> once its token is cancelled — once it went out,
    /// it cancels its call before its caller hears of it.
    /// </summary>
    public Task<RouterResult> Request(ReadOnlyMemory<byte> payload, CoreRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);

        return Loop.Run(() =>
        {
            return _requester.RequestOnLoop(payload, request);
        });
    }

    /// <summary>
    /// Answers a request, on its call id alone, while its call is open; once cancelled, or gone with
    /// its connection, nothing goes out. A result too large for one envelope goes as a transfer, and
    /// the task settles once its last chunk went. A result past its limit, one that would need a
    /// transfer where this side sends none, or a subscription's that would need one, is a
    /// <see cref="FailureException"/>, and nothing goes out; a failure of code 0, or an answer,
    /// whole or a transfer, to a request this side never dispatched, is an
    /// <see cref="ArgumentException"/>, and nothing goes out.
    /// </summary>
    public Task Respond(RouterAnswer response, AnswerTarget target)
    {
        ArgumentNullException.ThrowIfNull(response);

        return Loop.Run(() =>
        {
            return RespondOnLoop((response, false), target);
        });
    }

    /// <summary>
    /// Answers a request the router dispatched with <paramref name="failure"/>, in its resolver's
    /// place, as <see cref="Respond"/> does: a refusal of its own, or a server's as a subscription
    /// queued past its bounds (spec 11.10). Once that answer is the call's, its failure is what
    /// <see cref="AnsweredOf"/> gives, whether it goes or not.
    /// </summary>
    internal Task AnswerInPlace(Failure failure, AnswerTarget target)
    {
        return Loop.Run(() =>
        {
            return RespondOnLoop((RouterAnswer.OfFailure(failure), true), target);
        });
    }

    /// <summary>
    /// Sends an envelope to a connection. One past its limits is a <see cref="FailureException"/>,
    /// and nothing goes out.
    /// </summary>
    public Task Send(Envelope envelope, string connectionHandle)
    {
        ArgumentNullException.ThrowIfNull(envelope);

        return Loop.Run(() =>
        {
            return _writer.Deliver(envelope, connectionHandle);
        });
    }

    /// <summary>
    /// The failure the router answered a request it dispatched with in its resolver's place, kept
    /// once its call closed: so its resolver, its answer settled, finds it. None for a request its
    /// resolver answered, not yet answered, or never dispatched. From any thread.
    /// </summary>
    public Failure? AnsweredOf(AnswerTarget target)
    {
        ArgumentNullException.ThrowIfNull(target.Header);

        return _failuresAnswered.TryGetValue(target.Header, out var failure) ? failure : null;
    }

    /// <summary>
    /// Whether the call of a request is still to be answered; a request this side never dispatched
    /// is open to none. On the core's scheduler alone.
    /// </summary>
    internal bool IsAnswering(AnswerTarget target)
    {
        return _answeringCalls.IsAnswering(target);
    }

    /// <summary>
    /// Whether this side dispatched a request, found again by the very header it was handed: a copy
    /// was never dispatched. On the core's scheduler alone.
    /// </summary>
    internal bool IsDispatched(RequestHeader header)
    {
        return _answeringCalls.CallOf(header) is not null;
    }

    /// <summary>
    /// What a request this side dispatched presented for its credential's session, while its call is
    /// open; none in its connection's session or in none, or for a call gone. On the core's scheduler
    /// alone.
    /// </summary>
    internal Presented? PresentedOf(AnswerTarget target)
    {
        return _answeringCalls.CallOf(target.Header)?.Presented;
    }

    /// <summary>The series a procedure's notifications count into, its resolver's as it was registered; none for none.</summary>
    internal NotifyingSeries? NotifyingSeriesOf(ProcedureAddress procedure)
    {
        return _resolvers.ByAddress.TryGetValue(procedure, out var registered) ? registered.Series?.Notifying : null;
    }

    /// <summary>
    /// Sends a notification to a connection, counted into <c>Series</c> as it is handed to its
    /// transport, or as it cannot be: as <see cref="Send"/> otherwise.
    /// </summary>
    internal Task SendNotification(Envelope envelope, (string ConnectionHandle, NotifyingSeries? Series) going)
    {
        return Loop.Run(() =>
        {
            return _writer.Carrying(envelope, (going.ConnectionHandle, (null, false), null, going.Series));
        });
    }

    /// <summary>
    /// What it holds, its parts' together: the calls it waits on and reserves, those it answers and
    /// abandoned, the transfers it sends and receives, and the connections told of a session; on the
    /// core's scheduler alone.
    /// </summary>
    internal Gauges Gauges()
    {
        return Bead.Gauges.Merge(
        [
            _requester.Gauges(),
            _answeringCalls.Gauges(),
            _sendings.Gauges(),
            _receivings.Gauges(),
            _writer.Gauges(),
        ]);
    }

    /// <summary>
    /// Disposed in two steps (decision 0045): its mark at once, so what is made after fails unsent;
    /// then, in a job of its own behind what came before it, the turn it was made in included, it
    /// cancels at its peer each call its token had ended, rejects what still waits, cancels the signal
    /// of each call it still answers, and sends nothing more.
    /// </summary>
    public void Dispose()
    {
        MarkDisposed();
        Post(() =>
        {
            DisposeOnLoop(null);
        });
    }

    /// <summary>The dispose's first step, the handle's mark, set at once.</summary>
    internal void MarkDisposed()
    {
        _isDisposed = true;
        _signals.Mark();
    }

    /// <summary>
    /// Runs a call in a turn of its own behind what came before it, its token followed from now until
    /// it ends: what came first of its end and of the router's dispose ends the call (spec 9.1).
    /// </summary>
    internal Task<RouterResult> RunCall(Func<CallSignals.CallSignal?, Task<RouterResult>> call, (CancellationToken Token, string ConnectionHandle) made)
    {
        // ! followed at the call, and let go of by the requester's RequestOnLoop, or by what refuses or
        // throws ahead of it
        var signal = _signals.Follow(made.ConnectionHandle, made.Token);

        return Loop.RunBehind(() =>
        {
            try
            {
                return call(signal);
            }
            catch
            {
                signal?.Dispose();

                throw;
            }
        });
    }

    /// <summary>The calls whose token came before their connection's close, asked as that close is told.</summary>
    internal HashSet<CallSignals.CallSignal>? CancelledOn(string connectionHandle)
    {
        return _signals.CancelledOn(connectionHandle);
    }

    /// <summary>Fails each call that waits for its connection to authenticate: none goes.</summary>
    internal void RejectWaiting(Exception reason, HashSet<CallSignals.CallSignal>? cancelled = null)
    {
        _requester.RejectWaiting(reason, cancelled);
    }

    /// <summary>
    /// The dispose's job, on the core's scheduler: the calls whose token came first cancelled at their
    /// peer, then the state's mark, past which nothing goes, then what its router lets go with it, then
    /// what waits rejected, application code last.
    /// </summary>
    internal void DisposeOnLoop(Action? alongside)
    {
        _requester.EndCancelled();
        _isStateDisposed = true;
        alongside?.Invoke();
        RejectPendingOnLoop($"{Disposed} before the answer", default);
    }

    // what the requester asks of the core it serves: the core's port, its scheduler, whether its
    // dispose's job ran, its reader of a chunk no transfer takes, and its report of what it raises
    // itself
    private sealed class RequesterPort(RouterCore core) : IRouterRequesterPort
    {
        public bool IsDisposed
        {
            get
            {
                return core._isStateDisposed;
            }
        }

        public void Post(Action action)
        {
            core.Post(action);
        }

        public CallSignals.CallSignal? Follow(string connectionHandle, CancellationToken token)
        {
            return core._signals.Follow(connectionHandle, token);
        }

        public bool IsCallIdInUse(uint callId, string connectionHandle)
        {
            return core._port.IsCallIdInUse(callId, connectionHandle);
        }

        public bool IsOpen(string connectionHandle)
        {
            return core._port.IsOpen(connectionHandle);
        }

        public SessionToken? KnownSessionTokenOf(string connectionHandle)
        {
            return core._port.KnownSessionTokenOf(connectionHandle);
        }

        public bool Carries(string credential, string connectionHandle)
        {
            return core._port.Carries(credential, connectionHandle);
        }

        public bool IsSecure(string connectionHandle)
        {
            return core._port.IsSecure(connectionHandle);
        }

        public void Report(Exception reason, string? connectionHandle)
        {
            core._port.Report(reason, connectionHandle);
        }

        public void ReportFailure(Failure failure, (string ConnectionHandle, IEnvelopeHeader Header) about)
        {
            core.Report(failure, about);
        }

        public void Activity(RouterActivity kind, string connectionHandle)
        {
            core._port.Activity(kind, connectionHandle);
        }

        public void OnAnswerReceived(IEnvelopeHeader header, string connectionHandle)
        {
            core._port.OnAnswerReceived(header, connectionHandle);
        }

        public bool OnUnpairedFailure(Envelope envelope, string connectionHandle)
        {
            return core._port.OnUnpairedFailure(envelope, connectionHandle);
        }

        public void ReceiveUnplaced(Envelope envelope, (string ConnectionHandle, long? CreditEnd, bool IsOpen) unplaced)
        {
            core.ReceiveUnplaced(envelope, unplaced);
        }
    }

    // a resolver registered, and its series, made as it was declared; none while its router counts
    // nothing
    private sealed record Registered(IRequestResolver Resolver, ResolverSeries? Series);

    // the resolvers a router answers by, and the services they are of, the protocol's own aside
    private sealed class ResolverTable
    {
        public ConcurrentDictionary<ProcedureAddress, Registered> ByAddress { get; } = new();

        public ConcurrentDictionary<ushort, bool> Services { get; } = new();

        public void Add(Registered registered)
        {
            var address = registered.Resolver.Procedure.Address;

            ByAddress[address] = registered;

            if (address.ServiceId != Authentication.ProtocolService)
            {
                Services[address.ServiceId] = true;
            }
        }

        // this table and what is registered, in a table of their own
        public ResolverTable With(IReadOnlyCollection<Registered> registered)
        {
            var all = new ResolverTable();

            foreach (var one in ByAddress.Values.Concat(registered))
            {
                all.Add(one);
            }

            return all;
        }
    }

    // a request of the peer's, routed: where it is answered, its call, its payload — a transfer's
    // opening, for one — and what its credential resolves from, which the call keeps not: its header
    // as it came, and the credential its transport carried beside it
    private sealed record Arrival(AnswerTarget Target, AnsweringCall Answering, ReadOnlyMemory<byte> Payload)
    {
        public required RequestHeader Arrived { get; init; }

        public string? TransportCredential { get; init; }

        // the client's address and the port of what brought it, as its transport handed them (spec 15.1)
        public (ClientAddress? Address, int? Port) From { get; init; }

        // every member as the compiler writes it, but the credential, of which whether one was
        // carried; a header writes its credential's scheme alone
        private bool PrintMembers(StringBuilder builder)
        {
            // ! a credential's own string reaches no log, no exception's message and no debugger
            // (spec 15.1): whether there is one, alone
            builder.Append(CultureInfo.CurrentCulture, $"Target = {Target}, Answering = {Answering}, Payload = {Payload}, Arrived = {Arrived}, From = {From}, TransportCredential = ");
            builder.Append(TransportCredential is null ? "none" : "carried");

            return true;
        }
    }
}
