using System.Diagnostics.CodeAnalysis;

namespace Bead;

/// <summary>
/// What a server needs of its transport, beyond its router's needs: closing a connection, stopping,
/// and, over HTTP, being told when a listen is held and when it ends.
/// </summary>
public interface IServerTransport : IRouterServerTransport
{
    /// <summary>
    /// The type every handle it draws begins with, one of <see cref="TransportTypes"/> (spec 15.1),
    /// which tells its connections from another type's; none for one whose handles are of several
    /// types, a <see cref="JoinedTransportServer"/>'s, which no join takes.
    /// </summary>
    string? Type { get; }

    /// <summary>
    /// A listen held on a connection, true, once its refusals passed, and its end, false, while the
    /// connection stands: over HTTP alone, whose listen is no silence (spec 13.7). A transport that
    /// has no listen never raises it, as this default.
    /// </summary>
    event Action<bool, string>? Listen
    {
        add
        {
        }

        remove
        {
        }
    }

    /// <summary>
    /// Each refusal the transport judges of its own (spec 15.1), within the guard its other events
    /// are told in, a listener's throw reported with no connection: what to add to its hosts or
    /// origins. A transport that refuses nothing of its own never raises it, as this default.
    /// </summary>
    event Action<TransportServerRefusal>? Refusal
    {
        add
        {
        }

        remove
        {
        }
    }

    /// <summary>
    /// What went wrong on a connection, with its handle, as spec 9.0 reports an error: what a
    /// listener of its events threw, the transport going on as if it returned (spec 15.1), or what
    /// broke a connection's socket; with no handle for a throw of a <see cref="Refusal"/>
    /// listener, which names no connection. The routers forward none of it to their own error, so
    /// an application hears it here, whichever transport it built. A transport that reports nothing
    /// never raises it, as this default.
    /// </summary>
    [SuppressMessage(
        "Naming",
        "CA1716:Identifiers should not match keywords",
        Justification = "each transport's event is Error, as every router's and the TypeScript side's error: one word, one meaning (0003)")]
    event Action<Exception, string?>? Error
    {
        add
        {
        }

        remove
        {
        }
    }

    /// <summary>Closes a connection; false when the transport held none by that handle.</summary>
    new Task<bool> CloseConnection(string connectionHandle);

    // ! a router's close of a connection is its server's: the one its transport gives answers both
    Task<bool> IRouterServerTransport.CloseConnection(string connectionHandle)
    {
        return CloseConnection(connectionHandle);
    }

    /// <summary>
    /// Closes every connection, and stops listening: the TypeScript side's <c>stop</c>. A server calls
    /// it as it is disposed on a transport that is no <see cref="IAsyncDisposable"/>. One that is has
    /// its dispose called and not this, so its dispose stops it first. A transport that awaits its
    /// server's dispose from its own waits on itself: give that server a transport object with no
    /// dispose.
    /// </summary>
    Task Shutdown();

    /// <summary>
    /// What it holds, the connections first; none by default, for a transport that counts nothing:
    /// the server's own connections then stand for them.
    /// </summary>
    Gauges? Gauges()
    {
        return null;
    }
}

/// <summary>How a server is built.</summary>
public sealed record ServerOptions
{
    /// <summary>What its router reads, writes and holds by.</summary>
    public RouterLimits? Limits { get; init; }

    /// <summary>What each paced subscription queues at most.</summary>
    public PacingLimits? Pacing { get; init; }

    /// <summary>
    /// What its router holds untaken of each connection, past which it pauses that connection's
    /// transport (spec 15.12), which it is built with: <see cref="IntakeLimits.Default"/> when none.
    /// </summary>
    public IntakeLimits? Intake { get; init; }

    /// <summary>
    /// How long a connection without a session may stay silent before it is closed — one that never
    /// opened a session, or one whose session ended, counted from that end; over HTTP, a listen held
    /// is no silence, and the count starts anew at its end. Infinite when none, unless a facade says
    /// otherwise. From 1 to <see cref="Clocks.LongestTimer"/> milliseconds, rounded to the nearest
    /// whole one; one neither infinite nor in that range, zero among them, is an
    /// <see cref="ArgumentOutOfRangeException"/>.
    /// </summary>
    public TimeSpan? ConnectionInactivityTimeout { get; init; }

    /// <summary>How its sessions are built: on the server's clock, which a clock of their own must be.</summary>
    public SessionManagerOptions? Sessions { get; init; }

