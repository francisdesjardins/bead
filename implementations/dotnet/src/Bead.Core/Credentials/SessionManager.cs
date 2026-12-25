using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Bead;

/// <summary>
/// A connection's session: its token, which the router announces to the connection, its data, and
/// the two inactivity timeouts that tell the server when to drop it. A record: it is copied, never
/// shared, and its data is best immutable, as the TypeScript side stores a clone.
/// </summary>
/// <typeparam name="TData">What the server keeps about the session.</typeparam>
public sealed record Session<TData>
{
    /// <summary>The connection the session is.</summary>
    public required string ConnectionHandle { get; init; }

    /// <summary>
    /// How long without activity before its connection is closed: from 1 to
    /// <see cref="Clocks.LongestTimer"/> milliseconds, stored rounded to the nearest whole one, or
    /// infinite for never; zero is refused. Left out, or none, it is stored as the manager's default; a
    /// session handed out always holds one.
    /// </summary>
    public TimeSpan? ConnectionInactivityTimeout { get; init; }

    /// <summary>What the server keeps about the session.</summary>
    public TData? Data { get; init; }

    /// <summary>When its connection last spoke, on its manager's clock.</summary>
    public DateTimeOffset LastActivity { get; init; }

    /// <summary>As <see cref="ConnectionInactivityTimeout"/>, before the session ends.</summary>
    public TimeSpan? SessionInactivityTimeout { get; init; }

    /// <summary>What the router announces to the connection; none until <c>Set</c> draws one.</summary>
    public SessionToken? SessionToken { get; init; }

    // every member as the compiler writes it, but the token, of which whether one was drawn
    private bool PrintMembers(StringBuilder builder)
    {
        // ! a credential's own string reaches no log, no exception's message and no debugger (spec
        // 15.1): whether there is one, alone
        builder.Append(CultureInfo.CurrentCulture, $"ConnectionHandle = {ConnectionHandle}, ConnectionInactivityTimeout = {ConnectionInactivityTimeout}, Data = {Data}, ");
        builder.Append(CultureInfo.CurrentCulture, $"LastActivity = {LastActivity}, SessionInactivityTimeout = {SessionInactivityTimeout}, SessionToken = ");
        builder.Append(SessionToken is null ? "none" : "drawn");

        return true;
    }
}

/// <summary>
/// A change of a session, as one of its manager's events carries it whole: the session as it is
/// now, the value it holds now, and the one it held, as a storage event carries a key's new and old
/// values.
/// </summary>
/// <typeparam name="TData">What the server keeps about the session.</typeparam>
/// <typeparam name="TValue">What changed: its data, an instant or a timeout.</typeparam>
public sealed record SessionChange<TData, TValue>
{
    /// <summary>The session, as it is now.</summary>
    public required Session<TData> Session { get; init; }

    /// <summary>The value it holds now.</summary>
    public required TValue NewValue { get; init; }

    /// <summary>The value it held.</summary>
    public required TValue OldValue { get; init; }
}

/// <summary>How a session manager is built.</summary>
public sealed record SessionManagerOptions
{
    /// <summary>
    /// The connection timeout a session set with none takes: infinite, never, when none is given —
    /// the application gives its own. One that authenticates takes OWASP ASVS 4.0.3 V3.3.2's: 30
    /// minutes of inactivity at level 2, 15 at level 3. From 1 to <see cref="Clocks.LongestTimer"/>
    /// milliseconds, rounded to the nearest whole one, or infinite for never; any other, zero among
    /// them, is an <see cref="ArgumentOutOfRangeException"/> as the manager is built.
    /// </summary>
    public TimeSpan ConnectionInactivityTimeout { get; init; } = Timeout.InfiniteTimeSpan;

    /// <summary>As <see cref="ConnectionInactivityTimeout"/>, for the session timeout: infinite when none is given.</summary>
    public TimeSpan SessionInactivityTimeout { get; init; } = Timeout.InfiniteTimeSpan;

    /// <summary>
    /// What its timers run on; the system's clock when none. A server's session manager runs on its
    /// server's clock, and one given that differs is an <see cref="ArgumentException"/>.
    /// </summary>
    public TimeProvider? Clock { get; init; }

    /// <summary>
    /// Whether a session's data and another are alike, so storing one changes nothing: the TypeScript
    /// side compares them by their structure, this side by the data's own <c>Equals</c> when none is
    /// given — a record's, by its values; a list's, by reference.
    /// </summary>
    public System.Collections.IEqualityComparer? DataComparer { get; init; }

