using System.Diagnostics;
using System.Globalization;
using System.Runtime.ExceptionServices;
using System.Text;

namespace Bead;

/// <summary>
/// What a transport carries, both ways: an envelope's bytes, whether they came as text, which is no
/// envelope, and the credential carried beside them (spec 15.1).
/// </summary>
/// <param name="Bytes">The bytes, the transport's no more: they must not change afterwards.</param>
/// <param name="IsText">Whether they came as text; one given to a send as text is refused, no envelope (spec 15.1).</param>
public readonly record struct TransportMessage(ReadOnlyMemory<byte> Bytes, bool IsText)
{
    /// <summary>
    /// The credential carried beside the envelope: over HTTP, the <c>Authorization</c> field of the
    /// <c>POST /bead</c> that carries a request; over a WebSocket, that of its connection's upgrade
    /// when the upgrade carries no <c>Origin</c> (spec 15.2); each as it came, its surrounding
    /// whitespace removed; none when nothing was carried, an empty field among them. Nothing is
    /// carried toward a client: neither an answer nor what a listen brings back carries one.
    /// </summary>
    public string? Credential { get; init; }

    /// <summary>
    /// Whether the envelope holds a credential in its payload, as an authentication's request does
    /// (spec 15.22): given to a send, none on one received.
    /// </summary>
    public bool IsCredential { get; init; }

    /// <summary>
    /// The client's address of what brought it, toward a server (spec 15.1): over HTTP its
    /// exchange's, read as section 15.12 reads it; over a WebSocket or a broker its connection's; in
    /// memory the one its client gave as it connected; none toward a client. A transport that gives
    /// none leaves an access refused, an admission and a resolver with none.
    /// </summary>
    public ClientAddress? ClientAddress { get; init; }

    /// <summary>
    /// The port of what brought it, its socket's own: behind a proxy, the proxy's connection's (spec
    /// 15.12); none where the transport names none.
    /// </summary>
    public int? Port { get; init; }

    /// <summary>
    /// Whether it came by a way that keeps no order with the answers to the requests its side sent,
    /// which it may overtake: over HTTP, a listen's batch (spec 15.9). None for any other.
    /// </summary>
    public bool MayOvertake { get; init; }

    // every member as the compiler writes it, but the credential, of which whether one was carried
    private bool PrintMembers(StringBuilder builder)
    {
        // ! a credential's own string reaches no log, no exception's message and no debugger (spec
        // 15.1): whether there is one, alone
        builder.Append(CultureInfo.CurrentCulture, $"Bytes = {Bytes}, IsText = {IsText}, ClientAddress = {ClientAddress}, Port = {Port}, MayOvertake = {MayOvertake}, IsCredential = {IsCredential}, Credential = ");
        builder.Append(Credential is null ? "none" : "carried");

        return true;
    }
}

/// <summary>
/// What a server's router needs of its transport: the connections that open and close, what they
/// deliver, a way to send to each, and the clock it runs on.
/// </summary>
public interface IRouterServerTransport
{
    /// <summary>What its timers run on: the clock of the stack built on it.</summary>
    TimeProvider Clock { get; }

    /// <summary>A connection opened, named by its handle.</summary>
    event Action<string>? Connection;

    /// <summary>A connection delivered a message: an envelope, and the credential carried beside it.</summary>
    event Action<TransportMessage, string>? Message;

    /// <summary>A connection closed: whether cleanly, and its handle.</summary>
    event Action<bool, string>? Close;

    /// <summary>
    /// Hands <paramref name="message"/> to a connection: at once, in order, without blocking; the
    /// task settles once it was sent, or could not be. No server carries a credential: an answer and
    /// what a listen brings back carry none, nor does a socket.
    /// </summary>
    Task Send(TransportMessage message, string connectionHandle);

    /// <summary>
    /// Pauses a connection, its router behind on it (spec 15.12, decision 0046): it hands nothing
    /// more of it, and holds what it already received, whole or still arriving, in order, until
    /// <see cref="Resume"/>; while it holds anything, what comes next waits behind it, paused or
    /// not, so nothing overtakes what is held. One whose peer is its application's own code holds
    /// without bound, and says so. Idempotent, it never blocks, tells no listener within it, and
    /// takes no lock the transport holds while it tells one; an unknown handle is let be.
    /// </summary>
    void Pause(string connectionHandle);

    /// <summary>
    /// Resumes a connection: what it holds it hands on, in order, from a later step of its own, never
    /// within this call, asking before each hand whether it was paused again. Idempotent, it never
    /// blocks, tells no listener within it, and takes no lock the transport holds while it tells one;
    /// an unknown handle is let be.
    /// </summary>
    [System.Diagnostics.CodeAnalysis.SuppressMessage(
        "Naming",
        "CA1716:Identifiers should not match keywords",
        Justification = "pause and resume, as every side's transport and the readers they are built on name them: one word, one meaning (0003)")]
    void Resume(string connectionHandle);

    /// <summary>Whether a connection carries both ways; every one does by default.</summary>
    bool IsTwoWay(string connectionHandle)
    {
        return true;
    }

    /// <summary>
    /// Whether a connection carries a credential beside an envelope the server sends on it (spec
    /// 15.1): a command presenting <see cref="CredentialScheme.Elsewhere"/>, a relay's leg B among
    /// them, needs one. None does by default, as no server's transport carries one toward its client.
    /// </summary>
    bool CarriesCredential(string connectionHandle)
    {
        return false;
    }

    /// <summary>
    /// Whether a connection is secure — its listener under TLS, or bound to the loopback, or within
    /// the machine, or as its application says what stands in front of it (spec 13.4): a command
    /// presenting a bearer credential needs one. None is by default.
    /// </summary>
    bool IsSecure(string connectionHandle)
    {
        return false;
    }

    /// <summary>
    /// Whether it names the procedures its connections take (spec 9.11), which its router asks once,
    /// as it is built: one that does is asked <see cref="TakesProcedure"/> of each request that
    /// names no destination, and one that does not never is. None does by default.
    /// </summary>
    bool NamesProcedures()
    {
        return false;
    }

    /// <summary>
    /// Whether a connection takes a procedure (spec 9.11): a request to one it does not take, which
    /// names no destination, is answered as one to no resolver, <c>SERVICE_UNKNOWN</c> or
    /// <c>PROCEDURE_UNKNOWN</c> (spec 9.2, step 5). Asked only of a transport that
    /// <see cref="NamesProcedures"/>; every one is taken by default.
    /// </summary>
    bool TakesProcedure(string connectionHandle, ProcedureAddress address)
    {
        return true;
    }

    /// <summary>
    /// Closes a connection — one whose client has the router refuse its requests past the calls it
    /// answers and those its resolvers outlive (spec 9.2, step 3): false when it held none by that
    /// handle. One that closes none leaves that connection open, as this default.
    /// </summary>
    Task<bool> CloseConnection(string connectionHandle)
    {
        return Task.FromResult(false);
    }
}