    /// <summary>
    /// What its router resolves a request's <see cref="CredentialScheme.Jwt"/> and
    /// <see cref="CredentialScheme.Elsewhere"/> with, on the server's clock; it takes no other when
    /// none (spec 9.2, step 6).
    /// </summary>
    public Credentials? Credentials { get; init; }

    /// <summary>
    /// How the router relays a request that names a destination registered in it. Its
    /// <see cref="RelayOptions.BeforeRoute"/> is <see cref="Server{TData}.RequireCredential"/> when
    /// none: a relay is a door to what is behind it, and admits by default only a credential it
    /// forwards, for its destination to verify. A relay whose requesters log in at it gives one that
    /// checks the destination against the requester's session;
    /// <see cref="Server{TData}.ShareLegBSession"/> lends leg B's session to every requester in a
    /// session of leg A's, at every destination: a choice to write.
    /// </summary>
    public RelayOptions? Relay { get; init; }

    /// <summary>
    /// Whether a command the server asks, unanswered in time, closes the connection it went to —
    /// unless the command's own options say otherwise; none closes nothing.
    /// </summary>
    public bool? CloseOnCommandTimeout { get; init; }

    /// <summary>
    /// What it counts its calls and its notifications into, given to its router (spec/debugging.md
    /// 7.1); none counts nothing.
    /// </summary>
    public MetricsRegistry? MetricsRegistry { get; init; }

    /// <summary>
    /// What its timers run on: its transport's clock when none; another is an
    /// <see cref="ArgumentException"/>.
    /// </summary>
    public TimeProvider? Clock { get; init; }

    /// <summary>Where resolvers run: the thread pool when none.</summary>
    internal TaskScheduler? ResolverScheduler { get; init; }

    /// <summary>The scheduler the router runs on; one of its own when none.</summary>
    internal SerialScheduler? Scheduler { get; init; }
}

/// <summary>
/// A server from its layers, bottom up: the transport, the router built on it, the services built on
/// the router, and the sessions whose tokens the router announces to their connections as they
/// change. A session is made by a request: the resolver of the procedure that opens one stores it,
/// and the others take <see cref="RequireSession"/>, which refuses a call in none that presented no
/// credential with SESSION_REQUIRED, and one that presented a credential with ACCESS_DENIED, both
/// with the detail "the call runs in no session". A request presenting none runs in its
/// connection's session, with its data, and one presenting
/// OPAQUE in that session when it carries its token. A procedure that closes a session deletes it
/// before it answers, so the next answer announces the end. Each
/// message is activity. Past a session's connection timeout, its connection is closed; past its
/// session timeout, the session ends — each subscription of its connection with SESSION_REQUIRED,
/// detail "its connection's session ended" — and the connection stays, its silence counted afresh
/// against the server's own timeout. A listen
/// held over HTTP is no silence: no connection timeout runs while one is, and each counts anew from
/// its end; a session timeout counts messages alone (spec 13.7). A connection that closes takes its
/// session, and a session stored for a connection already closed goes at once.
/// </summary>
/// <typeparam name="TData">What a session keeps.</typeparam>
public sealed class Server<TData> : IBeadServer<TData>
{
    private readonly Lock _gate = new();
    private readonly TimeSpan _connectionInactivityTimeout;
    private readonly TimeProvider _clock;

    // its clock, what a timer throws as it is let go of told on its router's Error
    private readonly TimeProvider _timing;

    // the connections the transport holds: only these keep a session; this server hears of each
    // before its router does, and forgets it first
    private readonly HashSet<string> _connections = [];

    // the connections being closed, so each is asked to close once
    private readonly HashSet<string> _closing = [];

    // the connections with no session, each with the timer that closes it once silent, when one runs
    private readonly Dictionary<string, ITimer?> _idle = [];

    // the listens each connection holds: a second comes before the first it replaces ends
    private readonly Dictionary<string, int> _listens = [];

    // what its dispose gives, kept for a later one; set, it marks the server disposed
    private Task? _disposed;

    // whether its dispose let its sessions' events go
    private volatile bool _isUnfollowed;