    /// <summary>What fills a token's bytes as it is drawn: a cryptographic source when none, a test's own to draw what it says.</summary>
    internal Action<Span<byte>>? Fill { get; init; }

    /// <summary>
    /// What a listener of the manager's events throws is given to, with the session's connection: a
    /// server's router; none for a manager no server holds, where it is unseen.
    /// </summary>
    internal Action<Exception, string?>? Report { get; init; }
}

/// <summary>
/// The sessions of a server, by connection: each one's token, its data, and its two inactivity
/// timers. Called from any thread — a resolver, a timer — it holds one lock, and raises its events
/// once it let go of it, so a handler may call it back. A listener that throws changes nothing: the
/// listeners after it are told, the call or the timer goes on, and the router's <c>Error</c> tells
/// it, with the session's connection. With no server it is unseen.
/// </summary>
/// <typeparam name="TData">What the server keeps about a session.</typeparam>
public sealed class SessionManager<TData> : IDisposable
{
    private readonly Lock _gate = new();
    private readonly TimeSpan _connectionTimeoutDefault;
    private readonly TimeSpan _sessionTimeoutDefault;
    private readonly TimeProvider _clock;
    private readonly TimeProvider _timing;
    private readonly Action<Span<byte>> _fill;
    private readonly System.Collections.IEqualityComparer? _dataComparer;
    private readonly ListenerGuard _listeners;

    // by token, so a draw or a check costs nothing, and by connection through the token each holds
    private readonly Dictionary<SessionToken, StoredSession> _sessions = [];
    private readonly Dictionary<string, SessionToken> _tokens = [];
    private readonly Dictionary<string, (ITimer? Connection, ITimer? Session)> _timers = [];
    private bool _isDisposed;

    /// <summary>
    /// A session manager, its default timeouts held: one neither infinite nor from 1 to
    /// <see cref="Clocks.LongestTimer"/> milliseconds, zero among them, is an
    /// <see cref="ArgumentOutOfRangeException"/>.
    /// </summary>
    public SessionManager(SessionManagerOptions? options = null)
    {
        _connectionTimeoutDefault = Clocks.AssertHeld(
            (nameof(SessionManagerOptions.ConnectionInactivityTimeout), nameof(SessionManagerOptions.ConnectionInactivityTimeout)),
            options?.ConnectionInactivityTimeout ?? Timeout.InfiniteTimeSpan);
        _sessionTimeoutDefault = Clocks.AssertHeld(
            (nameof(SessionManagerOptions.SessionInactivityTimeout), nameof(SessionManagerOptions.SessionInactivityTimeout)),
            options?.SessionInactivityTimeout ?? Timeout.InfiniteTimeSpan);
#pragma warning disable RS0030 // the clock given defaults to the platform's, read where the stack starts
        _clock = options?.Clock ?? TimeProvider.System;
#pragma warning restore RS0030
        _fill = options?.Fill ?? RandomNumberGenerator.Fill;
        _dataComparer = options?.DataComparer;

        var report = options?.Report;

        _timing = new GuardedClock(_clock, (reason) =>
        {
            report?.Invoke(reason, null);
        });

        _listeners = new ListenerGuard((reason, connectionHandle) =>
        {
            report?.Invoke(reason, connectionHandle);
        });
    }

    /// <summary>What its timers run on, and its sessions' activity is read from.</summary>
    public TimeProvider Clock
    {
        get
        {
            return _clock;
        }
    }

    /// <summary>
    /// A session stored for a connection that had none.
    /// A listener that throws changes nothing, as <see cref="SessionManager{TData}"/> says.
    /// </summary>
    public event Action<Session<TData>>? Created;

    /// <summary>
    /// A session stored anew, different from the one it replaced.
    /// A listener that throws changes nothing, as <see cref="SessionManager{TData}"/> says.
    /// </summary>
    public event Action<Session<TData>>? Updated;

    /// <summary>
    /// A session forgotten.
    /// A listener that throws changes nothing, as <see cref="SessionManager{TData}"/> says.
    /// </summary>
    /// <remarks>
    /// Under a server, a message's or a close's is told on the transport's thread, ahead of the turn
    /// that takes it, so a call a listener makes goes ahead of what that message is answered with. A
    /// listener that blocks there holds its connection, and in memory every connection of its
    /// transport, and one that waits for an answer that connection would bring does not get it: await
    /// the call instead.
    /// </remarks>
    public event Action<Session<TData>>? Deleted;

