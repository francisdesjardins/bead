using System.Collections.Concurrent;
using System.Globalization;
using System.Runtime.ExceptionServices;

namespace Bead;

/// <summary>
/// What a client's router needs of its transport: what its one connection delivers, its close, its
/// replacement when it reconnects, a way to send on it, and the clock it runs on.
/// </summary>
public interface IRouterClientTransport
{
    /// <summary>What its timers run on: the clock of the stack built on it.</summary>
    TimeProvider Clock { get; }

    /// <summary>
    /// The connection delivered a message: an envelope, and the credential carried beside it, which
    /// no client is ever given.
    /// </summary>
    event Action<TransportMessage>? Message;

    /// <summary>
    /// The connection closed: whether it was clean — what this side's close was told, false when the
    /// peer or the network closed it — and whether it was dropped without a close handshake.
    /// </summary>
    event Action<bool, bool>? Close;

    /// <summary>
    /// A reconnection starts: what was sent on the connection it replaces will not be answered
    /// there, and that connection tells no close. Never raised by default, for a transport that does
    /// not reconnect.
    /// </summary>
    event Action? Reconnect
    {
        add
        {
        }

        remove
        {
        }
    }

    /// <summary>
    /// Hands <paramref name="message"/> to the connection: at once, in order, without blocking; the
    /// task settles once it was sent, or could not be. Its credential goes over HTTP in the
    /// <c>Authorization</c> of its <c>POST</c>, over a WebSocket in its upgrade's, written as it
    /// connects; a worker carries none.
    /// </summary>
    Task Send(TransportMessage message);

    /// <summary>
    /// Pauses it whole, its router behind (spec 15.12, decision 0046): it hands nothing more, and
    /// holds what it already received, whole or still arriving, in order, until <see cref="Resume"/>;
    /// while it holds anything, what comes next waits behind it, paused or not. What it holds of a
    /// connection goes with that connection; a pause outlasts it, until a resume. One whose peer is
    /// its application's own code holds without bound, and says so. Idempotent, it never blocks,
    /// tells no listener within it, and takes no lock the transport holds while it tells one.
    /// </summary>
    void Pause();

    /// <summary>
    /// Resumes it: what it holds it hands on, in order, from a later step of its own, never within
    /// this call, asking before each hand whether it was paused again. Idempotent, it never blocks,
    /// tells no listener within it, and takes no lock the transport holds while it tells one.
    /// </summary>
    [System.Diagnostics.CodeAnalysis.SuppressMessage(
        "Naming",
        "CA1716:Identifiers should not match keywords",
        Justification = "pause and resume, as every side's transport and the readers they are built on name them: one word, one meaning (0003)")]
    void Resume();

    /// <summary>
    /// Whether it carries <paramref name="credential"/> beside an envelope it sends (spec 15.1):
    /// HTTP any field value, in the <c>Authorization</c> of each <c>POST</c>; a WebSocket the one its
    /// upgrade carried alone, compared in constant time. A call presenting
    /// <see cref="CredentialScheme.Elsewhere"/> over one that does not carry its credential fails
    /// before it goes. None carries one by default.
    /// </summary>
    bool Carries(string credential)
    {
        return false;
    }

    /// <summary>
    /// Whether it is secure, judged from what it was given, never from what a name resolves to (spec
    /// 13.4): its URL's scheme <c>wss</c> or <c>https</c>, its host on the loopback, or a transport
    /// that never leaves the machine. A call presenting a bearer credential over one that is not fails
    /// before it goes. None is by default.
    /// </summary>
    bool IsSecure
    {
        get
        {
            return false;
        }
    }

    /// <summary>Whether its connection is open: a call over one that is not fails as its transport's does, no token asked. True by default.</summary>
    bool IsOpen
    {
        get
        {
            return true;
        }
    }

    /// <summary>
    /// Closes its connection — its server has the router refuse its commands past the calls it
    /// answers and those its resolvers outlive (spec 9.2, step 3) — as
    /// <see cref="TransportClientDisconnectOptions"/> say. One that closes none stays connected, as
    /// this default.
    /// </summary>
    Task CloseConnection(TransportClientDisconnectOptions? options = null)
    {
        return Task.CompletedTask;
    }
}

/// <summary>How a client's router is built.</summary>
public sealed record RouterClientOptions
{
    /// <summary>What it reads, writes and holds by; <see cref="RouterLimits.Default"/> when none.</summary>
    public RouterLimits? Limits { get; init; }

    /// <summary>
    /// What its timers run on: its transport's clock when none; another is an
    /// <see cref="ArgumentException"/>. One that cannot arm a timer throws, and the router goes on
    /// without it: what the timer bounded ends, or keeps the one it had, and the exception reaches the
    /// caller or <c>Error</c>.
    /// </summary>
    public TimeProvider? Clock { get; init; }

    /// <summary>
    /// The credential every call presents but one that gives its own (spec 13.4): a
    /// <see cref="Credential.Jwt"/>, or an <see cref="Credential.Elsewhere(string)"/> with what its
    /// transport carries; <see cref="RouterClient.Credential"/> reads it and gives it anew. OPAQUE,
    /// which a call asks for alone, is an <see cref="ArgumentException"/>. Once withdrawn, a call that
    /// would present it fails before it goes until it is given again, or none is.
    /// </summary>
    public Credential? Credential { get; init; }

    /// <summary>Gives the access token its connection authenticates with (spec 13.14); none, and it stays anonymous.</summary>
    public Func<AccessTokenAsk, ValueTask<string?>>? AccessToken { get; init; }

    /// <summary>
    /// What it resolves a command's <see cref="CredentialScheme.Jwt"/> and
    /// <see cref="CredentialScheme.Elsewhere"/> with, as a server does a request's; it takes no other
    /// when none. JWT keys or a key set come with their audience, or they are an
    /// <see cref="ArgumentException"/> (spec 13.8).
    /// </summary>
    public Credentials? Credentials { get; init; }