    /// <summary>
    /// A server over <paramref name="transport"/>, its layers built in order, all on its transport's
    /// clock: one given that differs, to the server or to its sessions, is an
    /// <see cref="ArgumentException"/>.
    /// </summary>
    public Server(IServerTransport transport, ServerOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(transport);

        Transport = transport;

        // held here rather than refused as the first connection opens, where its timer would throw
        _connectionInactivityTimeout = Clocks.AssertHeld(
            ("a connection's inactivity timeout", nameof(ServerOptions.ConnectionInactivityTimeout)),
            options?.ConnectionInactivityTimeout ?? Timeout.InfiniteTimeSpan);

        _clock = Clocks.Of((options?.Clock, transport.Clock), ("a server", "its transport"));
        _timing = new GuardedClock(_clock, (reason) =>
        {
            ReportListener(reason, null);
        });

        var sessions = options?.Sessions ?? new SessionManagerOptions();

        Sessions = new SessionManager<TData>(sessions with
        {
            Clock = Clocks.Of((sessions.Clock, _clock), ("a server's session manager", "its server")),

            Report = ReportListener,
            React = React,
            Elsewhere = TellElsewhere,
        });
        RequireSession = new BeforeRequest(
            (request) =>
            {
                return request.Session is not null;
            },
            Failure.OfProtocol(ProtocolCode.SessionRequired, AdmissionRefusals.CallInNoSession))
        {
            Name = "requireSession",
        };
        RequireCredential = new BeforeRequest(
            (request) =>
            {
                return request.Header.Credential?.Scheme is CredentialScheme.Jwt or CredentialScheme.Elsewhere;
            },
            Failure.OfProtocol(ProtocolCode.AccessDenied, AdmissionRefusals.RelayAdmitsCredentialsAlone))
        {
            Name = "requireCredential",
        };
        ShareLegBSession = new BeforeRequest(
            (request) =>
            {
                return request.Session is not null || request.Header.Credential?.Scheme is CredentialScheme.Jwt or CredentialScheme.Elsewhere;
            },
            Failure.OfProtocol(ProtocolCode.SessionRequired, AdmissionRefusals.CallInNoSession))
        {
            Name = "shareLegBSession",
        };

        // before the router's own, in the order handlers run: a resolver that stores a session as
        // the router reads the envelope finds its connection open already
        transport.Connection += OnConnection;
        transport.Listen += OnListen;

        // limits that do not hold together refuse the router: the server lets go of its transport
        try
        {
            Router = new RouterServer(
                transport,
                new RouterServerOptions
                {
                    Credentials = options?.Credentials,
                    Limits = options?.Limits,
                    MetricsRegistry = options?.MetricsRegistry,
                    Pacing = options?.Pacing,
                    Intake = options?.Intake,
                    Relay = (options?.Relay ?? new RelayOptions()) with { BeforeRoute = options?.Relay?.BeforeRoute ?? RequireCredential },
                    ResolverScheduler = options?.ResolverScheduler,
                    Scheduler = options?.Scheduler,
                    SessionTokenOf = Sessions.SessionTokenOf,
                    IsHanded = true,
                    EventsToldOf = Sessions.ShortOf,
                    ConnectionSessionOf = (connectionHandle) =>
                    {
                        return Sessions.Get(connectionHandle) is { } session ? new CallSession { Data = session.Data } : null;
                    },
                    SessionOf = (request, _) =>
                    {
                        // in the turn it came: its token read at once with its data, so a session
                        // drawn anew meanwhile never lends its data to another's token
                        var session = SessionOf(request.ConnectionHandle);

                        return ValueTask.FromResult(CallSession.ConnectionSessionOf(
                            request.Header.Credential,
                            session is null ? (null, null) : (session.SessionToken, session.Data)));
                    },
                    Clock = _clock,
                });
        }
        catch
        {
            transport.Connection -= OnConnection;
            transport.Listen -= OnListen;
            Sessions.Dispose();

            throw;
        }

        Services = new ServiceManager(
            Router,
            new ServiceManagerOptions
            {
                CloseConnection = Close,
                Defaults = new RequestDefaults { CloseOnTimeout = options?.CloseOnCommandTimeout },
            });
        Sessions.HasAuthenticated = Router.HasAuthenticated;

        // ! once its router is there: it hands it each message and each close
        transport.Message += OnMessage;
        transport.Close += OnClose;
    }

    /// <summary>Its transport.</summary>
    public IServerTransport Transport { get; }

    /// <summary>What its timers run on, and every layer's: its transport's clock.</summary>
    public TimeProvider Clock
    {
        get
        {
            return _clock;
        }
    }