    /// <summary>
    /// A session's data changed: one change, its session, its new data and its old.
    /// A listener that throws changes nothing, as <see cref="SessionManager{TData}"/> says.
    /// </summary>
    public event Action<SessionChange<TData, TData?>>? DataChanged;

    /// <summary>
    /// A session's connection timeout changed: one change, its session, its new timeout and its old.
    /// A listener that throws changes nothing, as <see cref="SessionManager{TData}"/> says.
    /// </summary>
    public event Action<SessionChange<TData, TimeSpan>>? ConnectionInactivityTimeoutChanged;

    /// <summary>
    /// A session's activity moved to a later millisecond: one change, its session, its new instant and
    /// its old.
    /// A listener that throws changes nothing, as <see cref="SessionManager{TData}"/> says.
    /// </summary>
    /// <remarks>
    /// Under a server, a message's or a close's is told on the transport's thread, ahead of the turn
    /// that takes it, so a call a listener makes goes ahead of what that message is answered with. A
    /// listener that blocks there holds its connection, and in memory every connection of its
    /// transport, and one that waits for an answer that connection would bring does not get it: await
    /// the call instead.
    /// </remarks>
    public event Action<SessionChange<TData, DateTimeOffset>>? LastActivityChanged;

    /// <summary>
    /// A session's session timeout changed: one change, its session, its new timeout and its old.
    /// A listener that throws changes nothing, as <see cref="SessionManager{TData}"/> says.
    /// </summary>
    public event Action<SessionChange<TData, TimeSpan>>? SessionInactivityTimeoutChanged;

    /// <summary>
    /// A session's connection went silent past its connection timeout.
    /// A listener that throws changes nothing, as <see cref="SessionManager{TData}"/> says.
    /// </summary>
    public event Action<Session<TData>>? ConnectionInactivityTimeoutReached;

    /// <summary>
    /// A session went unused past its session timeout.
    /// A listener that throws changes nothing, as <see cref="SessionManager{TData}"/> says.
    /// </summary>
    public event Action<Session<TData>>? SessionInactivityTimeoutReached;

    /// <summary>The connections that hold a session.</summary>
    public IReadOnlyList<string> ConnectionHandles()
    {
        lock (_gate)
        {
            return [.. _tokens.Keys];
        }
    }

    /// <summary>
    /// A new session for a connection, not stored: its timeouts infinite, no data, and no token
    /// until <c>Set</c>.
    /// </summary>
    public Session<TData> Create(string connectionHandle)
    {
        return new Session<TData>
        {
            ConnectionHandle = connectionHandle,
            ConnectionInactivityTimeout = Timeout.InfiniteTimeSpan,
            LastActivity = _clock.GetUtcNow(),
            SessionInactivityTimeout = Timeout.InfiniteTimeSpan,
        };
    }

    /// <summary>Forgets a session and stops its timers; false when there was none.</summary>
    public bool Delete(string connectionHandle)
    {
        Session<TData>? deleted;

        lock (_gate)
        {
            if (StoredOf(connectionHandle) is not { } stored)
            {
                return false;
            }

            deleted = stored.Value;
            _tokens.Remove(connectionHandle);
            _sessions.Remove(stored.Token);
            StopTimers(connectionHandle);
            _timers.Remove(connectionHandle);
        }

        _listeners.TellAbout(Deleted, (deleted, connectionHandle));

        return true;
    }

    /// <summary>The session of a connection; none when it has none.</summary>
    public Session<TData>? Get(string connectionHandle)
    {
        lock (_gate)
        {
            return StoredOf(connectionHandle)?.Value;
        }
    }

    /// <summary>Every session.</summary>
    public IReadOnlyList<Session<TData>> GetAll()
    {
        lock (_gate)
        {
            return [.. _sessions.Values.Select((session) =>
            {
                return session.Value;
            })];
        }
    }

    /// <summary>The session of a connection, stored first when it has none.</summary>
    public Session<TData> GetOrElseSet(string connectionHandle)
    {
        return Get(connectionHandle) ?? Set(Create(connectionHandle));
    }