/// <summary>How a server's router is built.</summary>
public sealed record RouterServerOptions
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

    /// <summary>What each paced subscription queues at most; <see cref="PacingLimits.Default"/> when none.</summary>
    public PacingLimits? Pacing { get; init; }

    /// <summary>
    /// What it holds untaken of each connection, past which it pauses that connection's transport,
    /// and resumes it once both counts are at half (spec 15.12); <see cref="IntakeLimits.Default"/>
    /// when none. Limits below 1 are an <see cref="ArgumentException"/>.
    /// </summary>
    public IntakeLimits? Intake { get; init; }

    /// <summary>Whether its server hands it each message and each close, in place of its transport.</summary>
    internal bool IsHanded { get; init; }

    /// <summary>As <see cref="IRouterCorePort.EventsToldOf"/>, of the sessions its server holds.</summary>
    internal Func<string, int, Task?>? EventsToldOf { get; init; }

    /// <summary>How it relays a request that names a destination registered in it.</summary>
    public RelayOptions? Relay { get; init; }

    /// <summary>
    /// The session of a connection, which its next answer announces when it changed; none for none.
    /// Asked for each answer only, from the router's scheduler, and never waiting. No session is
    /// announced when none.
    /// </summary>
    public Func<string, SessionToken?>? SessionTokenOf { get; init; }

    /// <summary>
    /// The session of a connection, as a notification's filter reads it: what a call presenting none
    /// would run in at that moment; none for none. Asked for each subscription held in its
    /// connection's session, from the router's scheduler, and never waiting.
    /// </summary>
    internal Func<string, CallSession?>? ConnectionSessionOf { get; init; }

    /// <summary>
    /// The call's session a request's credential resolves to, asked once per request, with the
    /// call's signal, between holding its call id and its admission (spec 9.2, step 6): none, for a
    /// request presenting none, runs it in none; for one presenting a credential, says that
    /// credential does not hold, and it is refused SESSION_REQUIRED. One that throws or faults fails
    /// the call, PROCEDURE_FAILED, and is reported. It may wait, never for a request presenting none
    /// or <see cref="CredentialScheme.Opaque"/>, which resolves in the turn it came; a cancel or its
    /// connection closing cancels the signal, and a resolution that settles after is dropped. When
    /// none, the router knows no session: a request presenting none runs in none, and one presenting
    /// a credential does not hold.
    /// </summary>
    public Func<SessionRequest, CancellationToken, ValueTask<CallSession?>>? SessionOf { get; init; }

    /// <summary>
    /// What it resolves a request's <see cref="CredentialScheme.Jwt"/> and
    /// <see cref="CredentialScheme.Elsewhere"/> with, on its clock; it takes no other when none. A
    /// request presenting a scheme it takes none of is refused CREDENTIAL_UNSUPPORTED. Given JWT keys
    /// or a key set, its limits hold a chunk's envelope and an envelope of 1,024 bytes at least, or
    /// they do not hold together, an <see cref="ArgumentException"/> (spec 12.2); and they come with
    /// their audience, whatever its relay does, or they are an <see cref="ArgumentException"/>
    /// (spec 13.8).
    /// </summary>
    public Credentials? Credentials { get; init; }

    /// <summary>
    /// What it counts its calls answered, its commands and its notifications sent into, at its gates
    /// (spec/debugging.md 7.1); none counts nothing.
    /// </summary>
    public MetricsRegistry? MetricsRegistry { get; init; }

    /// <summary>
    /// The credential schemes it takes besides <see cref="CredentialScheme.Opaque"/> and those its
    /// credentials give, which <see cref="SessionOf"/> resolves: a test's own.
    /// </summary>
    internal IReadOnlyCollection<CredentialScheme>? CredentialSchemes { get; init; }

    /// <summary>Where resolvers run: the thread pool when none.</summary>
    internal TaskScheduler? ResolverScheduler { get; init; }

    /// <summary>The scheduler the router runs on; one of its own when none.</summary>
    internal SerialScheduler? Scheduler { get; init; }
}

/// <summary>
/// The server side of a router, over any transport that meets
/// <see cref="IRouterServerTransport"/>; built before the transport starts, so it sees every
/// connection. A connection's requests go to the resolvers registered, by service and procedure; a
/// request of the router's own — a command — goes to the connection its options name, on an even
/// call id. A notification goes to each connection subscribed, under the call id of the request that
/// subscribed it: a connection subscribes by getting a successful answer from a notification's
/// resolver to a request that opens a subscription, and its first subscription to a procedure is the
/// one it keeps. A paced subscription gets a notification while its client credited one, and queues
/// the others, within <see cref="RouterServerOptions.Pacing"/>; past it, it ends with
/// CAPACITY_EXCEEDED. Each request runs in its call's session, which its credential resolves to by
/// <see cref="RouterServerOptions.SessionOf"/> — a <see cref="CredentialScheme.Jwt"/> and an
/// <see cref="CredentialScheme.Elsewhere"/> by its <see cref="RouterServerOptions.Credentials"/> —
/// and each answer announces its connection's session, as
/// <see cref="RouterServerOptions.SessionTokenOf"/> gives it. A connection holds one subscription
/// per procedure and per session (spec 11.3): its connection's, for calls presenting none or OPAQUE,
/// and each credential's, kept while it bounds one and ended at its end on a timer of the router's
/// clock, or by <see cref="EndSession"/> or <see cref="EndSessionsOf"/>. A request that names a
/// destination goes on through the relay to the destination registered, as
/// <see cref="RouterServerOptions.Relay"/> admits it; while none is registered, it is refused: this
/// router relays nothing.
/// </summary>
public sealed class RouterServer : IRouterLike, IDisposable
{
    // the failure of a subscription its connection's session ends
    internal const string ConnectionSessionEnded = "its connection's session ended";

    // the failure of a subscription its credential's session ends
    private const string CredentialSessionEnded = "its credential's session ended";

    private readonly RouterCore _core;

    // what it counts its calls and its notifications through, attached to the registry it was
    // given; none when it was given none
    private readonly RouterSeries? _metrics;

    // tells each event but Error, a listener's throw reported through it with its connection
    private readonly ListenerGuard _listeners;

    private readonly HashSet<string> _connections = [];

    // the connections open, as its relay asks of them from any thread: one is as its transport tells
    // it, and one closed is taken out on its scheduler, before its relay hears of its close
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, bool> _open = new(StringComparer.Ordinal);
    private readonly NotificationManager _notifications;
    private readonly SubscriptionPlaces _places;
    private readonly Func<string, SessionToken?>? _sessionTokenOf;
    private readonly Func<string, CallSession?>? _connectionSessionOf;
    private readonly Func<string, int, Task?>? _eventsToldOf;
    private readonly Func<SessionRequest, CancellationToken, ValueTask<CallSession?>>? _sessionOf;

    // what resolves a JWT and an ELSEWHERE, from its credentials
    private readonly CredentialResolver _resolver;

    // the credential schemes it takes, OPAQUE among them, in the order of their numbers
    private readonly IReadOnlyList<CredentialScheme> _credentialSchemes;

    // the credentials' sessions kept, by connection and identifier, each while it bounds a
    // subscription: its end, the one timer toward it, and what gives it its data
    private readonly Dictionary<SubscriptionPlace, Kept> _kept = [];

    // the requests that name a destination go on through it; none does until one is registered
    private readonly Relay _relay;

    // the request of each paced subscription its resolver subscribed in flight, so one whose queue
    // goes past its bounds before the answer is answered with that failure
    private readonly System.Runtime.CompilerServices.ConditionalWeakTable<NotificationPacing, RequestHeader> _requests = [];

    // what each connection's transport handed it that no turn took yet, which pauses and resumes
    // that connection (decision 0046)
    private readonly RouterIntake _intake;

    // what its disposes threw first, kept for its server, and its listeners still to take off
    private readonly LettingGo _lettingGo;

    // ! told apart from its core's mark, which its server sets ahead of its dispose
    private int _isDisposeMade;
    private readonly TaskCompletionSource _firstEnded = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private volatile Task _forgotten = Task.CompletedTask;

    // whether its transport names the procedures its connections take, asked once as it is built:
    // its core asks the transport of each request only then (spec 9.11)
    private readonly bool _namesProcedures;

    // the session each connection authenticated (spec 13.13)
    private readonly Authentications _authentications;