    /// <summary>
    /// What it counts its calls, its commands answered and its notifications heard into, at its
    /// gates (spec/debugging.md 7.1); none counts nothing.
    /// </summary>
    public MetricsRegistry? MetricsRegistry { get; init; }

    /// <summary>
    /// What it holds untaken of what its server sent, past which it pauses its transport, and
    /// resumes it once both counts are at half (spec 15.12); <see cref="IntakeLimits.Default"/> when
    /// none. Limits below 1 are an <see cref="ArgumentException"/>.
    /// </summary>
    public IntakeLimits? Intake { get; init; }

    /// <summary>
    /// Where resolvers run, and notifications' callbacks: the thread pool for the first, one
    /// serial scheduler of their own for the second, in the order they came, when none.
    /// </summary>
    internal TaskScheduler? ResolverScheduler { get; init; }

    /// <summary>The scheduler the router runs on; one of its own when none.</summary>
    internal SerialScheduler? Scheduler { get; init; }
}

/// <summary>
/// The client side of a router, over any transport that meets <see cref="IRouterClientTransport"/>.
/// The request itself — its call id, its pairing, its timeout and its cancel — is the core's: this
/// router binds the notifications to the calls that subscribe them, learns the session the server
/// announces, which a call presents when its options ask for it, and answers the server's own
/// requests, its commands, with the resolvers registered, each in the session its credential
/// resolves to against the one learned, or by its credentials. A call presents its own credential,
/// or the client's by default, which a SESSION_REQUIRED answering a call that presented it withdraws,
/// telling <see cref="CredentialWithdrawn"/>: a call that would present it then fails before it goes,
/// SESSION_REQUIRED, until a default, or none, is given again. One its transport cannot carry, or
/// would carry off the machine in the clear, fails before it goes, DESTINATION_UNREACHABLE.
/// A notification's callbacks run in the order the notifications came, never on the router's
/// scheduler. A connection that closes, or that a reconnection replaces, takes with it what still
/// waits, the session and the notifications.
/// </summary>
public sealed class RouterClient : IRouterLike, IRouterTarget, IDisposable, IAsyncDisposable
{
    /// <summary>How a client's router names its one peer, the server.</summary>
    public const string ServerConnectionHandle = "server";

    private readonly RouterCore _core;
    // its dispose's job, posted once: a second dispose posts nothing and settles with it
    private readonly Lock _disposeGate = new();
    private Task? _whenDisposed;
    // what its transport threw as it was heard no more, which its first dispose gives, and every
    // awaited one
    private readonly LettingGo _lettingGo;
    private readonly TaskScheduler _callbacks;

    // what it counts its calls and its notifications through, attached to the registry it was
    // given; none when it was given none
    private readonly RouterSeries? _metrics;

    // tells each event but Error, a listener's throw reported through it
    private readonly ListenerGuard _listeners;

    // the notification registered for each procedure, until it is unregistered or dropped
    private readonly ConcurrentDictionary<ProcedureAddress, INotificationLike> _notifications = new();

    // the series of each procedure a notification was registered for, as the side that hears: kept
    // once declared, as its registry keeps them
    private readonly Dictionary<ProcedureAddress, HearingSeries> _hearing = [];

    // each subscription by the call id that opened it, and each notification's call id: the
    // router's scheduler alone touches them
    private readonly Dictionary<uint, Bound> _subscriptions = [];
    private readonly Dictionary<INotificationLike, uint> _callIds = new(ReferenceEqualityComparer.Instance);

    // the session the server announced last, boxed, so a read from any thread sees it whole
    private volatile object? _sessionToken;

    // what authenticates its connection; none without an access token
    private readonly Authenticating? _authenticating;

    // what resolves a command's JWT and ELSEWHERE, from its credentials
    private readonly CredentialResolver _resolver;

    // the credential presented by default, read and given anew from any thread, and withdrawn: once
    // withdrawn, until given again, a call that would present it fails before it goes
    private readonly Lock _credentialGate = new();
    private Credential? _credential;
    private bool _isCredentialWithdrawn;

    // what its transport handed it that no turn took yet, under its one connection's name, which
    // pauses and resumes its transport (decision 0046)
    private readonly RouterIntake _intake;