    /// <summary>Its router.</summary>
    public RouterServer Router { get; }

    /// <summary>Its services.</summary>
    public IServiceManagerServer Services { get; }

    /// <summary>Its sessions.</summary>
    public SessionManager<TData> Sessions { get; }

    /// <summary>
    /// What each layer holds, set against the connections the transport holds — the server's own,
    /// when it counts nothing; one being closed is counted, and stands for no connection until its
    /// close ends.
    /// </summary>
    public async Task<ServerGauges> Gauges()
    {
        var router = await Router.Gauges();
        Gauges own;
        Gauges held;

        lock (_gate)
        {
            own = Bead.Gauges.Of(
                new Dictionary<string, long> { ["closing"] = _closing.Count, ["connections"] = _connections.Count, ["idle"] = _idle.Count, ["listening"] = _listens.Count },
                _connections.Concat(_idle.Keys).Concat(_listens.Keys));
            held = Transport.Gauges() ?? Bead.Gauges.Of(new Dictionary<string, long>(), _connections);
        }

        return new ServerGauges
        {
            Router = LayerGauges.Of(router, held.ConnectionHandles),
            Server = LayerGauges.Of(own, held.ConnectionHandles),
            Sessions = LayerGauges.Of(Sessions.Gauges(), held.ConnectionHandles),
            Transport = LayerGauges.Of(held, held.ConnectionHandles),
        };
    }

    /// <summary>
    /// The verdict on its gauges: a fail for a connection kept that the transport no longer holds, or
    /// an anomaly; a warning for a count near its ceiling. A timer held by a closure — a socket's
    /// heartbeat, its close timeout, a transfer's stall — counts in no gauge.
    /// </summary>
    public async Task<Health> Health()
    {
        return Bead.Health.Of(await Gauges());
    }

    /// <summary>
    /// The admission of a procedure that needs a session: a call in none — its call's session, never
    /// its connection's — is refused with SESSION_REQUIRED, detail "the call runs in no session",
    /// which a call that presented a credential is answered ACCESS_DENIED in place of (spec 9.2,
    /// step 6). A relay's in its place so refuses
    /// every credential it forwards without verifying, which resolves to no session there, and a call
    /// in none that presented none with SESSION_REQUIRED.
    /// </summary>
    public BeforeRequest RequireSession { get; }

    /// <summary>
    /// A relay's admission by default (spec 14.3, step 1): a call whose header presents a
    /// <see cref="CredentialScheme.Jwt"/>, or an <see cref="CredentialScheme.Elsewhere"/> its
    /// transport carried, read from its credential scheme alone unless the relay
    /// <see cref="RelayOptions.Verifies"/> — a credential it forwards, which its destination
    /// verifies. Any other, one that presents none or OPAQUE, in leg A's connection's session or in
    /// none, is refused with ACCESS_DENIED, its detail "a relay admits by default only a credential
    /// it forwards": leg A's session opens nothing at the destination, and a relay that lent leg B's
    /// session to it would lend its own authority (CWE-441).
    /// </summary>
    public BeforeRequest RequireCredential { get; }

    /// <summary>
    /// A relay's admission that lends leg B's session (spec 14.3, step 1, 14.7): a call in any
    /// session of leg A's connection's, whatever its destination, which then runs in leg B's session
    /// there, or one whose header presents a <see cref="CredentialScheme.Jwt"/> or an
    /// <see cref="CredentialScheme.Elsewhere"/>, read from its scheme alone; a call in none that
    /// presented none is refused with SESSION_REQUIRED, detail "the call runs in no session". It
    /// reads no destination: a <see cref="RelayOptions.BeforeRoute"/> that checks the destination against the session is
    /// the one to write.
    /// </summary>
    public BeforeRequest ShareLegBSession { get; }

    /// <summary>
    /// Disposes its router, follows its transport no more and disposes its sessions, then disposes its
    /// transport, or stops it where it has no dispose. A step that fails keeps no other from its end,
    /// and the first failure is what it gives. Where its router was disposed before it, that is what
    /// the router's dispose threw. A later dispose settles with the first and gives its outcome. A
    /// transport that waits for it while a listener is taken off waits on itself. A session's event
    /// that waits behind a listener another thread runs is told once that listener returns, after this
    /// dispose too.
    /// </summary>
    public ValueTask DisposeAsync()
    {
        // ! ahead of the gate, by every dispose: a call made once any of them returned fails unsent
        Router.MarkDisposed();

        var disposing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        lock (_gate)
        {
            if (_disposed is { } shared)
            {
                return new ValueTask(shared);
            }

            _disposed = disposing.Task;
        }

        _ = Disposing(disposing);

        return new ValueTask(disposing.Task);
    }