    /// <summary>
    /// What it holds: its sessions, and the connections that keep a timer. Its timers are its own,
    /// where the TypeScript side's are public, so none can outlive its session: no anomaly to tell.
    /// </summary>
    public Gauges Gauges()
    {
        lock (_gate)
        {
            return Bead.Gauges.Merge(
            [
                Bead.Gauges.Of(new Dictionary<string, long> { ["sessions"] = _sessions.Count }, _tokens.Keys),
                Bead.Gauges.Of(new Dictionary<string, long> { ["timedConnections"] = _timers.Count }, _timers.Keys),
            ]);
        }
    }

    /// <summary>Whether a connection holds a session.</summary>
    public bool Has(string connectionHandle)
    {
        lock (_gate)
        {
            return _tokens.ContainsKey(connectionHandle);
        }
    }

    /// <summary>The token of a connection's session, which the router announces; none for none.</summary>
    public SessionToken? SessionTokenOf(string connectionHandle)
    {
        lock (_gate)
        {
            return _tokens.TryGetValue(connectionHandle, out var token) ? token : null;
        }
    }

    /// <summary>
    /// Restarts the connection timer of a stored session: <see cref="ConnectionInactivityTimeoutReached"/>
    /// in <paramref name="timeout"/>, rounded to the nearest whole millisecond. Infinite only stops it;
    /// one neither infinite nor from 1 to <see cref="Clocks.LongestTimer"/>, zero among them, is an
    /// <see cref="ArgumentOutOfRangeException"/>, and the timer is left as it was. A connection with no
    /// session arms nothing.
    /// </summary>
    public void ResetConnectionInactivityTimeout(Session<TData> session, TimeSpan timeout)
    {
        ArgumentNullException.ThrowIfNull(session);

        var held = Clocks.AssertHeld(("a connection inactivity timeout", nameof(timeout)), timeout);

        lock (_gate)
        {
            if (_tokens.ContainsKey(session.ConnectionHandle))
            {
                ArmConnectionTimer(session.ConnectionHandle, held);
            }
        }
    }

    /// <summary>As <see cref="ResetConnectionInactivityTimeout"/>, for the session timer.</summary>
    public void ResetSessionInactivityTimeout(Session<TData> session, TimeSpan timeout)
    {
        ArgumentNullException.ThrowIfNull(session);

        var held = Clocks.AssertHeld(("a session inactivity timeout", nameof(timeout)), timeout);

        lock (_gate)
        {
            if (_tokens.ContainsKey(session.ConnectionHandle))
            {
                ArmSessionTimer(session.ConnectionHandle, held);
            }
        }
    }