    /// <summary>
    /// A client's router over <paramref name="transport"/>, on its transport's clock: one given that
    /// differs is an <see cref="ArgumentException"/>. Its limits are judged next, the JWT floor
    /// among them, before its credentials and its intake (spec 12.2).
    /// </summary>
    public RouterClient(IRouterClientTransport transport, RouterClientOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(transport);

        var clock = Clocks.Of((options?.Clock, transport.Clock), ("a client's router", "its transport"));

        // * its limits first, the JWT floor among them, before its credentials and its intake: it
        // takes a JWT by its keys or its key set, and presents one by its default credential (spec 12.2)
        var limits = (options?.Limits ?? RouterLimits.Default).Validate();

        CredentialResolver.AssertLimits(limits, CredentialResolver.IsJwtSide(options?.Credentials, options?.Credential));
        Transport = transport;
        _intake = new RouterIntake(options?.Intake ?? IntakeLimits.Default);
        _callbacks = options?.ResolverScheduler ?? new SerialScheduler();
        _metrics = options?.MetricsRegistry?.Give();
        _listeners = new ListenerGuard((reason, _) =>
        {
            ListenerGuard.TellError(Error, reason);
        });
        _core = new RouterCore(
            new Port(this),
            new RouterCoreOptions
            {
                Limits = limits,
                ResolverScheduler = options?.ResolverScheduler,
                Scheduler = options?.Scheduler,
                Clock = clock,
                Metrics = _metrics,
            });

        // * what a key set's deadline does goes on the router's scheduler, as its other timers' work
        _resolver = new CredentialResolver(options?.Credentials, (_core.Timing, _core.Post));
        Credential = options?.Credential;

        if (options?.AccessToken is { } accessToken)
        {
            if (options.Credential is not null)
            {
                throw new ArgumentException("a client is given an AccessToken or a default credential, never both", nameof(options));
            }

            // the series its authentications count into, declared before any goes
            var series = _metrics is { } metrics ? new ProcedureSeries(metrics.DeclareRequester(Authentication.Procedure)) : null;

            _authenticating = new Authenticating(accessToken, new Authenticating.Host
            {
                Clock = _core.Timing,
                Post = _core.Post,
                Report = (reason) =>
                {
                    ListenerGuard.TellError(Error, reason);
                },
                Lose = (reason) =>
                {
                    // ! its calls end ahead of whoever hears why, who may cancel one
                    var cancelled = _core.CancelledOn(ServerConnectionHandle);

                    _core.RejectWaiting(reason, cancelled);
                    _core.RejectPending("the connection closed before the answer", (null, cancelled));

                    // told here: past it, the connection's end is told by its transport alone
                    ListenerGuard.TellError(Error, reason);

                    // ! nothing runs in the session it leaves from this turn on, whenever its close is told
                    _authenticating?.Closed("the connection closed before the answer");
                    _sessionToken = null;
                    DropNotifications();
                    _ = Reporting(Transport.CloseConnection(new TransportClientDisconnectOptions { IsClean = false }));
                },
                Refusal = (detail, cause) =>
                {
                    return new FailureException(
                        Failure.OfProtocol(ProtocolCode.ServiceUnknown, detail),
                        new FailureException.Raised(FailureOrigin.Local, RouterSide.Client),
                        new FailureExceptionOptions { Cause = cause });
                },
                IsServers = IsServers,
                Request = async (payload, signal) =>
                {
                    var answered = await _core.Request(payload, new CoreRequest
                    {
                        ConnectionHandle = ServerConnectionHandle,
                        Options = new ResolvedRequestOptions { Timeout = Timeout.InfiniteTimeSpan, CancellationToken = signal },
                        Procedure = Authentication.Procedure,
                        Series = series,
                    });

                    return answered.Payload;
                },
            });
        }

        _lettingGo = new LettingGo(
            () =>
            {
                Transport.Message -= OnMessage;
            },
            () =>
            {
                Transport.Close -= OnClose;
            },
            () =>
            {
                Transport.Reconnect -= OnReconnect;
            });
        transport.Message += OnMessage;
        transport.Close += OnClose;
        transport.Reconnect += OnReconnect;
    }

    /// <summary>What went wrong that no call waits on.</summary>
    public event Action<Exception>? Error;

    /// <summary>
    /// What the router did: sent a request, took a response, took a notification. A listener that
    /// throws is reported through <see cref="Error"/>, and changes nothing.
    /// </summary>
    public event Action<RouterActivity>? Activity;

    /// <summary>
    /// Each envelope, out or in, on its connection, <see cref="ServerConnectionHandle"/>, its
    /// credential's scheme alone in place of its credential; nothing is built while none listens. A
    /// listener that throws is reported through <see cref="Error"/>, and changes nothing.
    /// </summary>
    public event Action<DebugDirection, TracedEnvelope>? Debug;

    /// <summary>
    /// A credential presented by default was withdrawn (spec 13.4): a call that presented it was
    /// refused SESSION_REQUIRED, whatever relays the refusal crossed, while it was still the default.
    /// From then on, until <see cref="Credential"/> is given again, a credential or none, a call that
    /// would present it fails before it goes, SESSION_REQUIRED, nothing sent, and never falls to
    /// another session or to none in silence; a call that gives its own, <see cref="Bead.Credential.None"/>
    /// among them, goes, as the call that renews it does. It carries the credential's scheme alone,
    /// never its bytes. A listener that throws is reported through <see cref="Error"/>, and the call
    /// fails as its server refused it.
    /// </summary>
    public event Action<CredentialScheme>? CredentialWithdrawn;

    /// <inheritdoc/>
    public RouterSide Side
    {
        get
        {
            return RouterSide.Client;
        }
    }

    /// <summary>What it reads, writes and holds by.</summary>
    public RouterLimits Limits
    {
        get
        {
            return _core.Limits;
        }
    }

    /// <inheritdoc/>
    public TimeProvider Clock
    {
        get
        {
            return _core.Clock;
        }
    }

    /// <inheritdoc/>
    public int DetailBytes
    {
        get
        {
            return Limits.DetailBytes;
        }
    }

    /// <summary>
    /// The session the server announced last, which the connection is: the client presents it only
    /// on a call whose options ask for it, <see cref="Credential.Opaque()"/>, never by default, and
    /// resolves a command's credential against it. None before any, once ended, or once the
    /// connection closed or a reconnection replaced it.
    /// </summary>
    public SessionToken? SessionToken
    {
        get
        {
            return _sessionToken is SessionToken token ? token : null;
        }
    }

    /// <summary>Its transport.</summary>
    public IRouterClientTransport Transport { get; }

    /// <summary>
    /// The credential every call presents but one that gives its own: a
    /// <see cref="Bead.Credential.Jwt"/>, or an <see cref="Bead.Credential.Elsewhere(string)"/> with
    /// what its transport carries; none presents none. Given anew, it renews it, and ends a
    /// withdrawal, as none given does: going on without one is written. OPAQUE, which a call asks for
    /// alone, is an <see cref="ArgumentException"/>, and so is a JWT with no token, and one under
    /// limits that hold a chunk's envelope or an envelope under 1,024 bytes (spec 12.2).
    /// </summary>
    public Credential? Credential
    {
        get
        {
            lock (_credentialGate)
            {
                return _credential;
            }
        }

        set
        {
            if (value is { } given)
            {
                if (given.Scheme is not (CredentialScheme.Jwt or CredentialScheme.Elsewhere) || given is { Scheme: CredentialScheme.Elsewhere, Carried: null })
                {
                    throw new ArgumentException(
                        $"a client presents a JWT, or an ELSEWHERE with what its transport carries, by default, not {given.Scheme}",
                        nameof(value));
                }

                CallSession.AssertPresentable(given);
                CredentialResolver.AssertLimits(_core.Limits, given.Scheme == CredentialScheme.Jwt);
            }

            lock (_credentialGate)
            {
                _credential = value;
                _isCredentialWithdrawn = false;
            }
        }
    }

