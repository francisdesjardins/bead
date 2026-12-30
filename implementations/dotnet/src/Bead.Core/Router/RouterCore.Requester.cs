using System.Diagnostics;
using System.Globalization;

namespace Bead;

internal sealed partial class RouterCore
{
    // what the requester asks of the core it serves
    private interface IRouterRequesterPort
    {
        // whether the core's dispose's job ran, its state's mark, read at each call
        bool IsDisposed { get; }

        // runs an action on the core's scheduler, after what came before it
        void Post(Action action);

        // follows the token of a call to a connection, beside its close and the core's dispose; none for
        // one that never ends
        CallSignals.CallSignal? Follow(string connectionHandle, CancellationToken token);

        // whether the side holds a call id beyond what the core waits on: none is drawn
        bool IsCallIdInUse(uint callId, string connectionHandle);

        // whether a connection is open
        bool IsOpen(string connectionHandle);

        // the session a connection was last told of, which a request may present
        SessionToken? KnownSessionTokenOf(string connectionHandle);

        // whether a connection's transport carries a credential beside an envelope
        bool Carries(string credential, string connectionHandle);

        // whether a connection's transport is secure
        bool IsSecure(string connectionHandle);

        // what went wrong that no call waits on, with its connection
        void Report(Exception reason, string? connectionHandle);

        // a failure the core raises itself, on what came in, for the side to hear
        void ReportFailure(Failure failure, (string ConnectionHandle, IEnvelopeHeader Header) about);

        // what the router did: sent a request, or took the response to one
        void Activity(RouterActivity kind, string connectionHandle);

        // every result and every failure received, before it is paired with its request
        void OnAnswerReceived(IEnvelopeHeader header, string connectionHandle);

        // a failure that answers no call waiting; true when the side took it
        bool OnUnpairedFailure(Envelope envelope, string connectionHandle);

        // a chunk no transfer takes, on a call open or on none, as the core reads one
        void ReceiveUnplaced(Envelope envelope, (string ConnectionHandle, long? CreditEnd, bool IsOpen) unplaced);
    }

    // calls this side starts, and the request and result transfers they hold in the shared pools
    private sealed class RouterRequester
    {
        private readonly IRouterRequesterPort _port;
        private readonly RouterSide _side;
        private readonly TimeProvider _clock;
        private readonly RouterLimits _limits;
        private readonly RouterSeries? _metrics;
        private readonly RouterWriter _writer;
        private readonly PayloadPlacement _placement;
        private readonly ReceivingTransfers _receivings;
        private readonly SendingTransfers _sendings;
        private readonly PendingCalls _pendingCalls;

        private static readonly TimeSpan ShortestTimeout = TimeSpan.FromMilliseconds(1);

        // the calls that wait for their connection to authenticate, and the last authentication that went
        private readonly Dictionary<TaskCompletionSource, CallSignals.CallSignal?> _waiting = [];
        private (CallAddress Call, PendingRequest Pending)? _authentication;

        internal RouterRequester(IRouterRequesterPort port, Options options)
        {
            _port = port;
            _side = options.Side;
            _clock = options.Clock;
            _limits = options.Limits;
            _metrics = options.Metrics;
            _writer = options.Writer;
            _placement = options.Placement;
            _receivings = options.Receivings;
            _sendings = options.Sendings;

            // what a call holds leaves with the call, whichever way the call leaves: its timer, and the
            // transfers it sends and receives
            _pendingCalls = new PendingCalls(
                _side,
                new PendingCallsOptions
                {
                    IsCallIdInUse = (callId, connectionHandle) =>
                    {
                        return _port.IsCallIdInUse(callId, connectionHandle);
                    },
                    LastCallId = options.LastCallId,
                    OnRemove = (pendingRequest) =>
                    {
                        if (pendingRequest.Receiving is { } receiving)
                        {
                            _receivings.Close(receiving.Transfer);
                        }

                        if (pendingRequest.Sending is { } sending)
                        {
                            _sendings.Close(sending);
                        }
                    },
                    Post = _port.Post,
                    Clock = _clock,
                    OnUnarmed = _port.Report,
                });
        }

        internal sealed record Options
        {
            internal required RouterSide Side { get; init; }

            internal required TimeProvider Clock { get; init; }

            internal required RouterLimits Limits { get; init; }

            internal RouterSeries? Metrics { get; init; }

            internal uint? LastCallId { get; init; }

            internal required RouterWriter Writer { get; init; }

            internal required PayloadPlacement Placement { get; init; }

            internal required ReceivingTransfers Receivings { get; init; }

            internal required SendingTransfers Sendings { get; init; }
        }

        // whether a call id of this side's is reserved on a connection
        internal bool IsReserved(uint callId, string connectionHandle)
        {
            return _pendingCalls.IsReserved(callId, connectionHandle);
        }