    /// <summary>
    /// Stores a session, and gives it as stored. One without a token draws one — a new session, its
    /// timers started over, even over a session the connection held; one with a token keeps it,
    /// which must be no other connection's. A timeout is stored rounded to the nearest whole
    /// millisecond, and none takes the default; one neither infinite nor from 1 to
    /// <see cref="Clocks.LongestTimer"/>, zero among them, is an
    /// <see cref="ArgumentOutOfRangeException"/>. Once disposed, a
    /// <see cref="DisconnectException"/>: a resolver that finishes once its server is gone has
    /// nowhere left to store a session.
    /// </summary>
    public Session<TData> Set(Session<TData> session)
    {
        ArgumentNullException.ThrowIfNull(session);

        Session<TData> next;
        Action? raise = null;

        lock (_gate)
        {
            if (_isDisposed)
            {
                throw new DisconnectException("the sessions were disposed");
            }

            var connectionHandle = session.ConnectionHandle;
            var stored = StoredOf(connectionHandle);
            var isNew = session.SessionToken is null;

            // everything that can throw runs before anything is stored
            if (session.SessionToken is { } given)
            {
                if (given.IsDefault)
                {
                    throw new ArgumentException("a session token is 16 bytes, not all zero", nameof(session));
                }

                if (_sessions.TryGetValue(given, out var holder) && holder.Value.ConnectionHandle != connectionHandle)
                {
                    throw new ArgumentException("this session token belongs to another connection", nameof(session));
                }
            }

            var connectionTimeout = Resolve((session.ConnectionInactivityTimeout, _connectionTimeoutDefault), nameof(Session<TData>.ConnectionInactivityTimeout));
            var sessionTimeout = Resolve((session.SessionInactivityTimeout, _sessionTimeoutDefault), nameof(Session<TData>.SessionInactivityTimeout));

            var token = session.SessionToken ?? Draw();
            next = session with
            {
                ConnectionInactivityTimeout = connectionTimeout,
                SessionInactivityTimeout = sessionTimeout,
                SessionToken = token,
            };

            // the timers follow what is stored: a new session starts over, a timeout that changed
            // restarts its own; each is armed before the commit, so a clock that refuses one leaves
            // nothing stored, and the one armed before it stopped
            var isConnectionArmed = isNew || stored?.ConnectionInactivityTimeout != connectionTimeout;
            var isSessionArmed = isNew || stored?.SessionInactivityTimeout != sessionTimeout;
            var connectionTimer = isConnectionArmed ? ArmOf(connectionHandle, (connectionTimeout, true)) : null;
            ITimer? sessionTimer;

            try
            {
                sessionTimer = isSessionArmed ? ArmOf(connectionHandle, (sessionTimeout, false)) : null;
            }
            catch
            {
                connectionTimer?.Dispose();

                throw;
            }

            if (stored is not null)
            {
                _sessions.Remove(stored.Token);
            }

            // ! a holder of its own, never the one replaced, which is compared below
            _sessions[token] = new StoredSession(token)
            {
                Value = next,
                ConnectionInactivityTimeout = connectionTimeout,
                SessionInactivityTimeout = sessionTimeout,
            };
            _tokens[connectionHandle] = token;

            if (isNew)
            {
                StopTimers(connectionHandle);
            }

            // ! placed by whether each was armed, not by whether it is null: an infinite timeout
            // arms none, and still stops the timer it replaces
            if (isConnectionArmed)
            {
                PlaceConnectionTimer(connectionHandle, connectionTimer);
            }

            if (isSessionArmed)
            {
                PlaceSessionTimer(connectionHandle, sessionTimer);
            }

            var created = next;

            if (stored is null)
            {
                raise = () =>
                {
                    _listeners.TellAbout(Created, (created, connectionHandle));
                };
            }
            else if (!IsAlike(stored.Value, next))
            {
                raise = () =>
                {
                    _listeners.TellAbout(Updated, (created, connectionHandle));
                };
            }
        }

        raise?.Invoke();

        return next;
    }

    /// <summary>
    /// As <see cref="UpdateLastActivity"/>, by connection, for every message; whether it holds a
    /// session.
    /// </summary>
    public bool Touch(string connectionHandle)
    {
        return Stamp(connectionHandle) is not null;
    }

    /// <summary>Stores a session's data; raises <see cref="DataChanged"/> when it is not equal to the last.</summary>
    public Session<TData>? UpdateData(Session<TData> session)
    {
        ArgumentNullException.ThrowIfNull(session);

        Session<TData> updated;
        TData? old;

        lock (_gate)
        {
            if (StoredOf(session.ConnectionHandle) is not { } stored)
            {
                return null;
            }

            old = stored.Value.Data;
            updated = stored.Value with { Data = session.Data };
            stored.Value = updated;

            if (IsAlike(old, updated.Data))
            {
                return updated;
            }
        }

        if (DataChanged is { } listeners)
        {
            _listeners.TellAbout(listeners, (new SessionChange<TData, TData?> { Session = updated, NewValue = updated.Data, OldValue = old }, updated.ConnectionHandle));
        }

        return updated;
    }

    /// <summary>
    /// Stores a session's connection timeout, rounded to the nearest whole millisecond — the default
    /// for none — restarting its timer and raising <see cref="ConnectionInactivityTimeoutChanged"/>
    /// when it changed; the same timeout restarts nothing, since activity is what does. One neither
    /// infinite nor from 1 to <see cref="Clocks.LongestTimer"/>, zero among them, is an
    /// <see cref="ArgumentOutOfRangeException"/>.
    /// </summary>
    public Session<TData>? UpdateConnectionInactivityTimeout(Session<TData> session)
    {
        ArgumentNullException.ThrowIfNull(session);

        Session<TData> updated;
        TimeSpan held;
        TimeSpan old;

        lock (_gate)
        {
            if (StoredOf(session.ConnectionHandle) is not { } stored)
            {
                return null;
            }

            held = Resolve((session.ConnectionInactivityTimeout, _connectionTimeoutDefault), nameof(Session<TData>.ConnectionInactivityTimeout));
            old = stored.ConnectionInactivityTimeout;
            updated = stored.Value with { ConnectionInactivityTimeout = held };

            if (held == old)
            {
                stored.Value = updated;

                return updated;
            }

            // armed before it is stored: a clock that refuses it leaves the timeout and its timer
            var armed = ArmOf(session.ConnectionHandle, (held, true));

            stored.Value = updated;
            stored.ConnectionInactivityTimeout = held;
            PlaceConnectionTimer(session.ConnectionHandle, armed);
        }

        if (ConnectionInactivityTimeoutChanged is { } listeners)
        {
            _listeners.TellAbout(listeners, (new SessionChange<TData, TimeSpan> { Session = updated, NewValue = held, OldValue = old }, updated.ConnectionHandle));
        }

        return updated;
    }