    /// <summary>
    /// Whether the default credential was withdrawn (spec 13.4), and not given again since: a call
    /// that would present it then fails before it goes, SESSION_REQUIRED.
    /// </summary>
    public bool IsCredentialWithdrawn
    {
        get
        {
            lock (_credentialGate)
            {
                return _isCredentialWithdrawn;
            }
        }
    }

    /// <summary>
    /// Whether its transport carries <paramref name="credential"/> beside an envelope, as a relay's
    /// leg B presenting <see cref="CredentialScheme.Elsewhere"/> asks.
    /// </summary>
    public bool Carries(string credential)
    {
        return Transport.Carries(credential);
    }

    /// <summary>Whether its transport is secure, as a relay's leg B asks.</summary>
    public bool IsSecure
    {
        get
        {
            return Transport.IsSecure;
        }
    }

    /// <summary>Its core, for the tests to know when it settled.</summary>
    internal RouterCore Core
    {
        get
        {
            return _core;
        }
    }

    /// <inheritdoc/>
    public void RegisterResolver(IRequestResolver resolver)
    {
        _core.RegisterResolver(resolver);
    }

    /// <summary>
    /// Answers a command, as <see cref="IRouterLike.Respond"/> says, in a turn of its own behind what
    /// came before it (spec 9.0); once disposed, it fails unsent, a
    /// <see cref="DisconnectException"/>.
    /// </summary>
    public Task Respond(RouterAnswer response, AnswerTarget target)
    {
        ArgumentNullException.ThrowIfNull(response);

        // ! the handle's mark, read once, at the call (decision 0045)
        if (_core.IsDisposed)
        {
            return Task.FromException(new DisconnectException(RouterCore.Disposed));
        }

        return _core.Loop.RunBehind(() =>
        {
            return _core.Respond(response, target with { ConnectionHandle = ServerConnectionHandle });
        });
    }

    /// <summary>Only a server notifies: an <see cref="InvalidOperationException"/>.</summary>
    public Task Notify(ReadOnlyMemory<byte> payload, NotifyRequest request)
    {
        return Task.FromException(new InvalidOperationException("only a server notifies; a client hears notifications"));
    }

    /// <summary>Only a server notifies, even what did not write: an <see cref="InvalidOperationException"/>.</summary>
    public Task Notify(Exception unwritten, NotifyRequest request)
    {
        return Task.FromException(new InvalidOperationException("only a server notifies; a client hears notifications"));
    }

    /// <summary>Only a server subscribes a connection: an <see cref="InvalidOperationException"/>.</summary>
    public Task<uint> Subscribe(AnswerTarget target)
    {
        return Task.FromException<uint>(new InvalidOperationException("only a server subscribes a connection; a client asks with a request"));
    }

    /// <inheritdoc/>
    public Failure? AnsweredOf(AnswerTarget target)
    {
        return _core.AnsweredOf(target);
    }

    /// <inheritdoc/>
    public bool HasNotification(INotificationLike notification)
    {
        ArgumentNullException.ThrowIfNull(notification);

        return _notifications.TryGetValue(notification.Procedure.Address, out var held) && ReferenceEquals(held, HeldOf(notification));
    }

    // a notification's copies are one to its router, which holds the first
    private static INotificationLike HeldOf(INotificationLike notification)
    {
        return notification is INotificationCopy copy ? copy.Held : notification;
    }

    /// <inheritdoc/>
    public void Report(Exception reason, string? connectionHandle)
    {
        ArgumentNullException.ThrowIfNull(reason);

        _core.Post(() =>
        {
            ListenerGuard.TellError(Error, reason);
        });
    }

    /// <inheritdoc/>
    public ProcedureSeries? DeclareRequester(Procedure procedure)
    {
        ArgumentNullException.ThrowIfNull(procedure);
        Identity.Check(procedure, (DeclarationWay.ClientRequester, nameof(procedure)));

        return _metrics is { } metrics ? new ProcedureSeries(metrics.DeclareRequester(procedure)) : null;
    }

    /// <summary>
    /// Holds a notification for its procedure, declared to its registry as the side that hears
    /// (spec/debugging.md 7.2): one out of its range, off its form or against its kind (spec 16.10),
    /// first, is an <see cref="ArgumentException"/>; a second for the same procedure an
    /// <see cref="InvalidOperationException"/>; and one its registry refuses an
    /// <see cref="ArgumentException"/>.
    /// </summary>
    public Task RegisterNotification(INotificationLike notification)
    {
        ArgumentNullException.ThrowIfNull(notification);

        try
        {
            Identity.Check(notification.Procedure, (DeclarationWay.ClientNotification, nameof(notification)));
        }
        catch (ArgumentException refused)
        {
            return Task.FromException(refused);
        }

        // ! what it holds, read in its turn: behind an unregistration made before it (spec 9.0)
        return _core.Loop.RunBehind(() =>
        {
            var procedure = notification.Procedure;

            if (_notifications.ContainsKey(procedure.Address))
            {
                return Task.FromException(new InvalidOperationException($"{procedure.ProcedureName} is already a registered notification"));
            }

            try
            {
                if (_metrics?.DeclareNotification(procedure) is { } hearing)
                {
                    _hearing[procedure.Address] = hearing;
                }
            }
            catch (ArgumentException refused)
            {
                return Task.FromException(refused);
            }

            return _notifications.TryAdd(procedure.Address, HeldOf(notification))
                ? Task.CompletedTask
                : Task.FromException(new InvalidOperationException($"{procedure.ProcedureName} is already a registered notification"));
        });
    }

    /// <inheritdoc/>
    public Task UnregisterNotification(INotificationLike notification, bool cancel = true)
    {
        ArgumentNullException.ThrowIfNull(notification);

        var held = HeldOf(notification);

        return _core.Loop.RunBehind(() =>
        {
            // another's of the same procedure stays: only what registered takes itself away
            if (!_notifications.TryRemove(new KeyValuePair<ProcedureAddress, INotificationLike>(held.Procedure.Address, held)))
            {
                return Task.CompletedTask;
            }

            // the server is told unless it ended it already; either way, what was on its way is
            // dropped in silence
            if (Unbind(held) is { } call)
            {
                if (cancel)
                {
                    _core.Cancel(call.Address, call.Timeout);
                }
                else
                {
                    _core.Reserve(call.Address, call.Timeout);
                }
            }

            return Task.CompletedTask;
        });
    }