    // its dispose's body, run once, outside its gate, since no later dispose runs a step again. Its
    // router first, put on its transport last: a close told meanwhile still ends its session here. The
    // router's teardown, posted to its scheduler, has run before the transport is disposed: what it
    // forgot keeps no timer past it
    private async Task Disposing(TaskCompletionSource disposed)
    {
        Exception? failure = null;

        try
        {
            await Steps.AwaitEach([DisposeRouter, Unfollow, UnfollowSessions, ForgetAll, DisposeSessions, WhenRouterDisposed, DisposeTransport]);
        }
        catch (Exception reason)
        {
            failure = reason;
        }

        // ! read last, the router's first dispose over: one made by another threw to its own caller
        failure = Router.DisposeFailure ?? failure;

        if (failure is null)
        {
            disposed.SetResult();
        }
        else
        {
            disposed.SetException(failure);
        }
    }

    private Task Unfollow()
    {
        Steps.RunEach(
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
                Transport.Listen -= OnListen;
            },
            () =>
            {
                Transport.Close -= OnClose;
            });

        return Task.CompletedTask;
    }

    private Task UnfollowSessions()
    {
        _isUnfollowed = true;

        return Task.CompletedTask;
    }

    // the session a call runs in: the one its message came in, whatever ended it since, a listener of
    // its activity say; a message that came in none reads what its turn finds
    private Session<TData>? SessionOf(string connectionHandle)
    {
        if (Router.Taking.Session is Session<TData> session)
        {
            return session;
        }

        var (found, life) = Sessions.Held(connectionHandle);

        Router.Taking = Router.Taking with { Session = found, Life = life };

        return found;
    }

    // what it does of its sessions' events, as each happens, ahead of every listener of it
    private void React(SessionEvent raised, string connectionHandle)
    {
        if (_isUnfollowed)
        {
            return;
        }

        switch (raised)
        {
            case SessionEvent.Created:
                OnSessionCreated(connectionHandle);

                break;
            case SessionEvent.Updated:
                OnSessionStored(connectionHandle);

                break;
            case SessionEvent.Deleted:
                OnSessionDeleted(connectionHandle);

                break;
            case SessionEvent.ConnectionInactivityTimeoutReached:
                OnConnectionInactive(connectionHandle);

                break;
            // a session unused too long ends; its connection stays, to open another
            case SessionEvent.SessionInactivityTimeoutReached:
                Sessions.Delete(connectionHandle);

                break;
            default:
                break;
        }
    }

    // the rest of a connection's events, on the pool; the router is not idle until they are told
    private void TellElsewhere(Action tell)
    {
        Router.Cover(Task.Run(tell));
    }

    private Task ForgetAll()
    {
        lock (_gate)
        {
            foreach (var timer in _idle.Values)
            {
                timer?.Dispose();
            }

            _idle.Clear();
            _listens.Clear();
            _connections.Clear();
            _closing.Clear();
        }

        return Task.CompletedTask;
    }

    private Task DisposeRouter()
    {
        Router.Dispose();

        return Task.CompletedTask;
    }

    private Task DisposeSessions()
    {
        Sessions.Dispose();

        return Task.CompletedTask;
    }

    private Task WhenRouterDisposed()
    {
        return Router.WhenDisposed;
    }

    // a transport's dispose stops it first, so it is asked that alone
    private Task DisposeTransport()
    {
        return Transport is IAsyncDisposable disposable ? disposable.DisposeAsync().AsTask() : Transport.Shutdown();
    }

    // what a listener of the sessions' events threw. ! The router is built after the sessions, so it
    // is read here, as a listener throws, never as they are built
    private void ReportListener(Exception reason, string? connectionHandle)
    {
        Router.Report(reason, connectionHandle);
    }

    private void StopWaiting(string connectionHandle)
    {
        lock (_gate)
        {
            if (_idle.Remove(connectionHandle, out var timer))
            {
                timer?.Dispose();
            }
        }
    }

    // a connection that was never opened or is gone keeps nothing
    private void ForgetConnection(string connectionHandle)
    {
        lock (_gate)
        {
            _connections.Remove(connectionHandle);
            _listens.Remove(connectionHandle);
        }

        StopWaiting(connectionHandle);

        if (Sessions.Get(connectionHandle) is not null)
        {
            Sessions.Delete(connectionHandle);
        }
    }

    // a close that fails is the router's to report; one the transport no longer holds tells no
    // close, so what it left goes now
    private void Close(string connectionHandle)
    {
        lock (_gate)
        {
            if (!_closing.Add(connectionHandle))
            {
                return;
            }
        }

        _ = Closing(connectionHandle);
    }

    private async Task Closing(string connectionHandle)
    {
        try
        {
            if (!await Transport.CloseConnection(connectionHandle))
            {
                ForgetConnection(connectionHandle);
            }
        }
        catch (Exception reason)
        {
            Router.Report(reason, connectionHandle);
        }
        finally
        {
            lock (_gate)
            {
                _closing.Remove(connectionHandle);
            }
        }
    }

    // a connection without a session is closed once silent for the server's own timeout, counted
    // afresh; ! none runs while a listen is held, whose end arms it
    private void Wait(string connectionHandle)
    {
        lock (_gate)
        {
            // ! a turn may have stored a session since this thread found none: its timers bound the
            // connection, and nothing would stop one armed here
            if (_disposed is not null || Sessions.Get(connectionHandle) is not null)
            {
                return;
            }

            var replaced = _idle.GetValueOrDefault(connectionHandle);
            ITimer? armed = null;

            // armed before the one it replaces stops: a refusal leaves that one to bound the silence
            try
            {
                armed = _connectionInactivityTimeout == Timeout.InfiniteTimeSpan || _listens.ContainsKey(connectionHandle)
                    ? null
                    : _timing.CreateTimer(
                        (_) =>
                        {
                            // ! its clock may not have let go of one replaced, forgotten or left by the
                            // dispose: it closes nothing
                            lock (_gate)
                            {
                                if (armed is null || !ReferenceEquals(_idle.GetValueOrDefault(connectionHandle), armed))
                                {
                                    return;
                                }
                            }

                            Close(connectionHandle);
                        },
                        null,
                        _connectionInactivityTimeout,
                        Timeout.InfiniteTimeSpan);
            }
            catch (Exception reason)
            {
                Router.Report(reason, connectionHandle);

                if (replaced is null)
                {
                    CloseLater(connectionHandle);
                }

                return;
            }

            replaced?.Dispose();
            _idle[connectionHandle] = armed;
        }
    }

    // ! closed in a turn of the router's, behind the report and behind the event that met the
    // refusal: a transport may tell its close within the call that asks for it, and the router would
    // keep a connection that is gone. Safe under the gate, since it posts alone
    private void CloseLater(string connectionHandle)
    {
        Router.Post(() =>
        {
            Close(connectionHandle);
        });
    }

    // a session's connection timer, stopped while a listen is held; its session timer runs on
    private void HoldSession(string connectionHandle)
    {
        Sessions.ResetConnectionInactivityTimeout(new Session<TData> { ConnectionHandle = connectionHandle }, Timeout.InfiniteTimeSpan);
    }

    // the end of the last listen held: the connection's silence counts anew from it
    private void Resume(string connectionHandle)
    {
        if (Sessions.Get(connectionHandle) is { } session)
        {
            // the listen stopped its timer: refused another, nothing bounds its silence
            try
            {
                Sessions.ResetConnectionInactivityTimeout(session, session.ConnectionInactivityTimeout ?? Timeout.InfiniteTimeSpan);
            }
            catch (Exception reason)
            {
                Router.Report(reason, connectionHandle);
                CloseLater(connectionHandle);
            }

            return;
        }

        Wait(connectionHandle);
    }

    private void OnConnection(string connectionHandle)
    {
        lock (_gate)
        {
            if (_disposed is not null)
            {
                return;
            }

            _connections.Add(connectionHandle);
        }

        Wait(connectionHandle);
    }

    // each message is activity, whatever the router makes of it; a connection that speaks is open
    private void OnMessage(TransportMessage message, string connectionHandle)
    {
        lock (_gate)
        {
            if (_disposed is not null)
            {
                return;
            }

            _connections.Add(connectionHandle);
        }

        Heard heard = default;
        var isTouched = true;

        // a refusal leaves the session's timers as they were, to bound it: the connection stays
        try
        {
            heard = Sessions.Activity(connectionHandle);
            isTouched = heard.Session is not null;
        }
        catch (Exception reason)
        {
            Router.Report(reason, connectionHandle);
        }

        Take(message, (connectionHandle, heard));

        if (!isTouched)
        {
            Wait(connectionHandle);

            return;
        }

        lock (_gate)
        {
            if (_listens.ContainsKey(connectionHandle))
            {
                HoldSession(connectionHandle);
            }
        }
    }

    // * the message's turn first, then its session's event, told on this thread, the transport's: what
    // a listener calls goes behind what that turn sends, and ahead of what it defers, held until this
    // thread comes back. A listener that another thread runs holds nothing here
    private void Take(TransportMessage message, (string ConnectionHandle, Heard Heard) taken)
    {
        var (connectionHandle, heard) = taken;

        if (heard.Telling is not { } telling)
        {
            Router.Hear(message, (connectionHandle, heard));

            return;
        }

        var held = new Held();

        try
        {
            Router.Hear(message, (connectionHandle, heard with { Held = held }));
        }
        finally
        {
            try
            {
                Sessions.Tell(telling);
            }
            finally
            {
                held.Release();
            }
        }
    }

    // the first listen held stops the connection's timers, and the end of the last arms them afresh;
    // a listen of a connection the server does not hold counts nothing. Under the lock, so a listen
    // that ends and the one taking its place, told on two threads, leave what the count says
    private void OnListen(bool isHeld, string connectionHandle)
    {
        lock (_gate)
        {
            var before = _listens.GetValueOrDefault(connectionHandle);
            var after = before + (isHeld ? 1 : -1);

            if (!_connections.Contains(connectionHandle) || after < 0)
            {
                return;
            }

            if (after == 0)
            {
                _listens.Remove(connectionHandle);
                Resume(connectionHandle);

                return;
            }

            _listens[connectionHandle] = after;

            if (before == 0 && _idle.ContainsKey(connectionHandle))
            {
                Wait(connectionHandle);
            }
            else if (before == 0)
            {
                HoldSession(connectionHandle);
            }
        }
    }

    private void OnClose(bool wasClean, string connectionHandle)
    {
        // its router first: a call that a listener of the session's end makes fails unsent
        Router.HearClose(connectionHandle);
        ForgetConnection(connectionHandle);
    }

    // a session stored once its connection was gone would outlive it; the session's own timers take
    // over from the idle one
    private void OnSessionCreated(string connectionHandle)
    {
        bool isConnected;

        lock (_gate)
        {
            isConnected = _connections.Contains(connectionHandle);

            // ! another thread may have ended the session since it was stored, and told its end first:
            // the server's own timer, which that end armed, is then all that bounds the connection
            if (isConnected && Sessions.Get(connectionHandle) is not null)
            {
                StopWaiting(connectionHandle);
            }
        }

        if (!isConnected)
        {
            Sessions.Delete(connectionHandle);

            return;
        }

        OnSessionStored(connectionHandle);
    }

    // a session stored anew restarts its connection timer, which a listen held keeps stopped
    private void OnSessionStored(string connectionHandle)
    {
        lock (_gate)
        {
            if (_listens.ContainsKey(connectionHandle))
            {
                HoldSession(connectionHandle);
            }
        }
    }

    // a session that ended takes with it what its connection subscribed to — each subscription with
    // SESSION_REQUIRED — and leaves the connection the server's own timeout, counted from the end;
    // the drop goes to the router at once, ahead of the answer of the procedure that ended the
    // session
    private void OnSessionDeleted(string connectionHandle)
    {
        bool isConnected;

        lock (_gate)
        {
            isConnected = _connections.Contains(connectionHandle);
        }

        if (!isConnected)
        {
            return;
        }

        _ = Router.DropSubscriptions(connectionHandle, Failure.OfProtocol(ProtocolCode.SessionRequired, RouterServer.ConnectionSessionEnded));
        Wait(connectionHandle);
    }

    // a connection silent too long is gone: closing it ends its session too. ! One whose listen is
    // held is not silent, whatever armed its timer meanwhile — the listen's end arms it afresh
    private void OnConnectionInactive(string connectionHandle)
    {
        bool isListening;

        lock (_gate)
        {
            isListening = _listens.ContainsKey(connectionHandle);
        }

        if (!isListening)
        {
            Close(connectionHandle);
        }
    }
}