        // reserves a call id, as the core's Reserve does
        internal void Reserve(CallAddress call, TimeSpan? timeout)
        {
            _pendingCalls.Reserve(call, timeout);
        }

        // the pending calls' gauges
        internal Gauges Gauges()
        {
            return _pendingCalls.Gauges();
        }

        // takes every call waiting on one connection, or on all, out of the pending calls, for them to
        // be rejected with a DisconnectException after
        internal Detached TakeAll(string? connectionHandle)
        {
            return new Detached(this, _pendingCalls.TakeAll(connectionHandle));
        }

        // the calls taken, which rejects them
        internal sealed class Detached(RouterRequester requester, IReadOnlyList<PendingRequest> entries)
        {
            internal void Reject(string reason, HashSet<CallSignals.CallSignal>? cancelled)
            {
                foreach (var pendingRequest in entries)
                {
                    pendingRequest.Reject(requester.IsFirst(pendingRequest.Signal, cancelled)
                        ? Cancelled(pendingRequest)
                        : new DisconnectException(reason));
                }
            }
        }

        // whether a call its connection's close, or its router's dispose, ends now is its token's,
        // cancelled as that was made, among those `cancelled` as a close was told (spec 9.1)
        private bool IsFirst(CallSignals.CallSignal? signal, HashSet<CallSignals.CallSignal>? cancelled)
        {
            return signal is not null && (_port.IsDisposed ? signal.HasCancelled : cancelled?.Contains(signal) is true);
        }

        // what its token ends a call with: one that went, and one that waits, under no call id yet
        private static OperationCanceledException Cancelled(PendingRequest pendingRequest)
        {
            return new OperationCanceledException(
                string.Create(CultureInfo.InvariantCulture, $"call {pendingRequest.CallId} was cancelled"),
                pendingRequest.Signal?.Token ?? CancellationToken.None);
        }

        private static OperationCanceledException Cancelled(CallSignals.CallSignal signal)
        {
            return new OperationCanceledException("the call was cancelled", signal.Token);
        }

        // ends each call that went and its token ended, its peer told: asked once the dispose was made,
        // ahead of the state's mark, past which nothing goes (spec 10.1)
        internal void EndCancelled()
        {
            foreach (var (call, pendingRequest) in _pendingCalls.All().ToArray())
            {
                if (pendingRequest is { IsSent: true, Signal.HasCancelled: true })
                {
                    EndPending(Cancelled(pendingRequest), (call, pendingRequest));
                }
            }
        }