    /// <summary>
    /// Sends a request to the server, on an odd call id, in a turn of its own behind what came
    /// before it (spec 9.0), and settles with its result; one made once the router was disposed
    /// fails unsent, a <see cref="DisconnectException"/>. With
    /// <see cref="RouterRequest.Subscribes"/> — the notification the router holds for the procedure —
    /// the call subscribes it: the request opens a subscription, paced when the notification has a
    /// window, and what comes under its call id triggers the notification.
    /// </summary>
    public Task<RouterResult> Request(ReadOnlyMemory<byte> payload, RouterRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);

        // ! the handle's mark, read once, at the call: one made after the dispose fails unsent
        // (spec 9.1)
        if (_core.IsDisposed)
        {
            return Task.FromException<RouterResult>(new DisconnectException(RouterCore.Disposed));
        }

        // ! held as the call is made and no more in its turn, its notification went with a close: one race
        // with it (spec/debugging.md 9.7), where one held at neither is a programmer's error
        var wasHeld = HeldFor(request) is not null;

        return _core.RunCall((signal) =>
        {
            return RequestOnLoop(payload, new CallMade { Request = request, Signal = signal, WasHeld = wasHeld });
        }, (request.Options.CancellationToken, ServerConnectionHandle));
    }

    // a call as it was made: its request, its token followed since, and whether the notification it
    // subscribes was held then
    private readonly record struct CallMade
    {
        public required RouterRequest Request { get; init; }

        public required CallSignals.CallSignal? Signal { get; init; }

        public required bool WasHeld { get; init; }
    }

    // the notification a request subscribes, where it is the one held for the procedure
    private INotificationLike? HeldFor(RouterRequest request)
    {
        return request.Subscribes is { } subscribes
            && _notifications.TryGetValue(request.Procedure.Address, out var held)
            && ReferenceEquals(held, HeldOf(subscribes))
                ? held
                : null;
    }

    private const string InClear = "its transport leaves the machine in the clear, which a bearer credential never crosses";

    // its server's own refusal, never a destination's behind a relay
    private static bool IsServers(Exception reason, ProtocolCode code)
    {
        return reason is FailureException { Origin: not FailureOrigin.Local, Relays: 0, Scope: FailureScope.Protocol } failure && failure.Code == (ushort)code;
    }

    // a request, in its turn: the credential it presents, as it is then, and the notification it
    // binds, which it reads there
    private Task<RouterResult> RequestOnLoop(ReadOnlyMemory<byte> payload, CallMade call)
    {
        var (request, signal) = (call.Request, call.Signal);

        // a call that gives no credential of its own presents the default, as it is now
        Credential? byDefault = null;
        var isWithdrawn = false;

        if (request.Options.Credential is null)
        {
            lock (_credentialGate)
            {
                (byDefault, isWithdrawn) = (_credential, _isCredentialWithdrawn);
            }
        }

        // ! presents its connection's session, so that it runs in no other, whatever ended meanwhile
        var authenticating = request.Options.Credential is null ? _authenticating : null;
        var isAuthenticated = authenticating is not null;
        var waits = authenticating is { Presents: null } && request.Refusal is null && Transport.IsOpen;
        var isInClear = waits && !Transport.IsSecure;
        var options = authenticating is { Presents: true }
            ? request.Options with { Credential = Bead.Credential.Opaque() }
            : byDefault is null ? request.Options : request.Options with { Credential = byDefault };

        // the session it presents, should it present one
        var presents = new SessionPresented { Token = _sessionToken };
        var core = new CoreRequest
        {
            ConnectionHandle = ServerConnectionHandle,
            OnCallId = request.OnCallId,
            OnSent = request.OnSent,
            Options = options,
            Procedure = request.Procedure,
            Series = request.Series,
            Signal = signal,

            // ! fails closed: a default withdrawn never falls to the connection's session, or to
            // none, in silence; the call fails before it goes, counted once it starts, withdrawing
            // nothing, until one is given again (spec/debugging.md 9.3). A value its requester's
            // rules refused comes first: it was judged before the call came
            Refusal = request.Refusal ?? (isInClear ? Failure.OfProtocol(ProtocolCode.DestinationUnreachable, InClear) : isWithdrawn ? Failure.OfProtocol(ProtocolCode.SessionRequired, "the default credential was withdrawn") : null),

            // a call that gives no credential waits for its connection to authenticate (spec 13.14)
            Ready = waits && !isInClear && authenticating is not null
                ? authenticating.Ready
                : null,
            Presented = waits && !isInClear && authenticating is not null
                ? () =>
                {
                    presents.Token = _sessionToken;

                    return authenticating.Presents is false ? null : Bead.Credential.Opaque();
                }
            : null,
        };

        if (request.Subscribes is not { } subscribes)
        {
            var going = _core.Request(payload, core);

            return Withdrawing(isAuthenticated ? Ending(going, presents) : going, byDefault);
        }

        // only the notification held for the procedure is bound, or its notifications would reach
        // none that is listening
        var held = HeldFor(request);

        if (held is null && !call.WasHeld)
        {
            signal?.Dispose();

            return Withdrawing(
                Task.FromException<RouterResult>(new InvalidOperationException(
                    $"{subscribes.Procedure.ProcedureName} is not the notification this router holds for {request.Procedure.ProcedureName}")),
                byDefault);
        }

        if (held is null)
        {
            core = core with { Lost = $"{subscribes.Procedure.ProcedureName} was let go of before its request went" };
        }

        var subscribing = Subscribing(payload, (core, held ?? HeldOf(subscribes)));

        return Withdrawing(isAuthenticated ? Ending(subscribing, presents) : subscribing, byDefault);
    }

    private sealed class SessionPresented
    {
        public object? Token { get; set; }
    }

    // its server refused the session a call presented: the next authenticates first. ! Only that one:
    // a refusal that comes once another was announced ends nothing
    private async Task<RouterResult> Ending(Task<RouterResult> call, SessionPresented presents)
    {
        try
        {
            return await call;
        }
        catch (FailureException refused) when (IsServers(refused, ProtocolCode.SessionRequired) && Equals(presents.Token, _sessionToken))
        {
            _authenticating?.Ended();

            throw;
        }
    }

    // a call that presented the default, answered SESSION_REQUIRED whatever relays it crossed,
    // withdraws it while it is still the default: a call that would present it fails before it goes
    // from then on, until one is given again, and the application is told its scheme, once
    private async Task<RouterResult> Withdrawing(Task<RouterResult> call, Credential? presented)
    {
        if (presented is not { } byDefault)
        {
            return await call;
        }

        try
        {
            return await call;
        }
        // ! a failure that overtook its result in a listen's batch ends a subscription the server had
        // answered: it withdraws nothing (spec 13.4, 15.9)
        catch (FailureException refused) when (refused is { Origin: not FailureOrigin.Local, Scope: FailureScope.Protocol, Code: (ushort)ProtocolCode.SessionRequired, MayOvertake: false })
        {
            bool isWithdrawn;

            lock (_credentialGate)
            {
                isWithdrawn = _credential == byDefault;

                if (isWithdrawn)
                {
                    (_credential, _isCredentialWithdrawn) = (null, true);
                }
            }

            if (isWithdrawn)
            {
                _listeners.TellAbout(CredentialWithdrawn, (byDefault.Scheme, null));
            }

            throw;
        }
    }

    /// <summary>
    /// Follows its transport no more, forgets the session, drops its notifications, rejects what
    /// still waits and cancels the signal of each command it still answers: in two steps (decision
    /// 0045), its mark and its transport heard no more at once, so what is made after fails unsent;
    /// the rest in a job of its own, behind what came before it, the turn it was made in included.
    /// What its transport throws as it is let go of is thrown once the rest is let go of too, by the
    /// first dispose alone: a later one returns.
    /// </summary>
    public void Dispose()
    {
        // * the first alone throws (decision 0003): a later one has nothing left to do
        if (LetGo() && _lettingGo.Failure is { } reason)
        {
            ExceptionDispatchInfo.Throw(reason);
        }
    }

    // whether this dispose is its first, which let go of what it holds
    private bool LetGo()
    {
        var disposed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        // * claimed first, its work done outside the lock: a second dispose, one a listener makes
        // meanwhile among them, posts nothing and settles with the first
        lock (_disposeGate)
        {
            if (_whenDisposed is not null)
            {
                return false;
            }

            _whenDisposed = disposed.Task;
        }

        _core.MarkDisposed();

        // * a transport outlives its router: resumed before it hears no more, and never paused
        // after (decision 0046)
        _intake.End((_) =>
        {
            Paced(false);
        });

        _lettingGo.Unfollow();

        _core.Post(() =>
        {
            try
            {
                _core.DisposeOnLoop(() =>
                {
                    _core.RejectWaiting(new DisconnectException(RouterCore.Disposed));
                    _authenticating?.Closed(RouterCore.Disposed);
                    _sessionToken = null;
                    DropNotifications();
                });

                if (_lettingGo.Failure is { } unfollowed)
                {
                    // ! a synchronous dispose threw it to its caller: no one may await this task
                    LateFailures.Observe(disposed.Task);
                    disposed.SetException(unfollowed);
                }
                else
                {
                    disposed.SetResult();
                }
            }
            catch (Exception reason)
            {
                disposed.SetException(_lettingGo.Failure ?? reason);

                throw;
            }
        });

        return true;
    }

    /// <summary>
    /// Disposes it as <see cref="Dispose"/> does, then settles once what it lets go was let go,
    /// behind what was made before it, the turn it was made in included: a call made before it has
    /// gone to its transport (spec 9.1). It fails with what its transport throws as it is let go of,
    /// once the rest is let go of too, each time. A second settles with the first.
    /// </summary>
    public async ValueTask DisposeAsync()
    {
        LetGo();
        await WhenDisposed;
    }

    /// <summary>
    /// Settles once what <see cref="Dispose"/> ran on the core's scheduler: the session forgotten,
    /// the notifications dropped and what waited rejected, not merely posted.
    /// </summary>
    internal Task WhenDisposed
    {
        get
        {
            lock (_disposeGate)
            {
                return _whenDisposed ?? Task.CompletedTask;
            }
        }
    }

    // the call that subscribes, bound as its call id is drawn: before the request goes out, so a
    // notification right behind its result is heard, and before whoever hears the id is told it;
    // one that did not take is unbound, whatever ended it; once answered, the window of a paced one
    // opens
    private async Task<RouterResult> Subscribing(ReadOnlyMemory<byte> payload, (CoreRequest Request, INotificationLike Subscribes) call)
    {
        var (request, notification) = call;
        uint? bound = null;
        RouterResult result;

        try
        {
            result = await _core.Request(
                payload,
                request with
                {
                    OpensSubscription = true,
                    Paced = notification.Window is not null,
                    OnCallId = (callId) =>
                    {
                        // the call it was bound to before is cancelled, so the server holds it no longer
                        if (Unbind(notification) is { } previous)
                        {
                            _core.Cancel(previous.Address, previous.Timeout);
                        }

                        _subscriptions[callId] = new Bound(
                            callId,
                            notification,
                            notification.Window is { } window ? new Pacing(window) : null,
                            request.Options.Timeout)
                        {
                            // ! its callbacks run apart from this turn: what waits for them is this subscription's,
                            // whichever the notification has by then
                            Trigger = notification is INotificationCopy copy ? copy.Binding : notification.Trigger,
                            Hearing = _hearing.GetValueOrDefault(notification.Procedure.Address),
                        };
                        _callIds[notification] = callId;
                        bound = callId;
                        request.OnCallId?.Invoke(callId);
                    },
                });
        }
        catch
        {
            if (bound is { } callId && _callIds.TryGetValue(notification, out var held) && held == callId)
            {
                Unbind(notification);
            }

            throw;
        }

        // answered, it is a subscription, which its end drops; the server paces nothing before its
        // answer: the window opens once it came, unless the server ended the subscription since
        if (_subscriptions.GetValueOrDefault(result.Header.CallId) is { } answered)
        {
            answered.IsAnswered = true;
            Renew(answered);
        }

        return result;
    }

    // unbinds the call a notification is bound to, and gives it, and how long it was given
    private (CallAddress Address, TimeSpan Timeout)? Unbind(INotificationLike notification)
    {
        if (!_callIds.Remove(notification, out var callId) || !_subscriptions.Remove(callId, out var subscription))
        {
            return null;
        }

        return (new CallAddress(callId, ServerConnectionHandle), subscription.Timeout);
    }

    // a paced subscription credits as far as its window reaches past what settled, once that is half
    // a window past its credit; one unbound meanwhile credits nothing
    private void Renew(Bound? subscription)
    {
        if (subscription?.Pacing is not { } pacing
            || !_subscriptions.TryGetValue(subscription.CallId, out var current)
            || !ReferenceEquals(current, subscription))
        {
            return;
        }

        var creditEnd = pacing.Settled + pacing.Window;

        if (creditEnd - pacing.CreditEnd < pacing.Window / 2.0)
        {
            return;
        }

        pacing.CreditEnd = creditEnd;
        _ = Reporting(_core.Send(
            new Envelope { Header = new CreditHeader { CallId = subscription.CallId, CreditEnd = creditEnd, Paced = true } },
            ServerConnectionHandle));
    }

    private async Task Reporting(Task sending)
    {
        try
        {
            await sending;
        }
        catch (Exception reason)
        {
            ListenerGuard.TellError(Error, reason);
        }
    }

    // a notification's callbacks, run where callbacks run, in the order notifications came; their
    // faults reported, and a paced subscription counting it done, back on the router's scheduler
    private void Trigger(Bound subscription, ReadOnlyMemory<byte> payload)
    {
        Task.Factory
            .StartNew(
                () =>
                {
                    // ! what came before its subscription ended is triggered: the gateway writes the end of a stream
                    // behind it. No callback hears it once the router is disposed
                    return _core.IsDisposed && subscription.Notification is INotificationCopy
                        ? Task.FromResult<IReadOnlyList<Exception>>([])
                        : subscription.Trigger(payload);
                },
                CancellationToken.None,
                TaskCreationOptions.DenyChildAttach,
                _callbacks)
            .Unwrap()
            .ContinueWith(
                (settled) =>
                {
                    var faults = settled.IsCompletedSuccessfully
                        ? settled.Result
                        : [settled.Exception?.InnerException ?? new TaskCanceledException(settled)];

                    foreach (var fault in faults)
                    {
                        ListenerGuard.TellError(Error, fault);
                    }

                    if (subscription.Pacing is { } pacing)
                    {
                        pacing.Settled += 1;
                        Renew(subscription);
                    }
                },
                CancellationToken.None,
                TaskContinuationOptions.DenyChildAttach,
                _core.Loop);
    }

    // the server forgets a connection's subscriptions with it: so does the client, and tells each;
    // each answered is dropped, with no code (spec/debugging.md 10.3)
    private void DropNotifications()
    {
        var dropped = _notifications.Values.ToList();

        foreach (var subscription in _subscriptions.Values)
        {
            if (subscription.IsAnswered)
            {
                subscription.Hearing?.Dropped.Drop(null);
            }
        }

        // emptied first, so what a drop registers again is the next connection's
        _notifications.Clear();
        _subscriptions.Clear();
        _callIds.Clear();

        foreach (var notification in dropped)
        {
            try
            {
                notification.Drop(null);
            }
            catch (Exception reason)
            {
                ListenerGuard.TellError(Error, reason);
            }
        }
    }

    // * counted as it is handed, one within a telling among them, and released once the job that
    // takes it returned or threw, whichever connection carried it: each is taken in its turn, in
    // order, so a close or a reconnection needs no count of its own (decision 0046)
    private void OnMessage(TransportMessage message)
    {
        var counted = (ServerConnectionHandle, (long)message.Bytes.Length);

        // ! counted before its job is posted, so no turn releases what is not counted yet; the
        // transport paused under the count's lock, and its pair takes no lock it holds as it tells
        var isCounted = _intake.Handed(counted, (_) =>
        {
            Paced(true);
        });

        void Taken()
        {
            if (isCounted)
            {
                _intake.Taken(counted, (_) =>
                {
                    Paced(false);
                });
            }
        }

        if (message.IsText)
        {
            _core.Post(() =>
            {
                if (!_core.IsStateDisposed)
                {
                    ListenerGuard.TellError(Error, FailureException.OfProtocol(ProtocolCode.EnvelopeMalformed, RouterSide.Client, "an envelope is binary, not a string"));
                }

                Taken();
            });

            return;
        }

        _core.Receive(message, (ServerConnectionHandle, new Heard { Taken = Taken }));
    }

    // its transport paused or resumed whole, what it throws reported, never thrown: what the count
    // decided holds whatever it does
    private void Paced(bool isPaused)
    {
        try
        {
            if (isPaused)
            {
                Transport.Pause();
            }
            else
            {
                Transport.Resume();
            }
        }
        catch (Exception reason)
        {
            _core.Post(() =>
            {
                ListenerGuard.TellError(Error, reason);
            });
        }
    }

    // in its turn, behind what the connection delivered before it closed
    private void OnClose(bool wasClean, bool wasQuick)
    {
        Forget("the connection closed before the answer");
    }

    // a connection replaced tells no close, but nothing sent on it will be answered either
    private void OnReconnect()
    {
        Forget("the connection was replaced before the answer");
    }

    // what a connection gone takes with it, in its turn: the session, what waits, the notifications
    private void Forget(string reason)
    {
        // ! as it is told: a token cancelled from now on ends none of its calls
        var cancelled = _core.CancelledOn(ServerConnectionHandle);

        _core.Post(() =>
        {
            _core.RejectWaiting(new DisconnectException(reason), cancelled);
            _authenticating?.Closed(reason);
            _sessionToken = null;
        });
        _core.RejectPending(reason, (null, cancelled));
        _core.Post(DropNotifications);
    }

    // a notification bound to the call that subscribed it, how long that call was given, and its
    // pacing when it asked for one; the series it is heard in, and whether its call was answered
    private sealed record Bound(uint CallId, INotificationLike Notification, Pacing? Pacing, TimeSpan Timeout)
    {
        public required Func<ReadOnlyMemory<byte>, Task<IReadOnlyList<Exception>>> Trigger { get; init; }

        public HearingSeries? Hearing { get; init; }

        public bool IsAnswered { get; set; }
    }

    // a paced subscription, as its client counts it: the notifications credited, those whose
    // callbacks settled, and how many may be under way
    private sealed class Pacing(int window)
    {
        public long CreditEnd { get; set; } = 1;

        public long Settled { get; set; }

        public int Window { get; } = window;
    }

    // what sets the client's side apart, for its core
    private sealed class Port(RouterClient client) : IRouterCorePort
    {
        public RouterSide Side
        {
            get
            {
                return RouterSide.Client;
            }
        }

        public bool TakesNotifications
        {
            get
            {
                return true;
            }
        }

        public void Activity(RouterActivity activity, string connectionHandle)
        {
            client._listeners.TellAbout(client.Activity, (activity, null));
        }

        public bool IsCallIdInUse(uint callId, string connectionHandle)
        {
            return client._subscriptions.ContainsKey(callId);
        }

        // a notification under no subscription is reported; its callbacks hear one that is
        public void OnNotification(NotificationHeader header, (string ConnectionHandle, ReadOnlyMemory<byte> Payload) notification)
        {
            if (!client._subscriptions.TryGetValue(header.CallId, out var subscription))
            {
                ListenerGuard.TellError(client.Error, new FailureException(
                    Failure.OfProtocol(ProtocolCode.SubscriptionUnknown, string.Create(CultureInfo.InvariantCulture, $"no subscription under call {header.CallId}")),
                    new FailureException.Raised(FailureOrigin.Local, RouterSide.Client))
                {
                    Header = header,
                });

                return;
            }

            // * heard as it is paired with a subscription it holds, whether it decodes or not
            subscription.Hearing?.Heard();
            client.Trigger(subscription, notification.Payload);
            client._listeners.TellAbout(client.Activity, (RouterActivity.Notification, null));
        }

        // a failure after its result ends a subscription the server ended: the notification is
        // dropped here too, and told, so the next registration asks anew
        public bool OnUnpairedFailure(Envelope envelope, string connectionHandle)
        {
            if (!client._subscriptions.TryGetValue(envelope.Header.CallId, out var subscription))
            {
                return false;
            }

            var notification = subscription.Notification;
            var call = client.Unbind(notification);

            // * dropped at the side that hears, by the failure's code (spec/debugging.md 10.3)
            subscription.Hearing?.Dropped.Drop(envelope.Failure);

            client._notifications.TryRemove(new KeyValuePair<ProcedureAddress, INotificationLike>(notification.Procedure.Address, notification));

            // the server ended it: nothing is left there to cancel, and what was on its way is
            // dropped in silence
            if (call is { } ended)
            {
                client._core.Reserve(ended.Address, ended.Timeout);
            }

            try
            {
                notification.Drop(envelope.Failure);
            }
            catch (Exception reason)
            {
                ListenerGuard.TellError(client.Error, reason);
            }

            return true;
        }

        // the session is the server's to give: an answer announces it when it changes — OPAQUE,
        // its token, NONE, its end — and carries none otherwise. Only a result or a failure comes here
        public void OnAnswerReceived(IEnvelopeHeader header, string connectionHandle)
        {
            var announced = header is ResultHeader result ? result.Credential : ((FailureHeader)header).Credential;

            if (announced is { } credential)
            {
                client._sessionToken = credential.SessionToken is { } token ? token : null;

                if (client._sessionToken is null)
                {
                    client._authenticating?.Ended();
                }
            }
        }

        public void Report(Exception reason, string? connectionHandle)
        {
            ListenerGuard.TellError(client.Error, reason);
        }

        // the session it learned stands for its connection's: a call presenting OPAQUE presents it,
        // and a command presenting none or OPAQUE resolves against it
        public SessionToken? KnownSessionTokenOf(string connectionHandle)
        {
            return client.SessionToken;
        }

        public IReadOnlyList<CredentialScheme> CredentialSchemes
        {
            get
            {
                return client._resolver.Schemes;
            }
        }

        public bool Carries(string credential, string connectionHandle)
        {
            return client.Transport.Carries(credential);
        }

        public bool IsSecure(string connectionHandle)
        {
            return client.Transport.IsSecure;
        }

        // a command's JWT and ELSEWHERE by its credentials; none and OPAQUE against the session it
        // learned, in the turn they came
        public ValueTask<CallSession?> SessionOf(SessionRequest request, CancellationToken signal)
        {
            ArgumentNullException.ThrowIfNull(request);

            if (request.Header.Credential?.Scheme is CredentialScheme.Jwt or CredentialScheme.Elsewhere)
            {
                return client._resolver.Resolve(request, signal);
            }

            return ValueTask.FromResult(CallSession.ConnectionSessionOf(request.Header.Credential, (client.SessionToken, null)));
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            return client.Transport.Send(message);
        }

        // a server that has its client refuse its commands past what their resolvers outlive is
        // left: the client closes its own connection (spec 9.2, step 3)
        public Task Close(string connectionHandle)
        {
            return client.Transport.CloseConnection();
        }

        public bool IsTracing
        {
            get
            {
                return client.Debug is not null;
            }
        }

        public void Trace(DebugDirection direction, TracedEnvelope envelope)
        {
            client._listeners.TellAbout(client.Debug, new() { First = direction, Last = envelope });
        }
    }
}