    /// <summary>
    /// Stamps a session's activity now, on its clock, and starts both its timers anew; raises
    /// <see cref="LastActivityChanged"/> when its last activity moved to a later millisecond.
    /// </summary>
    public Session<TData>? UpdateLastActivity(Session<TData> session)
    {
        ArgumentNullException.ThrowIfNull(session);

        return Stamp(session.ConnectionHandle);
    }

    /// <summary>As <see cref="UpdateConnectionInactivityTimeout"/>, for the session timeout.</summary>
    public Session<TData>? UpdateSessionInactivityTimeout(Session<TData> session)
    {
        ArgumentNullException.ThrowIfNull(session);

        Session<TData> updated;
        TimeSpan held;
        TimeSpan old;

        lock (_gate)
        {
            if (StoredOf(session.ConnectionHandle) is not { } stored)
            {
                return null;
            }

            held = Resolve((session.SessionInactivityTimeout, _sessionTimeoutDefault), nameof(Session<TData>.SessionInactivityTimeout));
            old = stored.SessionInactivityTimeout;
            updated = stored.Value with { SessionInactivityTimeout = held };

            if (held == old)
            {
                stored.Value = updated;

                return updated;
            }

            // armed before it is stored: a clock that refuses it leaves the timeout and its timer
            var armed = ArmOf(session.ConnectionHandle, (held, false));

            stored.Value = updated;
            stored.SessionInactivityTimeout = held;
            PlaceSessionTimer(session.ConnectionHandle, armed);
        }

        if (SessionInactivityTimeoutChanged is { } listeners)
        {
            _listeners.TellAbout(listeners, (new SessionChange<TData, TimeSpan> { Session = updated, NewValue = held, OldValue = old }, updated.ConnectionHandle));
        }

        return updated;
    }

    /// <summary>Stops every timer and forgets every session; a session set after is a <see cref="DisconnectException"/>.</summary>
    public void Dispose()
    {
        lock (_gate)
        {
            _isDisposed = true;

            foreach (var connectionHandle in _timers.Keys.ToList())
            {
                StopTimers(connectionHandle);
            }

            _timers.Clear();
            _sessions.Clear();
            _tokens.Clear();
        }
    }

    // whether two data are alike, by the comparer given or by their own Equals
    private bool IsAlike(TData? data, TData? other)
    {
        return _dataComparer?.Equals(data, other) ?? EqualityComparer<TData?>.Default.Equals(data, other);
    }

    // whether two sessions are alike: their data by IsAlike, all else by its value
    private bool IsAlike(Session<TData> session, Session<TData> other)
    {
        return session with { Data = default } == other with { Data = default } && IsAlike(session.Data, other.Data);
    }

    // an inactivity timeout as stored, under the session's option it names: held, or the default for
    // none
    private static TimeSpan Resolve((TimeSpan? Given, TimeSpan Fallback) timeout, string option)
    {
        return timeout.Given is { } given ? Clocks.AssertHeld(("an inactivity timeout", option), given) : timeout.Fallback;
    }

    // 16 bytes from its fill — a cryptographic source unless a test gives its own — drawn again when
    // all zero or held by another session
    private SessionToken Draw()
    {
        Span<byte> bytes = stackalloc byte[SessionToken.Bytes];

        while (true)
        {
            _fill(bytes);

            if (bytes.ContainsAnyExcept((byte)0) && !_sessions.ContainsKey(SessionToken.FromBytes(bytes)))
            {
                return SessionToken.FromBytes(bytes);
            }
        }
    }

    private StoredSession? StoredOf(string connectionHandle)
    {
        return _tokens.TryGetValue(connectionHandle, out var token) ? _sessions[token] : null;
    }