        private static TimeoutException TimedOut(TimeSpan delay)
        {
            return new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"no answer came in {delay.TotalMilliseconds} milliseconds"));
        }

        private static bool IsTimeout(TimeSpan delay)
        {
            return delay > TimeSpan.Zero && delay != Timeout.InfiniteTimeSpan;
        }

        // tells the peer a call this side opened is cancelled, once, and reserves its call id in the same
        // step, so nothing drawn meanwhile takes it; a cancel that cannot go out is reported
        private void SendCancel(CallAddress call, TimeSpan? timeout)
        {
            // a disposed router sends nothing; a call id reserved already had its cancel
            if (_port.IsDisposed || _pendingCalls.IsReserved(call.CallId, call.ConnectionHandle))
            {
                return;
            }

            _pendingCalls.Reserve(call, timeout);
            _writer.SendReporting(new Envelope { Header = new CancelHeader { CallId = call.CallId } }, call.ConnectionHandle);
        }

        // how long a call id stays reserved once its call ends: as its timeout says — and, once its
        // result came in part, as long as the peer keeps the call abandoned, should that be longer, since
        // what the credit let the peer send may still come
        private TimeSpan ReservedFor(PendingRequest pendingRequest, TimeSpan? timeout = null)
        {
            var given = timeout ?? pendingRequest.Timeout;

            if (pendingRequest.Receiving is null)
            {
                return given;
            }

            var reservation = PendingCalls.ReservationOf(given);

            return reservation > _limits.TransferInactivityTimeout ? reservation : _limits.TransferInactivityTimeout;
        }

        // ends a call this side waits on before its answer came whole: forgotten first, so what it holds
        // goes with it, then the peer told to cancel it, then the caller told; a call ended already ends
        // no more
        private void EndPending(Exception reason, (CallAddress Call, PendingRequest PendingRequest) waiting)
        {
            var (call, pendingRequest) = waiting;

            if (!ReferenceEquals(_pendingCalls.Get(call), pendingRequest))
            {
                return;
            }

            _pendingCalls.Forget(call);
            SendCancel(call, ReservedFor(pendingRequest));
            pendingRequest.Reject(reason);
        }

        // sets a waiting call's timer going again, which its caller waits on too: past `delay`, a
        // TimeoutException; none for no positive delay, nor for a call ended already. A timer that fired
        // as it was set going again — its end on its way to the scheduler — ends nothing. One the clock
        // refuses leaves the one before it running, reported; with none before, it fails the call,
        // thrown before its request goes, cancelled once it went (decision 0011)
        private void Wait(TimeSpan delay, (CallAddress Call, PendingRequest PendingRequest) waiting)
        {
            var (call, pendingRequest) = waiting;

            if (!ReferenceEquals(_pendingCalls.Get(call), pendingRequest))
            {
                return;
            }

            var generation = pendingRequest.TimerGeneration + 1;
            ITimer? timer;

            try
            {
                timer = IsTimeout(delay)
                    ? _clock.CreateTimer(
                        (_) =>
                        {
                            _port.Post(() =>
                            {
                                if (pendingRequest.TimerGeneration != generation)
                                {
                                    return;
                                }

                                EndPending(TimedOut(delay), (call, pendingRequest));
                            });
                        },
                        null,
                        delay,
                        Timeout.InfiniteTimeSpan)
                    : null;
            }
            catch (Exception reason) when (pendingRequest.Timer is not null
                || (pendingRequest.Receiving is { } receiving && _receivings.IsWaiting(receiving.Transfer)))
            {
                // a result that waits for the budget bounds its call by its wait (spec 12.4)
                _port.Report(reason, call.ConnectionHandle);

                return;
            }
            catch (Exception reason) when (pendingRequest.IsSent)
            {
                EndPending(reason, (call, pendingRequest));

                return;
            }

            pendingRequest.Timer?.Dispose();
            pendingRequest.TimerGeneration = generation;
            pendingRequest.Timer = timer;
        }

        // the credential a call of this side's own presents, as its options ask, and what its transport
        // carries beside it: OPAQUE stands for the connection's session as this side knows it, and a
        // side that knows none fails the call before it goes, as its peer would refuse it; a bearer
        // credential its transport cannot carry, or would carry off the machine in the clear, fails it
        // before it goes too, DESTINATION_UNREACHABLE, nothing tried
        private (Credential? Presented, string? Carried) PresentedOf(CoreRequest request)
        {
            var asked = request.Options.Credential;
            var connectionHandle = request.ConnectionHandle;
            var known = asked is { Scheme: CredentialScheme.Opaque, SessionToken: null } ? _port.KnownSessionTokenOf(connectionHandle) : null;
            var (presented, carried, refusal) = CallSession.PresentedCredentialOf(asked, known);

            // * what the call presents, against what the connection carries: over a WebSocket, the bytes
            // its upgrade carried alone (spec 13.4)
            var carries = carried is { } bytes && _port.Carries(bytes, connectionHandle);

            // asked of a JWT, and of an ELSEWHERE that is carried, alone: what its transport throws
            // fails the call
            var isSecure = (carries || presented is { Scheme: CredentialScheme.Jwt }) && _port.IsSecure(connectionHandle);

            refusal ??= CallSession.UncarriedOf(presented, (carries, isSecure));

            if (refusal is not null)
            {
                throw new FailureException(refusal, new FailureException.Raised(FailureOrigin.Local, _side))
                {
                    DestinationId = request.Options.DestinationId,
                    ProcedureAddress = request.Procedure.Address,
                };
            }

            return (presented, carried);
        }

        // * a refusal its router judged before the call came goes first, then the connection's state,
        // then the credential's, whose transport is asked of no connection that is gone
        private void AssertGoes(CoreRequest request)
        {
            if (request.Refusal is { } judged)
            {
                throw new FailureException(judged, new FailureException.Raised(FailureOrigin.Local, _side))
                {
                    DestinationId = request.Options.DestinationId,
                    ProcedureAddress = request.Procedure.Address,
                };
            }

            if (request.Lost is { } lost)
            {
                throw new DisconnectException(lost);
            }

            // a call to a connection not open fails as one whose connection closes: one race with a close
            if (!_port.IsOpen(request.ConnectionHandle))
            {
                throw new DisconnectException($"{request.ConnectionHandle} is not an open connection");
            }
        }

        private bool IsAuthenticating
        {
            get
            {
                return _authentication is { } authentication && ReferenceEquals(_pendingCalls.Get(authentication.Call), authentication.Pending);
            }
        }

        // ! as many calls waiting as its peer answers at once: one more would be refused, so it
        // fails before it goes, drawing no call id, as an HTTP/2 endpoint never passes the streams
        // its peer lets it open (spec 9.1; RFC 9113 §5.1.2)
        private void AssertPlace(CoreRequest request)
        {
            // ! a call that waits for an authentication has its place already, and the authentication
            // takes one only while no call waits for it (spec 13.14)
            var waiting = request.Procedure.ServiceId == Authentication.ProtocolService ? 0 : Math.Max(_waiting.Count - (IsAuthenticating ? 1 : 0), 0);

            if (_pendingCalls.CountOn(request.ConnectionHandle) + waiting >= _limits.MaximumAnsweringCalls)
            {
                throw new FailureException(
                    ProtocolFailureOf(
                        ProtocolCode.CapacityExceeded,
                        string.Create(CultureInfo.InvariantCulture, $"the calls waiting on {request.ConnectionHandle} are {_limits.MaximumAnsweringCalls} at most")),
                    new FailureException.Raised(FailureOrigin.Local, _side))
                {
                    DestinationId = request.Options.DestinationId,
                    ProcedureAddress = request.Procedure.Address,
                };
            }
        }

        // fails each call that waits for its connection to authenticate: none goes
        internal void RejectWaiting(Exception reason, HashSet<CallSignals.CallSignal>? cancelled)
        {
            foreach (var (waiting, signal) in _waiting)
            {
                waiting.TrySetException(signal is not null && IsFirst(signal, cancelled) ? Cancelled(signal) : reason);
            }
        }

        // runs `ended` in a turn of its own once a call's token ends it, unless the dispose came first
        private CancellationTokenRegistration Registered(CallSignals.CallSignal signal, Action ended)
        {
            return signal.Token.Register(() =>
            {
                _port.Post(() =>
                {
                    if (signal.HasCancelled)
                    {
                        ended();
                    }
                });
            });
        }

        // waits for its connection to authenticate, in a place of its own: the credential it presents
        // then, and how long it still has. * Its timer, its token, its connection and a dispose each end
        // the wait in a turn, as they end a call that went: the first to come does
        private async Task<ResolvedRequestOptions> WaitedOptionsOf(CoreRequest request, (Func<Task> Ready, CallSignals.CallSignal? Signal) waits)
        {
            AssertGoes(request);
            AssertPlace(request);

            var options = request.Options;
            var from = _clock.GetTimestamp();
            var waiting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            void End(Exception reason)
            {
                if (_waiting.ContainsKey(waiting))
                {
                    waiting.TrySetException(reason);
                }
            }

            using var timer = IsTimeout(options.Timeout)
                ? _clock.CreateTimer(
                    (_) =>
                    {
                        _port.Post(() =>
                        {
                            End(TimedOut(options.Timeout));
                        });
                    },
                    null,
                    options.Timeout,
                    Timeout.InfiniteTimeSpan)
                : null;

            _waiting.Add(waiting, waits.Signal);

            try
            {
                using var registration = waits.Signal is { } signal
                    ? Registered(signal, () =>
                    {
                        End(Cancelled(signal));
                    })
                    : default;
                var ready = waits.Ready();

                await Task.WhenAny(waiting.Task, ready);

                // ! what ended the call first, though its connection authenticated behind it in this turn
                await (waiting.Task.IsCompleted ? waiting.Task : ready);

                // ! cancelled as its connection authenticated, ahead of this turn: it goes nowhere
                if (waits.Signal is { HasCancelled: true })
                {
                    throw Cancelled(waits.Signal);
                }

                var left = options.Timeout - _clock.GetElapsedTime(from);

                return options with
                {
                    Credential = request.Presented?.Invoke(),
                    Timeout = !IsTimeout(options.Timeout) ? options.Timeout : left > ShortestTimeout ? left : ShortestTimeout,
                };
            }
            finally
            {
                _waiting.Remove(waiting);
            }
        }

        // what a request of the side's own goes out as, or why it does not, before it goes: a
        // connection not open, its credential, as many calls waiting as its peer answers, no call id
        // free, its payload past its limit, or a transfer its opening's header leaves no room
        private (RequestHeader Header, OutgoingTransfer? Outgoing, string? Carried) HeaderOf(
            ReadOnlyMemory<byte> payload,
            (CoreRequest Request, int MaximumPayloadBytes) going)
        {
            var (request, maximumPayloadBytes) = going;
            var options = request.Options;
            var procedure = request.Procedure;

            AssertGoes(request);

            var (credential, carried) = PresentedOf(request);

            // one that waited has its place already
            if (request.Ready is null)
            {
                AssertPlace(request);
            }

            var callId = _pendingCalls.Draw(request.ConnectionHandle)
                ?? throw new FailureException(
                    ProtocolFailureOf(ProtocolCode.CapacityExceeded, $"every call id of {request.ConnectionHandle} is in use"),
                    new FailureException.Raised(FailureOrigin.Local, _side))
                {
                    DestinationId = options.DestinationId,
                    ProcedureAddress = procedure.Address,
                };
            var header = new RequestHeader
            {
                CallId = callId,
                ServiceId = procedure.ServiceId,
                ProcedureId = procedure.ProcedureId,
                DestinationId = options.DestinationId,
                OpensSubscription = request.OpensSubscription,
                Paced = request.Paced,
                Credential = credential,
            };

            // how it goes is decided before anything is kept of it: past its limit, nothing goes
            var (outgoing, refusal) = _placement.TransferOf(payload, (header, maximumPayloadBytes));

            if (refusal is not null)
            {
                throw new FailureException(refusal, new FailureException.Raised(FailureOrigin.Local, _side))
                {
                    DestinationId = options.DestinationId,
                    Header = Redact(header),
                    ProcedureAddress = procedure.Address,
                };
            }

            return (header, outgoing, carried);
        }

        // lays out the header `request` goes out with, its call id aside: a JWT, whose token its caller
        // gives, may be longer than any header holds; OPAQUE, 16 bytes, and ELSEWHERE, none, always fit,
        // OPAQUE's token known only once the call starts.
        // Throws an ArgumentException past 1,020 bytes
        private static void AssertHeaderHolds(CoreRequest request)
        {
            var options = request.Options;
            var asked = options.Credential is { Scheme: not (CredentialScheme.None or CredentialScheme.Opaque or CredentialScheme.Elsewhere) } given
                ? given
                : (Credential?)null;

            EnvelopeCodec.HeaderBytesOf(new RequestHeader
            {
                CallId = 1,
                ServiceId = request.Procedure.ServiceId,
                ProcedureId = request.Procedure.ProcedureId,
                DestinationId = options.DestinationId,
                OpensSubscription = request.OpensSubscription,
                Paced = request.Paced,
                Credential = asked,
            });
        }

        internal async Task<RouterResult> RequestOnLoop(ReadOnlyMemory<byte> payload, CoreRequest request)
        {
            var options = request.Options;
            var procedure = request.Procedure;

            // * followed since the call by the router that made it; from here for one no router follows, a
            // relay's leg B or an authentication
            using var signal = request.Signal ?? _port.Follow(request.ConnectionHandle, options.CancellationToken);

            // what no call can take draws nothing
            if (procedure.MaximumPayloadBytes is < 1)
            {
                throw new ArgumentException(
                    string.Create(CultureInfo.InvariantCulture, $"a payload's limit is a whole number above 0, not {procedure.MaximumPayloadBytes}"),
                    nameof(request));
            }

            // held, which its timer, its reservation and its TimeoutException all take
            var timeout = Clocks.AssertHeld(("a call's timeout", nameof(RequestOptions.Timeout)), options.Timeout);

            // ! a credential no call presents is a programmer's error, before a token cancelled already,
            // as the TypeScript side reads a call's credential before its signal (spec/debugging.md 9.3)
            CallSession.AssertPresentable(options.Credential);

            // ! a credential no header of its request holds, whatever its payload, is a programmer's
            // error, thrown before the call starts and not counted (spec 4.4)
            AssertHeaderHolds(request);

            // drawn once the call starts: a cancelled token draws nothing
            if (signal is { HasCancelled: true })
            {
                throw new OperationCanceledException(signal.Token);
            }

            // * nothing made it a programmer's error: the call starts (spec/debugging.md 9.3), and each
            // refusal after ends it in this turn
            var counted = _metrics is { } metrics ? StartedOf(request.Series?.Calls ?? metrics.Made, _clock) : (StartedCall?)null;
            var maximumPayloadBytes = _placement.PayloadLimitOf(procedure.MaximumPayloadBytes);
            RequestHeader header;
            OutgoingTransfer? outgoing;
            string? carried;

            try
            {
                if (request.Ready is { } ready)
                {
                    request = request with { Options = await WaitedOptionsOf(request, (ready, signal)) };
                    options = request.Options;
                    timeout = options.Timeout;
                }

                (header, outgoing, carried) = HeaderOf(payload, (request, maximumPayloadBytes));
            }
            catch (Exception reason)
            {
                counted?.End(StartedCall.EndingOf(reason));

                throw;
            }

            var callId = header.CallId;
            var pendingRequest = new PendingRequest
            {
                CallId = callId,
                Carried = carried,
                Counted = counted,
                DestinationId = options.DestinationId,
                MaximumPayloadBytes = maximumPayloadBytes,
                OnSent = request.OnSent,
                ProcedureAddress = procedure.Address,
                Signal = signal,
                Timeout = timeout,
            };
            var call = new CallAddress(callId, request.ConnectionHandle);

            _pendingCalls.Add(call, pendingRequest);

            if (procedure.ServiceId == Authentication.ProtocolService)
            {
                _authentication = (call, pendingRequest);
            }

            try
            {
                request.OnCallId?.Invoke(callId);

                // a request that goes whole waits on its timeout; one that goes as a transfer, on its
                // inactivity while it goes
                Wait(outgoing is null ? timeout : _limits.TransferInactivityTimeout, (call, pendingRequest));
            }
            catch (Exception reason)
            {
                // a hook that throws, or a clock that refuses its timer, fails its own call: nothing of
                // it went, and nothing of it is kept
                _pendingCalls.Forget(call, pendingRequest);
                counted?.End(StartedCall.EndingOf(reason));

                throw;
            }

            // its token ends it: rejected here, on the core's scheduler
            using var registration = signal is not null
                ? Registered(signal, () =>
                {
                    if (ReferenceEquals(_pendingCalls.Get(call), pendingRequest))
                    {
                        pendingRequest.Reject(Cancelled(pendingRequest));
                    }
                })
                : default;

            if (outgoing is null)
            {
                _ = SendRequest(new Envelope { Header = header, Payload = payload }, (call, pendingRequest));
            }
            else
            {
                SendRequestTransfer(outgoing, (header, call, pendingRequest));
            }

            try
            {
                return await pendingRequest.Task;
            }
            catch (OperationCanceledException) when (pendingRequest.IsSent && ReferenceEquals(_pendingCalls.Get(call), pendingRequest))
            {
                // gone out and unanswered, ended by its token: the peer is told before the caller hears
                // of it, so a call made again in its place goes out behind the cancel
                _pendingCalls.Forget(call);
                SendCancel(call, ReservedFor(pendingRequest));

                throw;
            }
            finally
            {
                // its own entry only: a response or a close took it out already, and another may hold it
                _pendingCalls.Forget(call, pendingRequest);
            }
        }

        // a request whole, or a transfer's opening: its activity is said once its last bytes went
        private async Task SendRequest(Envelope envelope, (CallAddress Call, PendingRequest PendingRequest) waiting)
        {
            var (call, pendingRequest) = waiting;

            // the transport has it: its hook told so; one that throws ends the call as its timer would,
            // the peer told to cancel it, and fails it with that throw
            void HandedOff()
            {
                pendingRequest.IsSent = true;

                try
                {
                    pendingRequest.OnSent?.Invoke(true);
                }
                catch (Exception thrown)
                {
                    EndPending(thrown, (call, pendingRequest));
                }
            }

            try
            {
                await _writer.Carrying(envelope, (call.ConnectionHandle, (pendingRequest.Carried, ((RequestHeader)envelope.Header).ServiceId == Authentication.ProtocolService), HandedOff, null));

                if (((RequestHeader)envelope.Header).Total is null)
                {
                    _port.Activity(RouterActivity.Request, call.ConnectionHandle);
                }
            }
            catch (Exception reason)
            {
                // handed over, then refused by the transport: nothing of it went out. Its hook is told
                // so only while its call still waits, and a throw of it is the call's failure
                if (pendingRequest.IsSent && ReferenceEquals(_pendingCalls.Get(call), pendingRequest))
                {
                    try
                    {
                        pendingRequest.OnSent?.Invoke(false);
                    }
                    catch (Exception thrown)
                    {
                        reason = thrown;
                    }
                }

                // ! a dispose that closed the transport under it rejects it as disposed, as its rejection
                // posted after would: which comes first is a race, and the TypeScript side has none
                pendingRequest.Reject(_port.IsDisposed ? new DisconnectException($"{Disposed} before the answer") : reason);
            }
        }

        // a request as a transfer: its opening, then each chunk credited; the call waits on the
        // transfer's inactivity, then on its own timeout once the last chunk is handed off
        private void SendRequestTransfer(OutgoingTransfer outgoing, (RequestHeader Header, CallAddress Call, PendingRequest PendingRequest) waiting)
        {
            var (header, call, pendingRequest) = waiting;

            void Progress()
            {
                Wait(_limits.TransferInactivityTimeout, (call, pendingRequest));
            }

            // the last one handed off, the call waits on its timeout — unless a result opened as it went,
            // which waits on its own inactivity
            void Sent()
            {
                if (pendingRequest.Receiving is null)
                {
                    Wait(pendingRequest.Timeout, (call, pendingRequest));
                }
            }

            async Task SendChunk(Chunk chunk)
            {
                try
                {
                    await _writer.Carrying(PayloadPlacement.ChunkEnvelopeOf(call.CallId, chunk), (call.ConnectionHandle, (null, header.ServiceId == Authentication.ProtocolService), chunk.IsLast ? Sent : Progress, null));
                }
                catch (Exception reason)
                {
                    // one that cannot go out ends the call: the peer, which holds a part of it, cancels it
                    EndPending(reason, (call, pendingRequest));

                    return;
                }

                if (chunk.IsLast)
                {
                    _port.Activity(RouterActivity.Request, call.ConnectionHandle);
                }
            }

            void Send(Chunk chunk)
            {
                _ = SendChunk(chunk);
            }

            // kept before its opening goes, so a credit that comes back as it goes finds it
            pendingRequest.Sending = _sendings.Open(outgoing, (call, Progress, Send));
            _ = SendRequest(new Envelope { Header = header with { Total = outgoing.Total }, Payload = outgoing.Opening }, (call, pendingRequest));
        }

        internal void CancelOnLoop(CallAddress call, TimeSpan? timeout)
        {
            var pendingRequest = _pendingCalls.Get(call);

            _pendingCalls.Forget(call);

            // a request the transport never had leaves nothing at the other end to cancel
            if (pendingRequest is null || pendingRequest.IsSent)
            {
                SendCancel(call, pendingRequest is null ? timeout : ReservedFor(pendingRequest, timeout));
            }

            // heard after the cancel went out, so a call made again in its place goes out behind it
            pendingRequest?.Reject(new OperationCanceledException(string.Create(CultureInfo.InvariantCulture, $"call {call.CallId} was cancelled")));
        }

        // an answer of this layout that does not read: it ends the call it answers, if one waits
        internal void GateMalformedAnswer(FailureException failure, (CallAddress Call, bool IsReported) received)
        {
            var (call, isReported) = received;
            var connectionHandle = call.ConnectionHandle;
            var callId = call.CallId;
            var pendingRequest = _pendingCalls.Get(call);

            if (pendingRequest is null)
            {
                // an answer of this layout on a call id reserved is late, and dropped in silence
                if (_pendingCalls.IsReserved(callId, connectionHandle))
                {
                    return;
                }

                if (!isReported)
                {
                    _port.Report(failure, connectionHandle);
                }

                return;
            }

            // the call it answers would otherwise wait out its timeout; the peer is told
            EndPending(
                new FailureException(failure.Failure, new FailureException.Raised(failure.Origin, failure.Side))
                {
                    DestinationId = pendingRequest.DestinationId,
                    ProcedureAddress = pendingRequest.ProcedureAddress,
                },
                (call, pendingRequest));
        }

        // a chunk of this layout that does not read: it ends the result's transfer it was for
        internal void GateMalformedResultChunk(FailureException failure, (CallAddress Call, bool IsReported) gated)
        {
            var (call, isReported) = gated;
            var invalid = ProtocolFailureOf(ProtocolCode.ChunkInvalid, failure.Failure.Detail);
            var pendingRequest = _pendingCalls.Get(call);

            if (pendingRequest?.Receiving is not null)
            {
                EndPending(
                    new FailureException(invalid, new FailureException.Raised(FailureOrigin.Local, _side))
                    {
                        DestinationId = pendingRequest.DestinationId,
                        ProcedureAddress = pendingRequest.ProcedureAddress,
                    },
                    (call, pendingRequest));

                return;
            }

            if (_pendingCalls.IsReserved(call.CallId, call.ConnectionHandle))
            {
                return;
            }

            if (!isReported)
            {
                _port.Report(failure, call.ConnectionHandle);
            }
        }

        internal void ReceiveAnswer(Envelope envelope, (string ConnectionHandle, bool MayOvertake) received)
        {
            var (connectionHandle, mayOvertake) = received;
            var header = envelope.Header;
            var call = new CallAddress(header.CallId, connectionHandle);

            _port.OnAnswerReceived(header, connectionHandle);

            var pendingRequest = _pendingCalls.Get(call);

            if (pendingRequest is null)
            {
                // a failure may end a call the side keeps open once answered — a subscription
                if (envelope.Failure is not null && _port.OnUnpairedFailure(envelope, connectionHandle))
                {
                    return;
                }

                // one on a call id reserved is late, and dropped in silence
                if (_pendingCalls.IsReserved(header.CallId, connectionHandle))
                {
                    return;
                }

                _port.ReportFailure(ProtocolFailureOf(ProtocolCode.CallUnknown), (connectionHandle, header));

                return;
            }

            if (envelope.Failure is { } failure)
            {
                // out before it settles, so the same response again, even in the same read, pairs with
                // nothing; a result it received in part goes with it, what that credit let the peer send
                // dropped in silence behind its call id reserved
                _pendingCalls.Forget(call, pendingRequest);

                if (pendingRequest.Receiving is not null)
                {
                    _pendingCalls.Reserve(call, ReservedFor(pendingRequest));
                }

                pendingRequest.Reject(new FailureException(failure, FailureException.RaisedOf(failure, _side))
                {
                    DestinationId = pendingRequest.DestinationId,
                    Header = Redact(header),
                    MayOvertake = mayOvertake,
                    ProcedureAddress = pendingRequest.ProcedureAddress,
                });
                _port.Activity(RouterActivity.Response, connectionHandle);

                return;
            }

            // a result that comes in a transfer answered the call: another answers nothing
            if (pendingRequest.Receiving is not null)
            {
                _port.ReportFailure(
                    ProtocolFailureOf(ProtocolCode.EnvelopeMalformed, string.Create(CultureInfo.InvariantCulture, $"call {header.CallId} is answered already, by a transfer")),
                    (connectionHandle, header));

                return;
            }

            var result = (ResultHeader)header;

            if (result.Total is not { } total)
            {
                // out before it settles, so the same response again, even in the same read, pairs with nothing
                _pendingCalls.Forget(call, pendingRequest);
                pendingRequest.Resolve(new RouterResult(result, envelope.Payload));
                _port.Activity(RouterActivity.Response, connectionHandle);

                return;
            }

            // a transfer's opening is not its result: one refused — past its procedure's limit, say — ends
            // the call, and the peer, which holds the result still, is told to cancel it, as one that
            // waits for the budget past its bound does; admitted, the call waits on the rest, which one
            // silent too long ends — its own timer, rather than the transfer's
            FailureException RefusedOf(Failure failure)
            {
                return new FailureException(failure, new FailureException.Raised(FailureOrigin.Local, _side))
                {
                    DestinationId = pendingRequest.DestinationId,
                    Header = Redact(header),
                    ProcedureAddress = pendingRequest.ProcedureAddress,
                };
            }

            Receiving? receiving;
            Failure? refusal;

            try
            {
                (receiving, refusal) = total > pendingRequest.MaximumPayloadBytes
                    ? (null, PayloadPlacement.TooLargeOf(total, pendingRequest.MaximumPayloadBytes))
                    : _receivings.Open(envelope.Payload, new TransferOpening
                    {
                        Call = call,
                        Total = total,
                        OpeningBytes = _placement.OpeningBytesOf(result),
                        OnRefused = (failure) =>
                        {
                            EndPending(RefusedOf(failure), (call, pendingRequest));
                        },
                        OnAdmitted = () =>
                        {
                            Wait(_limits.TransferInactivityTimeout, (call, pendingRequest));
                        },
                    });
            }
            catch (Exception reason)
            {
                // a timer its clock refused: nothing would bound its wait for the budget (decision 0011)
                EndPending(reason, (call, pendingRequest));

                return;
            }

            if (receiving is null)
            {
                EndPending(RefusedOf(refusal ?? throw new UnreachableException()), (call, pendingRequest));

                return;
            }

            // kept before its first credit goes, so a chunk that credit brings at once finds it, and
            // before its call waits, which ends it should its clock refuse
            pendingRequest.Receiving = new ResultReceiving(result, receiving);

            // * one that waits for the budget holds its call by its wait alone, and its admission sets
            // the call's inactivity going (spec 12.8)
            Wait(_receivings.IsWaiting(receiving) ? Timeout.InfiniteTimeSpan : _limits.TransferInactivityTimeout, (call, pendingRequest));
            _receivings.Grant(receiving);
        }

        // a chunk of a call's result: the call is this side's
        internal void ReceiveResultChunk(Envelope envelope, (CallAddress Call, Chunk Chunk) received)
        {
            var (call, chunk) = received;
            var pendingRequest = _pendingCalls.Get(call);

            if (pendingRequest?.Receiving is not { } receiving)
            {
                // one on a call id reserved was on its way, and is dropped in silence
                if (_pendingCalls.IsReserved(call.CallId, call.ConnectionHandle))
                {
                    return;
                }

                _port.ReceiveUnplaced(envelope, (call.ConnectionHandle, null, pendingRequest is not null));

                return;
            }

            var (outcome, refusal) = _receivings.Place(receiving.Transfer, chunk);

            if (refusal is not null)
            {
                EndPending(
                    new FailureException(refusal, new FailureException.Raised(FailureOrigin.Local, _side))
                    {
                        DestinationId = pendingRequest.DestinationId,
                        ProcedureAddress = pendingRequest.ProcedureAddress,
                    },
                    (call, pendingRequest));

                return;
            }

            switch (outcome)
            {
                // bytes placed are progress
                case ChunkOutcome.Placed:
                    Wait(_limits.TransferInactivityTimeout, (call, pendingRequest));
                    _receivings.Grant(receiving.Transfer);
                    break;
                case ChunkOutcome.Complete:
                    var payload = _receivings.Complete(receiving.Transfer);

                    // out before it settles; what its credit let the peer send may still come, a copy or
                    // out of order, and its call id stays reserved, for it to be dropped in silence
                    _pendingCalls.Forget(call, pendingRequest);
                    _pendingCalls.Reserve(call, ReservedFor(pendingRequest));
                    pendingRequest.Resolve(new RouterResult(receiving.Header, payload));
                    _port.Activity(RouterActivity.Response, call.ConnectionHandle);
                    break;

                // a chunk that brings nothing new is dropped in silence
                case ChunkOutcome.Duplicate:
                    break;
            }
        }
    }
}