    /// <summary>
    /// A server's router over <paramref name="transport"/>, on its transport's clock: one given that
    /// differs is an <see cref="ArgumentException"/>. Its limits are judged next, the JWT floor
    /// among them, before its credentials, its pacing and its intake (spec 12.2).
    /// </summary>
    public RouterServer(IRouterServerTransport transport, RouterServerOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(transport);

        var clock = Clocks.Of((options?.Clock, transport.Clock), ("a server's router", "its transport"));

        // * its limits first, the JWT floor among them, before its credentials, its pacing and its
        // intake (spec 12.2)
        var limits = (options?.Limits ?? RouterLimits.Default).Validate();

        CredentialResolver.AssertLimits(limits, CredentialResolver.IsJwtSide(options?.Credentials, null));
        Transport = transport;
        _namesProcedures = transport.NamesProcedures();
        _intake = new RouterIntake(options?.Intake ?? IntakeLimits.Default);
        _notifications = new NotificationManager(options?.Pacing ?? PacingLimits.Default);
        _places = new SubscriptionPlaces(
            _notifications,
            (connectionHandle) =>
            {
                return _connections.Contains(connectionHandle);
            });
        _sessionTokenOf = options?.SessionTokenOf;
        _connectionSessionOf = options?.ConnectionSessionOf;
        _eventsToldOf = options?.EventsToldOf;
        _sessionOf = options?.SessionOf;
        _metrics = options?.MetricsRegistry?.Give();
        _listeners = new ListenerGuard((reason, connectionHandle) =>
        {
            ListenerGuard.TellError(Error, (reason, connectionHandle));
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
        _credentialSchemes = [.. (options?.CredentialSchemes ?? []).Concat(_resolver.Schemes).Distinct().Order()];
        _relay = new Relay(
            new RelayRouter
            {
                CarriesCredential = transport.CarriesCredential,
                IsSecure = transport.IsSecure,
                IsOpen = _open.ContainsKey,
                IsTwoWay = transport.IsTwoWay,
                Limits = _core.Limits,
                Report = Report,

                // * the router's own calls, never deferred: its leg B and its answers on leg A
                Request = (payload, request) =>
                {
                    return RequestOnLoop(payload, (request, null));
                },
                Respond = _core.Respond,
            },
            options?.Relay);
        _authentications = new Authentications(clock);

        if (_resolver.TakesAccessTokens)
        {
            _core.RegisterProtocolResolver(new Authenticator(this));
        }

        _notifications.OnRegister = OnSubscribed;
        _notifications.OnRemove = OnUnsubscribed;
        _notifications.SeriesOf = _core.NotifyingSeriesOf;
        _lettingGo = new LettingGo(
            () =>
            {
                Transport.Connection -= OnConnection;
            },
            () =>
            {
                Transport.Message -= OnMessage;
            },
            () =>
            {
                Transport.Close -= OnClose;
            });
        transport.Connection += OnConnection;

        // a server hears the messages and the closes for its router, and hands each in its own order
        if (options?.IsHanded != true)
        {
            transport.Message += OnMessage;
            transport.Close += OnClose;
        }
    }

    /// <summary>
    /// What went wrong that no call waits on, with the connection it came on; none for what belongs
    /// to no connection's step — a debug listener's error as a notification is traced, say.
    /// </summary>
    public event Action<Exception, string?>? Error;

    /// <summary>
    /// What the router did: sent a request, took a response, sent a notification. A listener that
    /// throws is reported through <see cref="Error"/>, with that connection, and changes nothing.
    /// </summary>
    public event Action<RouterActivity, string>? Activity;

    /// <summary>
    /// Each envelope, out or in, on its connection, its credential's scheme alone in place of its
    /// credential; nothing is built while none listens. A listener that throws is reported through
    /// <see cref="Error"/>, with that connection, and changes nothing.
    /// </summary>
    public event Action<DebugDirection, TracedEnvelope>? Debug;

    /// <summary>
    /// Each access it refuses, as it answers the refusal (spec 13.12): a scheme it takes none of, a
    /// credential that does not hold, an admission's refusal — a procedure's or a relay's — each with
    /// its stage, the code answered, why, what was called, the connection and the request's address
    /// and port; never the credential, nor a claim, nor an admission's detail. Nothing is built while
    /// none listens. Neither a verifier nor an admission that fails, which is reported, nor a call
    /// refused as it would wait for its issuer, is told. A listener that throws is reported through
    /// <see cref="Error"/>, with that connection, and changes nothing: the refusal goes as it would.
    /// </summary>
    public event Action<AccessRefusal>? AccessRefused;

    /// <inheritdoc/>
    public RouterSide Side
    {
        get
        {
            return RouterSide.Server;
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

    /// <summary>Its transport.</summary>
    public IRouterServerTransport Transport { get; }

    /// <inheritdoc/>
    public void RegisterResolver(IRequestResolver resolver)
    {
        _core.RegisterResolver(resolver);
    }

    /// <summary>
    /// Runs <paramref name="register"/>, whose resolvers and requesters are kept together, all or
    /// none: a service's, as it is offered.
    /// </summary>
    internal void Together(Action register)
    {
        _core.Together(register);
    }

    /// <summary>
    /// Answers a request, as <see cref="IRouterLike.Respond"/> says, in a turn of its own behind what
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
            return _core.Respond(response, target);
        });
    }

    /// <summary>
    /// A request of the router's own — a command — to the connection its options name, on an even
    /// call id, in a turn of its own behind what came before it (spec 9.0). One that names none
    /// fails with an <see cref="ArgumentException"/>, refused before it starts; one made once the
    /// router was disposed, with a <see cref="DisconnectException"/>, unsent; one that names a
    /// connection not open, with a <see cref="DisconnectException"/>, as it starts. Each fails by
    /// the task it gives, as <see cref="IRouterLike.Request"/> says.
    /// </summary>
    public Task<RouterResult> Request(ReadOnlyMemory<byte> payload, RouterRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);

        // ! a programmer's error first, then the handle's mark, both read at once: one made after the
        // dispose fails unsent (spec 9.1)
        if (MisuseOf(request) is { } misuse)
        {
            return Task.FromException<RouterResult>(misuse);
        }

        if (_core.IsDisposed)
        {
            return Task.FromException<RouterResult>(new DisconnectException(RouterCore.Disposed));
        }

        return _core.RunCall((signal) =>
        {
            return RequestOnLoop(payload, (request, signal));
        }, (request.Options.CancellationToken, request.Options.ConnectionHandle ?? throw new UnreachableException()));
    }

    /// <inheritdoc/>
    public ProcedureSeries? DeclareRequester(Procedure procedure)
    {
        ArgumentNullException.ThrowIfNull(procedure);
        Identity.Check(procedure, (DeclarationWay.ServerRequester, nameof(procedure)));

        return _metrics is { } metrics ? new ProcedureSeries(metrics.DeclareRequester(procedure)) : null;
    }

    /// <summary>
    /// Notifies each connection subscribed to a procedure, as its filter keeps them, in order, in a
    /// turn of its own behind what came before it (spec 9.0): a paced subscription sends it, queues
    /// it, or ends past its bounds. Settles once each was sent or queued; one that cannot go out is
    /// reported, and keeps none of the others from going.
    /// </summary>
    public Task Notify(ReadOnlyMemory<byte> payload, NotifyRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);