    // activity now: both timers start anew, even within the same millisecond, and the change is
    // said once a millisecond, as activity comes with every message
    private Session<TData>? Stamp(string connectionHandle)
    {
        Session<TData> stamped;
        DateTimeOffset old;

        lock (_gate)
        {
            if (StoredOf(connectionHandle) is not { } stored)
            {
                return null;
            }

            old = stored.Value.LastActivity;
            stamped = stored.Value with { LastActivity = _clock.GetUtcNow() };
            stored.Value = stamped;
            ArmConnectionTimer(connectionHandle, stored.ConnectionInactivityTimeout);
            ArmSessionTimer(connectionHandle, stored.SessionInactivityTimeout);

            if (stamped.LastActivity.ToUnixTimeMilliseconds() == old.ToUnixTimeMilliseconds())
            {
                return stamped;
            }
        }

        if (LastActivityChanged is { } listeners)
        {
            _listeners.TellAbout(listeners, (new SessionChange<TData, DateTimeOffset> { Session = stamped, NewValue = stamped.LastActivity, OldValue = old }, connectionHandle));
        }

        return stamped;
    }

    private void StopTimers(string connectionHandle)
    {
        if (_timers.TryGetValue(connectionHandle, out var timers))
        {
            timers.Connection?.Dispose();
            timers.Session?.Dispose();
            _timers[connectionHandle] = (null, null);
        }
    }

    // the successor armed first, then swapped in: a clock that refuses it leaves the live one
    private void ArmConnectionTimer(string connectionHandle, TimeSpan timeout)
    {
        PlaceConnectionTimer(connectionHandle, ArmOf(connectionHandle, (timeout, true)));
    }

    private void ArmSessionTimer(string connectionHandle, TimeSpan timeout)
    {
        PlaceSessionTimer(connectionHandle, ArmOf(connectionHandle, (timeout, false)));
    }

    // a connection timer armed already, in place of the one it replaces, which stops
    private void PlaceConnectionTimer(string connectionHandle, ITimer? armed)
    {
        var (connection, session) = _timers.GetValueOrDefault(connectionHandle);

        connection?.Dispose();
        _timers[connectionHandle] = (armed, session);
    }

    private void PlaceSessionTimer(string connectionHandle, ITimer? armed)
    {
        var (connection, session) = _timers.GetValueOrDefault(connectionHandle);

        session?.Dispose();
        _timers[connectionHandle] = (connection, armed);
    }

    // a timer that fires the session as it is then, not as it was when the timer was set; its
    // callers hold that the connection has a session, or is given one once it is armed, and arm it
    // under the gate. One that a touch replaced, or a stop stopped, as it fired reaches nothing
    // (spec 13.7)
    private ITimer? ArmOf(string connectionHandle, (TimeSpan Timeout, bool IsConnection) timer)
    {
        if (timer.Timeout == Timeout.InfiniteTimeSpan)
        {
            return null;
        }

        ITimer? armed = null;

        armed = _timing.CreateTimer(
            (_) =>
            {
                Session<TData>? reached;

                lock (_gate)
                {
                    var (connection, session) = _timers.GetValueOrDefault(connectionHandle);

                    // ! read under the gate it was armed and placed under, so it is the timer its
                    // connection holds, or one replaced already
                    if (armed is null || !ReferenceEquals(timer.IsConnection ? connection : session, armed))
                    {
                        return;
                    }

                    reached = StoredOf(connectionHandle)?.Value;
                }

                if (reached is null)
                {
                    return;
                }

                if (timer.IsConnection)
                {
                    _listeners.TellAbout(ConnectionInactivityTimeoutReached, (reached, connectionHandle));
                }
                else
                {
                    _listeners.TellAbout(SessionInactivityTimeoutReached, (reached, connectionHandle));
                }
            },
            null,
            timer.Timeout,
            Timeout.InfiniteTimeSpan);

        return armed;
    }

    // a session held, its token and its timeouts resolved: read and changed under the gate alone, in
    // its place, as a message stamps it
    private sealed class StoredSession(SessionToken token)
    {
        public SessionToken Token { get; } = token;

        public required Session<TData> Value { get; set; }

        public required TimeSpan ConnectionInactivityTimeout { get; set; }

        public required TimeSpan SessionInactivityTimeout { get; set; }
    }
}