        return _core.Loop.RunBehind(() =>
        {
            return NotifyOnLoop(payload, request);
        });
    }

    /// <summary>
    /// As <see cref="Notify(ReadOnlyMemory{byte}, NotifyRequest)"/>, in the turn it is made in when
    /// that is its router's: the router's own, and a test's that reads who a notification reaches
    /// as an envelope is handed over.
    /// </summary>
    internal Task NotifyOnLoop(ReadOnlyMemory<byte> payload, NotifyRequest request)
    {
        return _core.Loop.Run(() =>
        {
            var targets = TargetsOf(request);
            var sending = targets.Select((target) =>
            {
                var call = new CallAddress(target.CallId, target.ConnectionHandle);
                var (pacing, series) = _notifications.TargetOf(target.CallId, target.ConnectionHandle);

                if (pacing is null)
                {
                    return SendNotification(payload, (call, series));
                }

                return pacing.Offer(payload, request.Key) switch
                {
                    PacingOutcome.Send => SendNotification(payload, (call, series)),
                    PacingOutcome.Exceeded => Exceed(call, (pacing, series)),
                    _ => Task.CompletedTask,
                };
            }).ToList();

            return Task.WhenAll(sending);
        });
    }

    /// <summary>
    /// A notification whose value did not write goes to none of the subscriptions its filter keeps:
    /// it is counted failed for each, and <paramref name="unwritten"/> reported once (spec 17.2,
    /// item 6).
    /// </summary>
    public Task Notify(Exception unwritten, NotifyRequest request)
    {
        ArgumentNullException.ThrowIfNull(unwritten);
        ArgumentNullException.ThrowIfNull(request);

        return _core.Loop.RunBehind(() =>
        {
            foreach (var target in TargetsOf(request))
            {
                _notifications.TargetOf(target.CallId, target.ConnectionHandle).Series?.Failed();
            }

            ListenerGuard.TellError(Error, (unwritten, null));

            return Task.CompletedTask;
        });
    }

    /// <summary>
    /// Subscribes the connection a request came from to that request's procedure, in the call's
    /// session, which bounds it, and gives the call id of the subscription. A request that opens no subscription is an
    /// <see cref="InvalidOperationException"/>; a connection closed, a
    /// <see cref="DisconnectException"/>; a request this side never dispatched, an
    /// <see cref="ArgumentException"/>; a call cancelled or answered already, an
    /// <see cref="OperationCanceledException"/>.
    /// </summary>
    public Task<uint> Subscribe(AnswerTarget target)
    {
        var (connectionHandle, header) = target;

        ArgumentNullException.ThrowIfNull(header);

        return _core.Loop.Run(() =>
        {
            // its requester asked for an answer alone, and would take the notifications for nothing
            if (!header.OpensSubscription)
            {
                return Task.FromException<uint>(new InvalidOperationException(
                    string.Create(CultureInfo.InvariantCulture, $"call {header.CallId} opens no subscription: an ordinary request to {header.ServiceId}/{header.ProcedureId} subscribes nothing")));
            }

            if (!_connections.Contains(connectionHandle))
            {
                return Task.FromException<uint>(new DisconnectException($"{connectionHandle} is not an open connection"));
            }

            // ! a subscription goes only to a request this side dispatched, as an answer does: a copy
            // of its header would subscribe a call nobody opened
            if (!_core.IsDispatched(header))
            {
                return Task.FromException<uint>(new ArgumentException(
                    string.Create(CultureInfo.InvariantCulture, $"a subscription goes only to a request this router dispatched, not to call {header.CallId}"),
                    nameof(target)));
            }

            if (!_core.IsAnswering(target))
            {
                return Task.FromException<uint>(new OperationCanceledException(string.Create(CultureInfo.InvariantCulture, $"call {header.CallId} was cancelled, or answered already")));
            }

            var subscribed = _places.Subscribe(
                new SubscribingCall(header.CallId, connectionHandle, header.Paced) { Presented = _core.PresentedOf(target) },
                new ProcedureAddress(header.ServiceId, header.ProcedureId));

            // the call took the place, in flight: its request answers it, should its queue go past
            // its bounds before its answer
            if (subscribed == header.CallId && _notifications.PacingOf(subscribed, connectionHandle) is { } pacing)
            {
                _requests.AddOrUpdate(pacing, header);
            }

            return Task.FromResult(subscribed);
        });
    }

    /// <summary>
    /// Registers a connection of the router's own as a destination, which the relay asks by a request
    /// of the router's: the destination given, drawn, or the one of the registration it replaces.
    /// Once that connection closes, the destination is unreachable until it is registered anew, on
    /// another connection: no connection takes a handle its transport gave before; one this router no
    /// longer holds is registered closed, and never forwarded to (spec 14.4). Who may register which
    /// destination is the application's to decide: the relay checks nobody (spec 14.1). A timeout
    /// under a millisecond, or past 2³¹ − 1 ms, is an <see cref="ArgumentOutOfRangeException"/>; a
    /// destination of 0, or registered already, unless <see cref="DestinationOptions.Replaces"/>
    /// names the registration that holds it, or a registration replaced that does not hold its
    /// destination, an <see cref="ArgumentException"/>.
    /// </summary>
    public DestinationRegistration RegisterDestination(ConnectionTarget target, DestinationOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(target);

        return _relay.Register(target, options);
    }

    /// <summary>
    /// Registers a client's router the relay calls through as a destination, as
    /// <see cref="RegisterDestination(ConnectionTarget, DestinationOptions?)"/> does a connection.
    /// </summary>
    public DestinationRegistration RegisterDestination(IRouterTarget target, DestinationOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(target);

        return _relay.Register(target, options);
    }

    /// <summary>
    /// What it and its parts hold — its core, its subscriptions' places, its notifications, its relay,
    /// the credentials' sessions it keeps and those of them timed — for the connections it follows,
    /// which it forgets as each closes; taken on its scheduler.
    /// </summary>
    public Task<Gauges> Gauges()
    {
        return _core.Loop.Run(() =>
        {
            var kept = Bead.Gauges.Of(
                new Dictionary<string, long>
                {
                    ["authenticatedSessions"] = _kept.Keys.Count((place) =>
                    {
                        return place.Identifier is null;
                    }),
                    ["credentialSessions"] = _kept.Keys.Count((place) =>
                    {
                        return place.Identifier is not null;
                    }),
                    ["timedCredentialSessions"] = _kept.Count((each) =>
                    {
                        return each.Key.Identifier is not null && each.Value.Timer is not null;
                    }),
                },
                _kept.Keys.Select((place) =>
                {
                    return place.ConnectionHandle;
                }));

            return Task.FromResult(Bead.Gauges.Merge(
            [
                Bead.Gauges.Of(new Dictionary<string, long> { ["connections"] = _connections.Count }, _connections),
                _core.Gauges(),
                _places.Gauges(),
                _notifications.Gauges(),
                _relay.Gauges(),
                kept,
            ]));
        });
    }

    /// <summary>The destinations registered, each as its registration names it, for the application to publish.</summary>
    public IReadOnlyList<Destination> Destinations()
    {
        return _relay.Destinations();
    }

    /// <inheritdoc/>
    public Failure? AnsweredOf(AnswerTarget target)
    {
        return _core.AnsweredOf(target);
    }

    /// <summary>A server holds no notification: it sends them.</summary>
    public bool HasNotification(INotificationLike notification)
    {
        return false;
    }

    /// <summary>A server subscribes to no notification: an <see cref="InvalidOperationException"/>.</summary>
    public Task RegisterNotification(INotificationLike notification)
    {
        return Task.FromException(new InvalidOperationException("a server does not subscribe to notifications; it sends them"));
    }

    /// <summary>A server subscribes to no notification: an <see cref="InvalidOperationException"/>.</summary>
    public Task UnregisterNotification(INotificationLike notification, bool cancel = true)
    {
        return Task.FromException(new InvalidOperationException("a server does not subscribe to notifications; it sends them"));
    }

    /// <summary>
    /// Ends each subscription a connection's session bounds — those of the connection that no
    /// credential's session bounds — established by its answer, with <paramref name="failure"/> on
    /// its call id — SESSION_REQUIRED when its session ended, say, whose end the first failure
    /// announces — then forgets it; each call waiting ends the same way. A subscribing call still in
    /// flight is left to its own answer, behind which its server ends it when its session ended
    /// meanwhile (spec 13.6). Settles once each failure was tried; one that cannot go out
    /// is reported.
    /// </summary>
    public Task DropSubscriptions(string connectionHandle, Failure failure)
    {
        return _core.Loop.RunBehind(() =>
        {
            return Task.WhenAll(_places.Drop(connectionHandle).Select((dropped) =>
            {
                return EndSubscription((new CallAddress(dropped.CallId, connectionHandle), _core.NotifyingSeriesOf(dropped.Procedure)), failure);
            }).ToList());
        });
    }

    /// <summary>
    /// Ends a credential's session by its identifier on every connection that keeps it, and nothing
    /// else: each subscription it bounds fails SESSION_REQUIRED on its call id (spec 13.10). An
    /// identifier no connection keeps ends nothing. Ending a session refuses no credential: one that
    /// still holds opens it anew, a call that resolved to it before it ended and subscribes as it is
    /// answered after among them. Settles once each failure was tried; one that cannot go out is
    /// reported.
    /// </summary>
    public Task EndSession(SessionIdentifier identifier)
    {
        ArgumentNullException.ThrowIfNull(identifier);

        return _core.Loop.RunBehind(() =>
        {
            _authentications.End((held) =>
            {
                return held.IsNamedBy(identifier);
            });

            return Task.WhenAll(_kept.Where((entry) =>
            {
                return entry.Value.Presented.IsNamedBy(identifier);
            }).Select((entry) =>
            {
                return entry.Key;
            }).ToList().Select(EndKept).ToList());
        });
    }

    /// <summary>
    /// Ends every credential's session of an issuer alike, as when a key of that issuer's leaks:
    /// each <see cref="CredentialScheme.Jwt"/>'s session whose identifier's issuer it is, compared
    /// octet for octet, whatever its <c>sid</c> or <c>sub</c>, on every connection that keeps one,
    /// and nothing else — an <see cref="CredentialScheme.Elsewhere"/>'s identifier names no
    /// issuer. Each subscription they bound fails SESSION_REQUIRED on its call id (spec 13.10). An
    /// issuer no kept session names ends nothing. Ending a session refuses no credential: one that
    /// still holds opens its session anew, a token a leaked key signed among them while that key
    /// serves. Settles once each failure was tried; one that cannot go out is reported. An issuer
    /// that is null is an <see cref="ArgumentNullException"/>.
    /// </summary>
    public Task EndSessionsOf(string issuer)
    {
        ArgumentNullException.ThrowIfNull(issuer);

        return _core.Loop.RunBehind(() =>
        {
            _authentications.End((held) =>
            {
                return IsOfIssuer(held, issuer);
            });

            return Task.WhenAll(_kept.Where((entry) =>
            {
                return IsOfIssuer(entry.Value.Presented, issuer);
            }).Select((entry) =>
            {
                return entry.Key;
            }).ToList().Select(EndKept).ToList());
        });
    }

    /// <summary>
    /// What went wrong around the router that no call waits on — a debug listener's error among it —
    /// told to its error event with the connection it came with, none for what belongs to no
    /// connection's step, in its turn.
    /// </summary>
    public void Report(Exception reason, string? connectionHandle)
    {
        _core.Post(() =>
        {
            ListenerGuard.TellError(Error, (reason, connectionHandle));
        });
    }

    /// <summary>Runs <paramref name="action"/> in a turn of the router's own, behind what came before it.</summary>
    internal void Post(Action action)
    {
        _core.Post(action);
    }

    /// <summary>Whether a connection authenticated by an access token, its session holding or ended.</summary>
    internal bool HasAuthenticated(string connectionHandle)
    {
        return _authentications.Has(connectionHandle);
    }

    /// <summary>Its dispose's mark, set at once: a call made after it fails unsent.</summary>
    internal void MarkDisposed()
    {
        _core.MarkDisposed();
    }

    /// <summary>Takes a subscription away, as its requester asks; whether the connection held it.</summary>
    public Task<bool> Unsubscribe(CallAddress call)
    {
        return _core.Loop.Run(() =>
        {
            return Task.FromResult(_places.Unsubscribe(call));
        });
    }

    /// <summary>
    /// Follows no connection any more, forgets its subscriptions, rejects what still waits and
    /// cancels the signal of each call it still answers: in two steps (decision 0045), its mark and
    /// its transport heard no more at once, so what is made after fails unsent; what it holds let go
    /// in a job of its own, behind what came before it, the turn it was made in included. What its
    /// transport throws as it is let go of is thrown once the rest is let go of too, by the first
    /// dispose alone. One made while the first runs returns. A later one takes off the listeners whose
    /// removal failed, and returns.
    /// </summary>
    public void Dispose()
    {
        var isFirst = Interlocked.Exchange(ref _isDisposeMade, 1) == 0;

        _core.MarkDisposed();

        // * a transport outlives its router: each connection it paused resumed before it hears no
        // more, and none paused after (decision 0046)
        _intake.End(Resume);

        // ! while the first one runs, on any thread, each removal is its own to ask for: what a later one
        // met would be kept once the first returned, and told to nobody. Once it ended, a later one takes
        // off a listener whose removal threw
        if (isFirst || _firstEnded.Task.IsCompleted)
        {
            _lettingGo.Unfollow();
        }

        _lettingGo.Attempt(() =>
        {
            _forgotten = _core.Loop.RunBehind(LetGo);
        });

        // * the first alone (decision 0003): its server reads the kept failure
        if (!isFirst)
        {
            return;
        }

        _firstEnded.SetResult();

        if (_lettingGo.Failure is { } failure)
        {
            ExceptionDispatchInfo.Throw(failure);
        }
    }

    // its dispose's own job, behind what came before it
    private Task LetGo()
    {
        _core.DisposeOnLoop(() =>
        {
            DropEstablished(null);
            _connections.Clear();
            _open.Clear();
            _places.Clear();
            _notifications.CleanAll();
            Forget(null);
        });

        return Task.CompletedTask;
    }

    /// <summary>
    /// Settles once its first <see cref="Dispose"/> ended, which may be under way as a later one is
    /// made, and what it ran on the core's scheduler did: the sessions kept, the subscriptions and the
    /// notifications forgotten, their timers stopped, and what waited rejected, not merely posted.
    /// </summary>
    internal Task WhenDisposed
    {
        get
        {
            return Task.WhenAll(_firstEnded.Task, _forgotten);
        }
    }

    /// <summary>What its disposes threw first, which its server's own fails with.</summary>
    internal Exception? DisposeFailure
    {
        get
        {
            return _lettingGo.Failure;
        }
    }

    // what a request of the router's own asks that no server does: a programmer's error
    private static Exception? MisuseOf(RouterRequest request)
    {
        if (request.Subscribes is not null)
        {
            return new InvalidOperationException("a server does not subscribe to notifications; it sends them");
        }

        if (request.Options.ConnectionHandle is null)
        {
            return new ArgumentException("a server request names the connection it goes to", nameof(request));
        }

        return null;
    }

    // a request of the router's own, in its turn — the relay's leg B, too, which is never deferred
    private Task<RouterResult> RequestOnLoop(ReadOnlyMemory<byte> payload, (RouterRequest Request, CallSignals.CallSignal? Signal) call)
    {
        var (request, signal) = call;

        if (MisuseOf(request) is { } misuse)
        {
            return Task.FromException<RouterResult>(misuse);
        }

        return _core.Request(
            payload,
            new CoreRequest
            {
                ConnectionHandle = request.Options.ConnectionHandle ?? throw new UnreachableException(),
                OnCallId = request.OnCallId,
                OnSent = request.OnSent,
                Options = request.Options,
                Procedure = request.Procedure,
                Refusal = request.Refusal,
                Series = request.Series,
                Signal = signal,
            });
    }

    private static bool IsOfIssuer(Presented presented, string issuer)
    {
        return presented.Session.Identifier is { Issuer: { } named } && string.Equals(named, issuer, StringComparison.Ordinal);
    }

    // whether an end is later than another, none — a session no timer ends — the latest
    private static bool IsLater(long? end, long? than)
    {
        return than is { } before && (end is not { } after || after > before);
    }

    // whether what a call presented gives a session its data in place of what gives it now: of two
    // JWTs, the one that ends last, and the one taken last of two that end together; of two
    // ELSEWHEREs, the one taken last
    private static bool IsDataOf(Presented next, Presented held)
    {
        return next.Session.Identifier is not { Issuer: not null } || next.OwnEnd == held.OwnEnd
            ? next.Number > held.Number
            : IsLater(next.OwnEnd, held.OwnEnd);
    }

    // a call that subscribed in a credential's session keeps that session on its connection. ! It
    // opens at its credential's own end: the end its call ran with may be that of a session kept
    // before, and ended since
    private void OnSubscribed(SubscribingCall call)
    {
        if (call.Presented is not { } presented || !_connections.Contains(call.ConnectionHandle))
        {
            return;
        }

        // * an authenticated call's is its connection's, whose session its authentication keeps
        if (presented.IsAuthentication)
        {
            return;
        }

        var place = call.Place;

        if (_kept.TryGetValue(place, out var kept))
        {
            Bring((place, kept), presented);

            return;
        }

        kept = new Kept { End = presented.OwnEnd, Presented = presented };
        _kept[place] = kept;
        Arm(place, (kept, kept.End));
    }

    // what a call presented, brought to the session kept, whatever the order resolutions settle in:
    // its end the later of the two, and its data one of the two's
    private void Bring((SubscriptionPlace Place, Kept Kept) held, Presented presented)
    {
        var (place, kept) = held;

        // * an authentication's session is its last one's, end and data (spec 13.13)
        if (presented.IsAuthentication)
        {
            var isSooner = IsLater(kept.End, presented.OwnEnd);

            if (Arm(place, (kept, presented.OwnEnd)))
            {
                kept.Presented = presented;
            }
            else if (isSooner)
            {
                // ! a sooner end is never left to the timer of the later one
                _ = EndKept(place);
            }

            return;
        }

        var isTaken = !IsLater(presented.OwnEnd, kept.End) || Arm(place, (kept, presented.OwnEnd));

        // ! a JWT's data is that of the token whose end the session keeps (spec 13.10): one whose end
        // it did not take gives it none
        if (IsDataOf(presented, kept.Presented)
            && (isTaken || presented.Session.Identifier is not { Issuer: not null }))
        {
            kept.Presented = presented;
        }
    }

    // the subscriptions a notification goes to, as its filter keeps them, settled before any is sent
    private List<(string ConnectionHandle, uint CallId)> TargetsOf(NotifyRequest request)
    {
        var candidates = _notifications.Candidates(request.Procedure, request.Recipients);

        if (request.Filter is not { } filter)
        {
            return [.. candidates];
        }

        // ! every session read before the first filter is asked: one may delete the next one's
        var subscribers = candidates.Select((candidate) =>
        {
            return (Candidate: candidate, Session: SessionReadOf(candidate.CallId, candidate.ConnectionHandle));
        }).ToList();

        return
        [
            .. subscribers.Where((subscriber) =>
            {
                return filter(new Subscriber { ConnectionHandle = subscriber.Candidate.ConnectionHandle, Session = subscriber.Session });
            }).Select((subscriber) =>
            {
                return subscriber.Candidate;
            }),
        ];
    }

    // what a filter reads of the session a subscription is in: its connection's or, for a
    // credential's, the one kept, a call in flight whose session is kept no more reading its own. No
    // data is read past the end of the credential it came with
    private CallSession? SessionReadOf(uint callId, string connectionHandle)
    {
        // ! none, and an authenticated call's own, are the connection's: whatever it holds now
        var own = _notifications.PresentedOf(callId, connectionHandle) is { IsAuthentication: false } given ? given : (Presented?)null;

        if (own is null && !_authentications.Has(connectionHandle))
        {
            return _connectionSessionOf?.Invoke(connectionHandle);
        }

        var kept = _kept.GetValueOrDefault(own?.PlaceOn(connectionHandle) ?? new SubscriptionPlace { ConnectionHandle = connectionHandle });

        if ((kept?.Presented ?? own) is not { } read)
        {
            return null;
        }

        var isPast = read.OwnEnd is { } end && end <= _core.Clock.GetUtcNow().ToUnixTimeMilliseconds();

        return new CallSession
        {
            Data = isPast ? null : read.Session.Data,
            End = kept is null ? read.OwnEnd : kept.End,
            Identifier = read.Session.Identifier,
        };
    }

    // a credential's session that bounds no subscription any more is kept no more, nor timed
    private void OnUnsubscribed(Subscription subscription)
    {
        if (!subscription.IsBounded)
        {
            return;
        }

        var place = subscription.Place;

        if (!_kept.TryGetValue(place, out var kept)
            || _notifications.Subscriptions(subscription.ConnectionHandle).Any((held) =>
            {
                return held.Place == place;
            }))
        {
            return;
        }

        _kept.Remove(place);
        kept.Stop();
    }

    // a call resolving to the identifier of a session its connection keeps moves that end to the
    // later of the two, and runs with it and its own data: a credential renewed keeps its
    // subscriptions
    private CallSession Renew(Presented presented, string connectionHandle)
    {
        var session = presented.Session;

        // what an authenticated call runs in is its connection's, which its authentication alone moves
        if (presented.IsAuthentication)
        {
            return session;
        }

        var place = presented.PlaceOn(connectionHandle);

        if (!_kept.TryGetValue(place, out var kept))
        {
            return session;
        }

        Bring((place, kept), presented);

        return session with { End = kept.End };
    }

    // the timer toward the end given a kept session, in place of the one before, from the wall clock
    // read now, never counted down: R = E − W, ended at once at R ≤ 0, else armed for R, or for the
    // longest timer, whose due reads it again. Gives whether the session took that end: a renewal
    // whose timer the clock refuses does not
    private bool Arm(SubscriptionPlace place, (Kept Kept, long? End) next)
    {
        var (kept, end) = next;
        var remaining = end - _core.Clock.GetUtcNow().ToUnixTimeMilliseconds();
        var generation = kept.Generation + 1;
        ITimer? timer = null;

        // runs an action in a turn of its own, while the session is kept still, not timed again
        void PostCurrent(Action action)
        {
            _core.Post(() =>
            {
                if (kept.Generation == generation && _kept.TryGetValue(place, out var current) && ReferenceEquals(current, kept))
                {
                    action();
                }
            });
        }

        if (remaining > 0)
        {
            // ! armed before the one it replaces is let go of (decision 0011)
            try
            {
                timer = _core.Timing.CreateTimer(
                    (_) =>
                    {
                        PostCurrent(() =>
                        {
                            kept.Stop();
                            Arm(place, (kept, kept.End));
                        });
                    },
                    null,
                    TimeSpan.FromMilliseconds(Math.Min(remaining.Value, int.MaxValue)),
                    Timeout.InfiniteTimeSpan);
            }
            catch (Exception reason)
            {
                Report(reason, place.ConnectionHandle);

                if (end != kept.End)
                {
                    return false;
                }
            }
        }

        kept.Stop();
        kept.End = end;
        kept.Timer = timer;

        // ended, no timer armed: in its own turn, past what subscribed or renewed it
        if (end is not null && timer is null)
        {
            PostCurrent(() =>
            {
                _ = EndKept(place);
            });
        }

        return true;
    }

    // a kept session that ends ends the subscriptions it bounds on its connection, each with
    // SESSION_REQUIRED on its call id; a call still unanswered is left to its own answer
    private Task EndKept(SubscriptionPlace place)
    {
        if (_kept.Remove(place, out var kept))
        {
            kept.Stop();
        }

        // one session, one end: its timer's, reached or refused, is its connection's
        if (place.Identifier is null)
        {
            _authentications.Ended(place.ConnectionHandle);
        }

        var failure = Failure.OfProtocol(ProtocolCode.SessionRequired, CredentialSessionEnded);

        return Task.WhenAll(_places.Drop(place).Select((dropped) =>
        {
            return EndSubscription((new CallAddress(dropped.CallId, place.ConnectionHandle), _core.NotifyingSeriesOf(dropped.Procedure)), failure);
        }).ToList());
    }

    // the kept sessions of a connection that closed, or every one, forgotten with their timers
    private void Forget(string? connectionHandle)
    {
        foreach (var place in _kept.Keys.Where((place) =>
        {
            return connectionHandle is null || place.ConnectionHandle == connectionHandle;
        }).ToList())
        {
            _kept.Remove(place, out var kept);
            kept?.Stop();
        }
    }

    // the subscriptions a close ends — a connection's, or every one — each dropped as closed, at
    // the side that notifies (spec/debugging.md 10.3)
    private void DropEstablished(string? connectionHandle)
    {
        foreach (var (_, procedure) in _places.Established(connectionHandle))
        {
            _core.NotifyingSeriesOf(procedure)?.Dropped.Drop(null);
        }
    }

    // one notification to one subscription, counted into its series as it is handed to its
    // transport or as it cannot be; a connection that cannot take it keeps none of the others from
    // getting theirs
    private async Task SendNotification(ReadOnlyMemory<byte> payload, (CallAddress Call, NotifyingSeries? Series) to)
    {
        var (call, series) = to;

        try
        {
            await _core.SendNotification(
                new Envelope { Header = new NotificationHeader { CallId = call.CallId }, Payload = payload },
                (call.ConnectionHandle, series));
            _listeners.TellAbout(Activity, new() { First = RouterActivity.Notification, Last = call.ConnectionHandle, ConnectionHandle = call.ConnectionHandle });
        }
        catch (Exception reason)
        {
            ListenerGuard.TellError(Error, (reason, call.ConnectionHandle));
        }
    }

    // ends an established subscription with `failure` on its call id, forgotten as the failure goes,
    // so no notification follows it: dropped, by the failure's code, at the side that notifies
    private async Task EndSubscription((CallAddress Call, NotifyingSeries? Series) subscription, Failure failure)
    {
        var call = subscription.Call;

        subscription.Series?.Dropped.Drop(failure);

        var sending = _core.Send(
            new Envelope { Header = new FailureHeader { CallId = call.CallId }, Failure = failure },
            call.ConnectionHandle);

        _notifications.Unregister(call.CallId, call.ConnectionHandle);

        try
        {
            await sending;
        }
        catch (Exception reason)
        {
            ListenerGuard.TellError(Error, (reason, call.ConnectionHandle));
        }
    }

    // a subscription that queued past its bounds ends: in flight, its call is answered with the
    // failure, which takes away what it subscribed; established, the failure follows its answer
    private async Task Exceed(CallAddress call, (NotificationPacing Pacing, NotifyingSeries? Series) target)
    {
        var failure = Failure.OfProtocol(
            ProtocolCode.CapacityExceeded,
            string.Create(CultureInfo.InvariantCulture, $"the notifications queued for call {call.CallId} went past their bounds"));

        if (!_requests.TryGetValue(target.Pacing, out var request) || !_core.IsAnswering(new AnswerTarget(call.ConnectionHandle, request)))
        {
            await EndSubscription((call, target.Series), failure);

            return;
        }

        try
        {
            await _core.AnswerInPlace(failure, new AnswerTarget(call.ConnectionHandle, request));
        }
        catch (Exception reason)
        {
            ListenerGuard.TellError(Error, (reason, call.ConnectionHandle));
        }
    }

    // a connection it holds from its turn on. ! The state's mark, read in that turn: a dispose's own
    // turn may have come first, and what it cleared would be kept for good
    private void Follow(string connectionHandle)
    {
        _core.Post(() =>
        {
            if (_core.IsStateDisposed)
            {
                _open.TryRemove(connectionHandle, out _);

                return;
            }

            _connections.Add(connectionHandle);
        });
    }

    private void OnConnection(string connectionHandle)
    {
        // ! open for its relay as its transport tells it, before its scheduler takes it: a
        // destination registered on it from the transport's own listener is registered open
        _open[connectionHandle] = true;
        Follow(connectionHandle);
    }

    /// <summary>Counts what its server runs elsewhere, whose listeners post here, as work of its own.</summary>
    internal void Cover(Task task)
    {
        _core.Loop.Cover(task);
    }

    /// <summary>What its server heard of the message the turn running now takes.</summary>
    internal Heard Taking
    {
        get
        {
            return _core.Taking;
        }

        set
        {
            _core.Taking = value;
        }
    }

    private void OnMessage(TransportMessage message, string connectionHandle)
    {
        Hear(message, (connectionHandle, default));
    }

    // * counted as it is handed, one within a telling among them, and released once the job that
    // takes it returned or threw: the scheduler goes on past a throw, so a release in its finally
    // never leaves its connection paused (decision 0046)

    /// <summary>A message as its transport, or the server that hears it, hands it.</summary>
    internal void Hear(TransportMessage message, (string ConnectionHandle, Heard Heard) handed)
    {
        var (connectionHandle, heard) = handed;

        if (_core.IsDisposed)
        {
            return;
        }

        // a connection that speaks is open, even one opened before the router was built
        if (!_open.ContainsKey(connectionHandle))
        {
            _open[connectionHandle] = true;
        }

        Follow(connectionHandle);

        var counted = (connectionHandle, (long)message.Bytes.Length);

        // ! counted before its job is posted, so no turn releases what is not counted yet; the
        // transport paused under the count's lock, and its pair takes no lock it holds as it tells
        var isCounted = _intake.Handed(counted, Pause);

        void Taken()
        {
            if (isCounted)
            {
                _intake.Taken(counted, Resume);
            }
        }

        if (message.IsText)
        {
            _core.Post(() =>
            {
                _core.Taking = heard;

                if (!_core.IsStateDisposed)
                {
                    ListenerGuard.TellError(Error, (FailureException.OfProtocol(ProtocolCode.EnvelopeMalformed, RouterSide.Server, "an envelope is binary, not a string"), connectionHandle));
                }

                _core.Taking = default;
                Taken();
            });

            return;
        }

        _core.Receive(message, (connectionHandle, heard with { Taken = Taken }));
    }

    // the transport paused on a connection, what it throws dropped as a send's is: what the count
    // decided holds whatever it does
    private void Pause(string connectionHandle)
    {
        try
        {
            Transport.Pause(connectionHandle);
        }
        catch (Exception reason)
        {
            _core.Post(() =>
            {
                ListenerGuard.TellError(Error, (reason, connectionHandle));
            });
        }
    }

    // the transport resumed on a connection, as it is paused
    private void Resume(string connectionHandle)
    {
        try
        {
            Transport.Resume(connectionHandle);
        }
        catch (Exception reason)
        {
            _core.Post(() =>
            {
                ListenerGuard.TellError(Error, (reason, connectionHandle));
            });
        }
    }

    private void OnClose(bool wasClean, string connectionHandle)
    {
        HearClose(connectionHandle);
    }

    /// <summary>A close as its transport, or the server that hears it, hands it.</summary>
    internal void HearClose(string connectionHandle)
    {
        // ! as it is told: a token cancelled from now on ends none of its calls
        var cancelled = _core.CancelledOn(connectionHandle);

        _core.Post(() =>
        {
            // what it handed before its close was taken in the turns before this one: nothing of it
            // is left to resume
            _intake.Forget(connectionHandle);
            _connections.Remove(connectionHandle);

            // ! closed for its relay first: a destination registered on it from now on is registered
            // closed, and each one before is marked so; each stays unreachable until it is registered
            // anew, on another connection
            _open.TryRemove(connectionHandle, out _);
            _relay.CloseConnection(connectionHandle);
            DropEstablished(connectionHandle);
            _places.Clear(connectionHandle);
            _authentications.Clear(connectionHandle);
            _notifications.Clean(connectionHandle);
            Forget(connectionHandle);
        });
        _core.RejectPending("the connection closed before the answer", (connectionHandle, cancelled));
    }

    // what sets the server's side apart, for its core
    private sealed class Port(RouterServer server) : IRouterCorePort
    {
        public RouterSide Side
        {
            get
            {
                return RouterSide.Server;
            }
        }

        // a server sends notifications: a credit for a subscription it does not hold crossed its end
        public bool SendsNotifications
        {
            get
            {
                return true;
            }
        }

        public void Activity(RouterActivity activity, string connectionHandle)
        {
            server._listeners.TellAbout(server.Activity, new() { First = activity, Last = connectionHandle, ConnectionHandle = connectionHandle });
        }

        public bool IsTracing
        {
            get
            {
                return server.Debug is not null;
            }
        }

        // a command to a connection not open fails as one whose connection closes, once it started
        public bool IsOpen(string connectionHandle)
        {
            return server._connections.Contains(connectionHandle);
        }

        // a request of the peer's on a subscription's call id would answer that subscription
        public bool IsCallIdInUse(uint callId, string connectionHandle)
        {
            return server._notifications.Has(callId, connectionHandle);
        }

        // a notification's resolver answering a request that opens a subscription, on a connection
        // still open, subscribes it as the answer goes out
        public Action? BeforeAnswer(AnswerInfo answer)
        {
            var (connectionHandle, header) = answer.Target;
            var call = new SubscribingCall(header.CallId, connectionHandle, header.Paced) { Presented = answer.Presented, IsSessionEnded = answer.IsSessionEnded };
            var undo = server._places.Settle(
                call,
                (answer.IsFailure,
                    header.OpensSubscription && answer.Resolver is INotificationResolver && server._connections.Contains(connectionHandle),
                    new ProcedureAddress(header.ServiceId, header.ProcedureId)));

            // a call in flight whose session ended meanwhile keeps it anew as its answer subscribes
            // it, which ends it then should its end be reached
            if (server._notifications.SubscriptionAt(header.CallId, connectionHandle) is { IsBounded: true } subscription && subscription.Place == call.Place)
            {
                server.OnSubscribed(call);
            }

            return undo;
        }

        public Task? EventsToldOf(string connectionHandle, int most)
        {
            return server._eventsToldOf?.Invoke(connectionHandle, most);
        }

        // an answer of a session that ended leaves no subscription: its failure goes right behind
        public void OnAnsweredPastSession(AnswerTarget target)
        {
            var (connectionHandle, header) = target;
            var call = new CallAddress(header.CallId, connectionHandle);

            if (server._places.End(call))
            {
                _ = server.EndSubscription(
                    (call, server._core.NotifyingSeriesOf(new ProcedureAddress(header.ServiceId, header.ProcedureId))),
                    Failure.OfProtocol(
                        ProtocolCode.SessionRequired,
                        server._authentications.Has(connectionHandle) ? CredentialSessionEnded : ConnectionSessionEnded));
            }
        }

        // a cancel takes away what its call subscribed, established or still in flight
        public void OnCancel(uint callId, string connectionHandle)
        {
            server._places.Cancel(new CallAddress(callId, connectionHandle));
        }

        // a credit lets go what the subscription queued; one for a subscription gone may have crossed
        // its end, and is dropped in silence
        public void OnSubscriptionCredit(CreditHeader header, string connectionHandle)
        {
            var (pacing, series) = server._notifications.TargetOf(header.CallId, connectionHandle);
            var released = pacing?.Credit(header.CreditEnd) ?? [];

            foreach (var payload in released)
            {
                _ = server.SendNotification(payload, (new CallAddress(header.CallId, connectionHandle), series));
            }
        }

        public bool IsTwoWay(string connectionHandle)
        {
            return server.Transport.IsTwoWay(connectionHandle);
        }

        // no server's transport carries a credential toward its client but as it says, whatever the
        // credential
        public bool Carries(string credential, string connectionHandle)
        {
            return server.Transport.CarriesCredential(connectionHandle);
        }

        public bool IsSecure(string connectionHandle)
        {
            return server.Transport.IsSecure(connectionHandle);
        }

        // * a transport that names no procedures is never asked: every one is taken (spec 9.11)
        public bool TakesProcedure(string connectionHandle, ProcedureAddress address)
        {
            return !server._namesProcedures || server.Transport.TakesProcedure(connectionHandle, address);
        }

        // a request that names a destination goes on through the relay
        public IDestinationHandler? HandlerOfDestination(RequestHeader header)
        {
            return server._relay.HandlerOf(header);
        }

        public void Report(Exception reason, string? connectionHandle)
        {
            ListenerGuard.TellError(server.Error, (reason, connectionHandle));
        }

        public SessionToken? SessionTokenOf(string connectionHandle)
        {
            return server._authentications.Has(connectionHandle)
                ? server._authentications.TokenOf(connectionHandle)
                : server._sessionTokenOf?.Invoke(connectionHandle);
        }

        public IReadOnlyList<CredentialScheme> CredentialSchemes
        {
            get
            {
                return server._credentialSchemes;
            }
        }

        // a JWT and an ELSEWHERE by its credentials — a relay's that verifies held to the audiences
        // its destinations were registered with as the call came — and the rest by the server's own
        // resolution, when it gives one; without it, the router knows no session: a request
        // presenting none runs in none, and one presenting a credential does not hold.
        // SessionTokenOf stays the announcement's alone, asked for each answer
        public ValueTask<CallSession?> SessionOf(SessionRequest request, CancellationToken signal)
        {
            if (server._sessionOf is { } sessionOf)
            {
                return sessionOf(request, signal);
            }

            return ValueTask.FromResult<CallSession?>(null);
        }

        // as SessionOf says, why a credential that does not hold does not among it: a JWT's and an
        // ELSEWHERE's by its credentials, any other's `session`
        public ValueTask<CredentialResolution> ResolutionOf(SessionRequest request, CancellationToken signal)
        {
            if (request.Header.Credential?.Scheme is { } scheme && server._resolver.Schemes.Contains(scheme) && scheme != CredentialScheme.Opaque)
            {
                return server._resolver.ResolutionOf(
                    request.Header.DestinationId is null ? request : request with { Audiences = server._relay.Audiences() },
                    signal);
            }

            // ! the protocol's own calls run in no session: an authentication opens one
            if (request.Header.ServiceId == Authentication.ProtocolService)
            {
                return ValueTask.FromResult(new CredentialResolution(null, CredentialResolution.SessionReason));
            }

            // * once its connection authenticated, that session is the connection's, and none once it ended
            if (server._authentications.Has(request.ConnectionHandle))
            {
                var session = server._authentications.PresentedOf(request.ConnectionHandle) is { } held
                    && CallSession.ConnectionSessionOf(request.Header.Credential, (server._authentications.TokenOf(request.ConnectionHandle), null)) is not null
                        ? held.Session
                        : null;

                return ValueTask.FromResult(new CredentialResolution(session, CredentialResolution.SessionReason)
                {
                    IsAuthentication = session is not null,
                    Life = session is null ? null : server._authentications.LifeOf(request.ConnectionHandle),
                });
            }

            return IRouterCorePort.ResolutionOfSession(SessionOf(request, signal));
        }

        public bool TellsAccessRefusals
        {
            get
            {
                return server.AccessRefused is not null;
            }
        }

        public void TellAccessRefused(AccessRefusal refusal)
        {
            server._listeners.TellAbout(server.AccessRefused, (refusal, refusal.ConnectionHandle));
        }

        public CallSession OnResolved(Presented presented, string connectionHandle)
        {
            return server.Renew(presented, connectionHandle);
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            return server.Transport.Send(message, connectionHandle);
        }

        // a connection its client has refused past what its resolvers outlive is closed by its
        // transport, as a command's timeout closes one (spec 9.2, step 3)
        public Task Close(string connectionHandle)
        {
            return server.Transport.CloseConnection(connectionHandle);
        }

        public void Trace(DebugDirection direction, TracedEnvelope envelope)
        {
            server._listeners.TellAbout(server.Debug, new() { First = direction, Last = envelope, ConnectionHandle = envelope.ConnectionHandle });
        }
    }

    // * an authentication: its payload's token verified, its session its connection's from then on
    // (spec 13.13)
    private sealed class Authenticator(RouterServer server) : IRequestResolver
    {
        public Procedure Procedure
        {
            get
            {
                return Authentication.Procedure;
            }
        }

        public int? MaximumPayloadBytes
        {
            get
            {
                return Authentication.Procedure.MaximumPayloadBytes;
            }
        }

        public Failure? Admit(AdmissionRequest request)
        {
            return null;
        }

        public async Task Handle(RequestResolverProps props)
        {
            var target = new AnswerTarget(props.ConnectionHandle, props.Header);

            if (Authentication.TokenOf(props.Payload.Span) is not { } token)
            {
                await server._core.AnswerInPlace(Failure.OfProtocol(ProtocolCode.PayloadUndecodable, "not a bearer token"), target);

                return;
            }

            // * verified here, off the router's scheduler; taken on it
            var (session, why) = await server._resolver.ResolveAccessToken(new AccessTokenVerificationRequest { Token = token, ClientAddress = props.ClientAddress }, props.Signal);

            await server._core.Loop.Run(() =>
            {
                return Take((session, why), target);
            });
        }

        private Task Take((CallSession? Session, string? Why) resolved, AnswerTarget target)
        {
            var (session, why) = resolved;
            var connectionHandle = target.ConnectionHandle;
            var authentications = server._authentications;

            if (!server._core.IsAnswering(target))
            {
                return Task.CompletedTask;
            }

            if (session is null)
            {
                return server._core.RefuseAccess((Failure.OfProtocol(ProtocolCode.SessionRequired, "the credential does not hold"), why), target);
            }

            // ! by the turn its request opened, never the one its verifier settled in
            var presented = new Presented(session, session.End, server._core.NumberOf(target)) { IsAuthentication = true };

            // ! one connection, one person, for as long as it lasts (spec 13.13)
            if (!authentications.IsOf(connectionHandle, presented))
            {
                return server._core.RefuseAccess((Failure.OfProtocol(ProtocolCode.AccessDenied, "the connection is authenticated as another"), "identifier"), target);
            }

            if (!authentications.Has(connectionHandle) && server._sessionTokenOf?.Invoke(connectionHandle) is not null)
            {
                return server._core.RefuseAccess((Failure.OfProtocol(ProtocolCode.AccessDenied, "the connection has a session its application gave it"), "session"), target);
            }

            var place = presented.PlaceOn(connectionHandle);

            // ! a session past its end, its timer not come yet, ends first with what it holds (spec 13.13)
            if (server._kept.TryGetValue(place, out var past) && past.End <= server._core.Clock.GetUtcNow().ToUnixTimeMilliseconds())
            {
                _ = server.EndKept(place);
            }

            presented = authentications.Take(connectionHandle, presented);

            // * kept and timed from this turn, whatever its connection subscribed
            if (server._kept.TryGetValue(place, out var kept))
            {
                if (presented.Number == kept.Presented.Number)
                {
                    kept.Presented = presented;
                }
                else
                {
                    server.Bring((place, kept), presented);
                }
            }
            else if (authentications.PresentedOf(connectionHandle) is not null)
            {
                kept = new Kept { End = presented.OwnEnd, Presented = presented };
                server._kept[place] = kept;
                server.Arm(place, (kept, kept.End));
            }

            var end = authentications.PresentedOf(connectionHandle)?.OwnEnd ?? 0;

            return server._core.Respond(
                RouterAnswer.OfPayload(Authentication.TimeLeftBytesOf(end, server._core.Clock.GetUtcNow().ToUnixTimeMilliseconds())),
                target);
        }
    }

    // a credential's session kept on a connection: its end in milliseconds since the epoch, none
    // for one no timer ends, what the call that gives it its data presented, and the one timer
    // toward its end, whose arming stands while its generation does
    private sealed class Kept
    {
        public long? End { get; set; }

        public required Presented Presented { get; set; }

        public ITimer? Timer { get; set; }

        public int Generation { get; private set; }

        // its timer stopped, and one whose due was on its way ends nothing
        public void Stop()
        {
            Timer?.Dispose();
            Timer = null;
            Generation += 1;
        }
    }
}
