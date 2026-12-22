using System.Globalization;

namespace Bead;

/// <summary>
/// A connect's refusal (spec 15.18), named as section 15.6 names a refusal: the REFUSE's status and
/// reason, and a 426's layouts its server reads; or <c>no-subscriber</c>, its broker saying no
/// participant serves the name.
/// </summary>
public sealed record BrokerRefusal
{
    /// <summary>The reason a broker that says nothing serves the name gives.</summary>
    public const string NoSubscriber = "no-subscriber";

    /// <summary><c>malformed</c>, <c>layout-refused</c>, <c>busy</c>, or <see cref="NoSubscriber"/>.</summary>
    public required string Reason { get; init; }

    /// <summary>The REFUSE's status: 400, 426 or 503; none for <see cref="NoSubscriber"/>.</summary>
    public int? Status { get; init; }

    /// <summary>The layouts a 426 names, those its server reads; none for any other.</summary>
    public IReadOnlyList<int>? Layouts { get; init; }
}

/// <summary>
/// A connect its server refused, or whose name no participant serves (spec 15.18), as the
/// TypeScript side's <c>BrokerRefusedError</c>: the <see cref="Exception.InnerException"/> of the
/// <see cref="ConnectException"/> the connect fails with.
/// </summary>
public sealed class BrokerRefusedException : Exception
{
    /// <summary>A connect refused as <paramref name="refusal"/> says.</summary>
    public BrokerRefusedException(BrokerRefusal refusal)
        : base(MessageOf(refusal))
    {
        Refusal = refusal;
    }

    /// <summary>What refused it.</summary>
    public BrokerRefusal Refusal { get; }

    /// <summary>A connect's failure, its refusal the inner exception (spec 15.18).</summary>
    internal static ConnectException ConnectOf(BrokerRefusal refusal)
    {
        var refused = new BrokerRefusedException(refusal);

        return new ConnectException(refused.Message, refused);
    }

    private static string MessageOf(BrokerRefusal refusal)
    {
        ArgumentNullException.ThrowIfNull(refusal);

        return refusal.Status is { } status
            ? string.Create(CultureInfo.InvariantCulture, $"the server refused the connection: {status} {refusal.Reason}")
            : $"no participant serves the name: {refusal.Reason}";
    }
}

/// <summary>How a broker's client transport is built.</summary>
public sealed record BrokerTransportClientOptions
{
    /// <summary>
    /// What may wait for its broker on its connection (spec 15.23), past which the connection is
    /// lost, a CLOSE of 4000; what a peer keeping every rule can be owed under the router's limits
    /// unless told.
    /// </summary>
    public long? MaximumUnsentBytes { get; init; }
}

/// <summary>Where a broker's client connects — a server's name — and how long it waits.</summary>
public sealed record BrokerTransportClientConnectOptions
{
    /// <summary>The server's name its OPEN goes to, a token (spec 15.16).</summary>
    public required string Server { get; init; }

    /// <summary>
    /// How long the connect may take before it throws a <see cref="TimeoutException"/>, a link down
    /// waited for among it (spec 15.15): 10 seconds unless told; from 1 to
    /// <see cref="Clocks.LongestTimer"/> milliseconds, rounded to the nearest whole one, or
    /// <see cref="System.Threading.Timeout.InfiniteTimeSpan"/>, which never times out; zero is refused.
    /// </summary>
    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>
    /// What gives the connect up: one cancelled already refuses it before anything moves, one
    /// cancelled after ends it Closed, each an <see cref="OperationCanceledException"/>. Its own
    /// connect's alone: a reconnection replays the rest of these options, never this token.
    /// </summary>
    public CancellationToken CancellationToken { get; init; }
}

/// <summary>
/// A client's transport over a broker's participant (spec 15.18): one connection at a time, opened
/// by an OPEN to a server's name, its sequence 1, naming its half, its participant's id,
/// incarnation and receive bound; it takes the first ACCEPT naming its half, its connection then
/// named by both halves, and sends at once a PING of sequence 2 naming them, the third leg; it
/// resets any other ACCEPT naming its half, of a second acceptor or once its connect ended. It
/// carries the credential a request presents beside it, any field value, on the first part of its
/// DATA, and takes none from its server, closing with 1002 a connection whose server's DATA carries
/// one (spec 15.22). It is secure while its own leg and its server's are, as its ACCEPT said.
/// Paused by its router, whole, a pause that outlasts its connection, its participant holds what
/// comes on it, in order, to <c>maximumHeldEnvelopeBytes</c>, and never pauses its link (spec
/// 15.12, 15.23).
/// </summary>
public sealed class BrokerTransportClient : IClientTransport, IBrokerConnectionOwner
{
    private readonly BrokerParticipant _participant;
    private readonly long _maximumUnsentBytes;
    private readonly ListenerGuard _listeners;
    // * its dispose, final: a connect or a reconnect after it refused (spec 15.15)
    private readonly TransportClientLife _life = new();
    private readonly Lock _gate = new();
    private volatile ReadyState _readyState = ReadyState.Uninitialized;
    // the options of the last connect its guard let through, which a reconnection connects with
    private BrokerTransportClientConnectOptions? _lastConnectOptions;
    // what a dispose cancels the connect under way by
    private CancellationTokenSource? _connecting;
    // the open connection; one this side let go of is none, and its end tells nothing
    private BrokerConnection? _connection;
    // the connection its connect returned open last, held or let go, whose refusals it tells
    private BrokerConnection? _lastOpened;
    // what came on it before its connect returned, told once it has, in order; touched in its
    // participant's turn alone
    private List<TransportMessage>? _early;
    // what ended its connection while its connect was under way, the connect's failure built
    // already; touched in its participant's turn alone
    private ConnectException? _endedAsItOpened;
    private Action? _reconnect;
    // * paused whole by its router, a pause outlasting its connection: its participant holds what
    // comes on the connection, never its link (spec 15.12, 15.23)
    private volatile bool _isPaused;

    internal BrokerTransportClient(BrokerParticipant participant, BrokerTransportClientOptions? options)
    {
        ServerBounds.AssertCount((nameof(BrokerTransportClientOptions.MaximumUnsentBytes), options?.MaximumUnsentBytes ?? 1));

        _participant = participant;
        _maximumUnsentBytes = options?.MaximumUnsentBytes ?? ServerBounds.UnsentBytesOf(RouterLimits.Default);
        _listeners = new ListenerGuard((reason, _) =>
        {
            ListenerGuard.TellError(Error, reason);
        });
    }

    /// <inheritdoc/>
    public event Action<TransportMessage>? Message;

    /// <summary>
    /// The connection closed: clean when its server closed it with 1000, or this side's close was
    /// told so; quick only as this side's close was told, a connection dropped — a RESET, its server
    /// gone, its link lost — telling it unclean and not quick, as a dropped socket. A connection its
    /// connect never returned, a dispose lets go of, or a reconnection replaces, tells none.
    /// </summary>
    public event Action<bool, bool>? Close;

    /// <summary>
    /// What it ends its connection for of its own — a gap, a bound, a parcel that does not read, a
    /// credential its server's DATA carried — and a parcel its broker refused, of its connections the
    /// one its connect returned open last, held or let go; a message to its participant that is no
    /// parcel, and what a listener of its events threw (spec 15.1, 15.21).
    /// </summary>
    public event Action<Exception>? Error;

    /// <summary>
    /// A reconnection starts: what was sent on the connection it replaces will not be answered
    /// there, and an open one it replaces tells no close. Reached through
    /// <see cref="IRouterClientTransport"/>: <see cref="Reconnect"/> names the method here.
    /// </summary>
    event Action? IRouterClientTransport.Reconnect
    {
        add
        {
            lock (_gate)
            {
                _reconnect += value;
            }
        }

        remove
        {
            lock (_gate)
            {
                _reconnect -= value;
            }
        }
    }

    /// <summary>Where it is in its life: Uninitialized until its first connect.</summary>
    public ReadyState ReadyState
    {
        get
        {
            return _readyState;
        }
    }

    /// <summary>What its stack runs on: its participant's clock.</summary>
    public TimeProvider Clock
    {
        get
        {
            return _participant.Clock;
        }
    }

    /// <summary>Whether it is secure: its own leg, and its server's as its ACCEPT said, read per call (spec 15.22).</summary>
    public bool IsSecure
    {
        get
        {
            lock (_gate)
            {
                return _participant.Adapter.IsSecure && _connection is { IsPeerSecure: true };
            }
        }
    }

    /// <summary>The pair its open connection is named by; none while it holds none.</summary>
    internal (ulong Opener, ulong Acceptor)? Pair
    {
        get
        {
            lock (_gate)
            {
                return _readyState == ReadyState.Open ? _connection?.Pair : null;
            }
        }
    }

    bool IBrokerConnectionOwner.IsOpener
    {
        get
        {
            return true;
        }
    }

    /// <summary>It carries any credential a field can hold beside an envelope (spec 15.22): visible ASCII, spaces and tabs, none first or last.</summary>
    public bool Carries(string credential)
    {
        ArgumentNullException.ThrowIfNull(credential);

        return HostsAndOrigins.IsVisibleField(credential);
    }

    /// <summary>
    /// Connects through a server's name; settles once the first ACCEPT naming its half came, its
    /// third leg sent, its participant linked first where it is not, anew once its stop settled.
    /// Refused with an <see cref="ObjectDisposedException"/> once disposed, its state kept, before
    /// anything else (spec 15.15); with an <see cref="ArgumentOutOfRangeException"/> for a timeout
    /// <see cref="BrokerTransportClientConnectOptions.Timeout"/> does not take, and an <see cref="ArgumentException"/>
    /// for a name that is no token, each leaving its state as it was; with an
    /// <see cref="ObjectDisposedException"/> once its participant is disposed, its state and its
    /// target kept, before its state's guard (spec 15.21); with an
    /// <see cref="InvalidOperationException"/> unless Uninitialized or Closed; with an
    /// <see cref="OperationCanceledException"/>, nothing changed, when its token is cancelled
    /// already. Then it throws a <see cref="ConnectException"/> naming the REFUSE it read, its
    /// status and its reason, or <c>no-subscriber</c> when its broker says nothing serves the name,
    /// or its broker's refusal of its OPEN, its cause, or what ended its connection as it opened, in
    /// its own words, its cause where it is a refusal or a loss of its own (spec 15.21), or a dispose
    /// that gave up on it, or, at once, its participant's stop before it settled, stopped as it
    /// connected, whether it awaits its answer or its participant's link; a
    /// <see cref="TimeoutException"/> past its timeout; an <see cref="OperationCanceledException"/>
    /// once its token is cancelled; each ending Closed.
    /// </summary>
    public Task Connect(BrokerTransportClientConnectOptions options)
    {
        // none refused where the connect refuses it, in its task
        return Connecting(options, (options?.CancellationToken ?? CancellationToken.None, null));
    }

    /// <summary>
    /// Pauses it whole, a pause that outlasts its connection: its participant holds what comes on
    /// it, in order, its CLOSE behind what it holds, to <c>maximumHeldEnvelopeBytes</c>, and never
    /// pauses its link (spec 15.12, 15.23).
    /// </summary>
    public void Pause()
    {
        BrokerConnection? connection;

        // ! its own lock, never held as it tells, then the connection's flag
        lock (_gate)
        {
            _isPaused = true;
            connection = _connection;
        }

        connection?.Pause();
    }

    /// <summary>
    /// Resumes it: what its participant held handed on, in order, in a turn of its participant's,
    /// never within this call.
    /// </summary>
    public void Resume()
    {
        BrokerConnection? connection;

        lock (_gate)
        {
            _isPaused = false;
            connection = _connection;
        }

        connection?.Resume();
    }

    /// <summary>
    /// Sends an envelope in DATA parcels, the credential beside it on the first, an empty one
    /// carrying none, at once, after what went before; refused unless Open, before
    /// its open with a <see cref="ReadyStateException"/>, once its state is a close's with a
    /// <see cref="DisconnectException"/> (debugging 9.7), and with an
    /// <see cref="ArgumentException"/>, its connection kept, for a text message, which is no envelope, a credential no field carries,
    /// or one that leaves a parcel toward its server no byte of the envelope.
    /// </summary>
    public Task Send(TransportMessage message)
    {
        BrokerConnection? connection;

        lock (_gate)
        {
            connection = _readyState == ReadyState.Open ? _connection : null;
        }

        if (connection is null)
        {
            return Task.FromException(NotOpen.Of(_readyState));
        }

        if (message.IsText)
        {
            return Task.FromException(new ArgumentException("a broker connection carries envelopes, as bytes", nameof(message)));
        }

        if (message.Credential is { } credential && !HostsAndOrigins.IsVisibleField(credential))
        {
            return Task.FromException(new ArgumentException("a credential holds visible ASCII, spaces and tabs alone, none first or last", nameof(message)));
        }

        // refused before it goes, the connection kept: a parcel toward its server that leaves no
        // byte of the envelope beside its credential (spec 15.20)
        if (!BrokerParts.Fits((connection.Room, string.IsNullOrEmpty(message.Credential) ? null : message.Credential)))
        {
            return Task.FromException(new ArgumentException(string.Create(CultureInfo.InvariantCulture, $"a parcel of {FailureException.ByteCountOf(connection.Room)} leaves no byte of an envelope beside its credential"), nameof(message)));
        }

        // * copied as it is sent: the sender's buffer stays its own
        var copy = new TransportMessage(message.Bytes.ToArray(), false) { Credential = message.Credential };

        _participant.Scheduler.Post(() =>
        {
            connection.Send(copy);
        });

        return Task.CompletedTask;
    }

    /// <summary>
    /// Closes the connection with a CLOSE of 1000, or by a RESET, at once, where
    /// <see cref="TransportClientDisconnectOptions.IsClean"/> says it is not clean, and raises its close
    /// as its options say. Refused with a <see cref="ReadyStateException"/> unless Open. It ends Closed.
    /// </summary>
    public Task CloseConnection(TransportClientDisconnectOptions? options = null)
    {
        var isClean = options?.IsClean ?? true;
        var isQuick = options?.IsQuick ?? false;
        BrokerConnection connection;

        lock (_gate)
        {
            if (_readyState != ReadyState.Open || _connection is null)
            {
                return Task.FromException(new ReadyStateException(_readyState, ReadyState.Open));
            }

            connection = _connection;
            _connection = null;
            _readyState = ReadyState.Closed;
        }

        _participant.Scheduler.Post(() =>
        {
            if (isClean)
            {
                connection.Close((1000, true));
            }
            else
            {
                connection.Reset();
            }
        });
        _listeners.Tell(Close, (isClean, isQuick));

        return Task.CompletedTask;
    }

    /// <summary>
    /// Connects again through the name of the last connect its guard let through, a pair drawn
    /// anew, replacing an open connection without a close, and raises
    /// <see cref="IRouterClientTransport.Reconnect"/> as it starts. The first attempt goes at once,
    /// each next one after its <see cref="TransportClientReconnectOptions.Delay"/>. Attempts that run out
    /// end Closed with a <see cref="ReconnectException"/>; a cancel stops them with an
    /// <see cref="OperationCanceledException"/>. A reconnection under way, never connected, or
    /// connecting is an <see cref="InvalidOperationException"/>; once its participant is disposed,
    /// after those, an <see cref="ObjectDisposedException"/>, no reconnect raised (spec 15.21); a
    /// fixed delay out of bounds is an <see cref="ArgumentOutOfRangeException"/> as it is called,
    /// after those and before the token; a misuse, such a delay or a token cancelled already leaves
    /// the state as it was. A reconnection under way, or called, as its participant stops ends at
    /// once, in a wait or once its attempt under way failed, no wait told after it, an
    /// <see cref="OperationCanceledException"/> as any cancel, an <see cref="IOException"/> naming
    /// the stop inside (spec 15.15, 15.21); one called once that stop settled links its participant
    /// anew. Refused with an <see cref="ObjectDisposedException"/> once this client is disposed,
    /// before anything else, no reconnect raised; its dispose cancels it, as its token does (spec
    /// 15.15).
    /// </summary>
    public Task Reconnect(TransportClientReconnectOptions? options = null)
    {
        return _life.Reconnect(options, Reconnecting);
    }

    // a reconnection, its token joined to its dispose
    private async Task Reconnecting(TransportClientReconnectOptions reconnect)
    {
        var token = reconnect.CancellationToken;
        BrokerTransportClientConnectOptions target;
        BrokerConnection? replaced;
        Action? starting;

        lock (_gate)
        {
            if (_readyState == ReadyState.Reconnecting)
            {
                throw new InvalidOperationException("the transport client is already reconnecting");
            }

            if (_lastConnectOptions is null)
            {
                throw new InvalidOperationException("the transport client was never connected");
            }

            if (_readyState is ReadyState.Connecting or ReadyState.Closing)
            {
                throw new InvalidOperationException($"the transport client cannot reconnect while {NameOf(_readyState)}");
            }

            // ! its participant disposed: its application's misuse, nothing moved (spec 15.21)
            if (_participant.IsDisposed)
            {
                throw _participant.DisposedRefusal();
            }

            // * a fixed delay held as it is called, after the state's guards and before its token,
            // so a refused one moves nothing (spec 1.4)
            TransportReconnection.Held(reconnect);

            if (token.IsCancellationRequested)
            {
                throw new OperationCanceledException(TransportReconnection.Cancelled, token);
            }

            target = _lastConnectOptions;
            replaced = _connection;
            _connection = null;
            _readyState = ReadyState.Reconnecting;
            starting = _reconnect;
        }

        // ! the stop current as it is called: one under way, or one that comes before it ends, ends
        // it at once, and one called once it is let through stops what it links
        var record = _participant.Linking();

        // * its own token joined to its participant's stop: a stop ends it as a cancel does (spec 15.15)
        using var reconnecting = CancellationTokenSource.CreateLinkedTokenSource(token, record.Ending);

        try
        {
            try
            {
                _listeners.Tell(starting);
            }
            finally
            {
                if (replaced is not null)
                {
                    _participant.Scheduler.Post(() =>
                    {
                        replaced.Reset();
                    });
                }
            }

            try
            {
                await TransportReconnection.Attempting(
                    async (attempting) =>
                    {
                        try
                        {
                            await Connecting(target, (attempting, record));
                        }
                        catch (Exception) when (record.IsMarked)
                        {
                            // ! its stop marked before its token is cancelled: cancelled here, so no
                            // wait is told after it
                            await reconnecting.CancelAsync();

                            throw;
                        }
                    },
                    (reconnect with { CancellationToken = reconnecting.Token }, _participant.Clock));
            }
            catch (OperationCanceledException) when (record.IsMarked)
            {
                // * ended by its participant's stop: that stop inside, where the wait's own cancel was
                throw new OperationCanceledException(TransportReconnection.Cancelled, BrokerStopRecord.CauseOf(_participant.Id), reconnecting.Token);
            }

            if (reconnecting.IsCancellationRequested)
            {
                try
                {
                    await CloseConnection();
                }
                catch (ReadyStateException)
                {
                    // closed meanwhile: there is nothing left to close
                }

                throw new OperationCanceledException(TransportReconnection.Cancelled, record.IsMarked ? BrokerStopRecord.CauseOf(_participant.Id) : null, reconnecting.Token);
            }
        }
        catch
        {
            lock (_gate)
            {
                _readyState = ReadyState.Closed;
            }

            throw;
        }
    }

    /// <summary>
    /// Closes an open connection cleanly as <see cref="CloseConnection"/> does, its close raised;
    /// otherwise lets go of what it holds, telling nothing: a connect under way fails with a
    /// <see cref="ConnectException"/>. It is final (spec 15.15): a reconnection under way is
    /// cancelled first, as its token does, ending Closed with an
    /// <see cref="OperationCanceledException"/>; a connect or a reconnect after it is refused with
    /// an <see cref="ObjectDisposedException"/>; a later dispose settles with the first.
    /// It ends Closed once it settles, whatever its state before it, one never connected among them.
    /// </summary>
    public ValueTask DisposeAsync()
    {
        return new ValueTask(_life.Dispose(Disposing));
    }

    // its dispose's own part, its reconnection cancelled: an open connection closed cleanly, or
    // what it holds let go of
    private async Task Disposing()
    {
        try
        {
            if (_readyState == ReadyState.Open)
            {
                try
                {
                    await CloseConnection();

                    return;
                }
                catch (ReadyStateException)
                {
                    // closed or replaced meanwhile: what is left is let go of below
                }
            }

            CancellationTokenSource? connecting;

            lock (_gate)
            {
                connecting = _connecting;
                _connecting = null;
            }

            try
            {
                connecting?.Cancel();
            }
            catch (ObjectDisposedException)
            {
                // the connect ended meanwhile: there is nothing left to cancel
            }
        }
        finally
        {
            lock (_gate)
            {
                _readyState = ReadyState.Closed;
            }
        }
    }

    void IBrokerConnectionOwner.Opened(BrokerConnection connection)
    {
        // a client's connection opens at its ACCEPT: it awaits no third leg of its own
    }

    void IBrokerConnectionOwner.Delivered(BrokerConnection connection, TransportMessage message)
    {
        lock (_gate)
        {
            if (_connection != connection)
            {
                return;
            }
        }

        if (_early is { } early)
        {
            early.Add(message);

            return;
        }

        _listeners.Tell(Message, message);
    }

    bool IBrokerConnectionOwner.Reported(BrokerConnection connection, Exception reason)
    {
        // * told of the connection its connect returned open last, held or let go; one whose connect
        // never opened is reported nowhere (spec 15.15, 15.21)
        lock (_gate)
        {
            if (_lastOpened != connection)
            {
                return false;
            }
        }

        ListenerGuard.TellError(Error, reason);

        return true;
    }

    bool IBrokerConnectionOwner.Ended(BrokerConnection connection, BrokerConnectionEnd end)
    {
        lock (_gate)
        {
            if (_connection != connection)
            {
                return false;
            }

            _connection = null;

            // * one its connect has not returned yet tells nothing: the connect fails instead, with
            // what ended it as it is, or in the words of what it is reported for, its cause
            if (_readyState != ReadyState.Open)
            {
                _endedAsItOpened = end.Why ?? (end.Reported is { } failed ? new ConnectException(failed.Message, failed) : null);

                return false;
            }

            _readyState = ReadyState.Closed;
        }

        _early = null;

        if (end.Reported is { } reported)
        {
            ListenerGuard.TellError(Error, reported);
        }

        _listeners.Tell(Close, (end.IsClean, false));

        return end.Reported is not null;
    }

    // what is left of a connect's time since its start, a millisecond at least; none without end
    private TimeSpan? LeftOf((TimeSpan Timeout, long Started) connect)
    {
        if (connect.Timeout == System.Threading.Timeout.InfiniteTimeSpan)
        {
            return null;
        }

        var left = connect.Timeout - _participant.Clock.GetElapsedTime(connect.Started);

        return left < TimeSpan.FromMilliseconds(1) ? TimeSpan.FromMilliseconds(1) : left;
    }

    // a state as a message words it: "open", "closing"…
    private static string NameOf(ReadyState readyState)
    {
        return readyState.ToString().ToLowerInvariant();
    }

    // a connect, or a reconnection's attempt, given the stop's record its reconnection captured, which
    // its guard alone tells apart
    private async Task Connecting(BrokerTransportClientConnectOptions given, (CancellationToken Token, BrokerStopRecord? Reconnection) call)
    {
        // * refused once disposed, before anything moves, ahead of what else it refuses, its
        // participant's dispose among it (spec 15.15)
        if (call.Reconnection is null)
        {
            _life.ThrowIfDisposed();
        }

        ArgumentNullException.ThrowIfNull(given);

        var options = given with
        {
            Timeout = Clocks.AssertHeld(("a connect's timeout", nameof(BrokerTransportClientConnectOptions.Timeout)), given.Timeout),

            // ! its own connect's, which its call carries: a reconnection replays the rest, never
            // a token a connect gave
            CancellationToken = CancellationToken.None,
        };

        if (!BrokerParcels.IsToken(given.Server))
        {
            throw new ArgumentException($"a server's name is a token of base64url's alphabet, 1 to 64 characters, not \"{given.Server}\"", nameof(given));
        }

        var (token, reconnection) = call;
        var isAttempt = reconnection is not null;

        // ! its participant disposed: its application's misuse, before its state and its target
        // move; an attempt it overtook fails at its link instead (spec 15.21)
        if (!isAttempt && _participant.IsDisposed)
        {
            throw _participant.DisposedRefusal();
        }

        var connecting = new CancellationTokenSource();

        lock (_gate)
        {
            // ! a dispose since its first guard: what it would open, nothing would let go of
            if (!isAttempt && _life.IsDisposed)
            {
                connecting.Dispose();

                throw TransportClientLife.Disposed();
            }

            if (isAttempt ? _readyState != ReadyState.Reconnecting : _readyState is not (ReadyState.Uninitialized or ReadyState.Closed))
            {
                connecting.Dispose();

                throw new InvalidOperationException($"the transport client is already {NameOf(_readyState)}");
            }

            if (token.IsCancellationRequested)
            {
                connecting.Dispose();
                token.ThrowIfCancellationRequested();
            }

            _lastConnectOptions = options;

            if (!isAttempt)
            {
                _readyState = ReadyState.Connecting;
            }

            _connecting = connecting;
        }

        // ! the stop current as it is called: one that comes before it settles fails it at once, and
        // one called once it is let through stops what it links
        var record = reconnection ?? _participant.Linking();
        var clock = _participant.Clock;

        // * the connect's start, on its monotonic clock: its OPEN lives the time left of it
        var started = clock.GetTimestamp();

        try
        {
            using var timeout = options.Timeout == System.Threading.Timeout.InfiniteTimeSpan ? null : new CancellationTokenSource(options.Timeout, clock);
            using var linked = CancellationTokenSource.CreateLinkedTokenSource([token, connecting.Token, record.Ending, timeout?.Token ?? CancellationToken.None]);

            try
            {
                var connection = await Opening((options, started, record), linked.Token);
                var isOpen = false;
                ConnectException? endedAsItOpened = null;

                // ! settled in a turn of its participant's, after every parcel taken before it: a
                // CLOSE that came with its ACCEPT is the connection's end as it opened, on every
                // thread's timing
                await _participant.Scheduler.Run(() =>
                {
                    lock (_gate)
                    {
                        // ! its participant's stop under way: no connection opens, stopped as it connected
                        if (_connecting == connecting && connection.State == BrokerConnectionState.Open && !record.IsMarked)
                        {
                            _connecting = null;
                            _connection = connection;
                            _lastOpened = connection;
                            _readyState = ReadyState.Open;
                            isOpen = true;
                        }
                        else if (_connection == connection)
                        {
                            // ! one that does not open is none of its own from this turn: what comes
                            // on it is told nowhere
                            _connection = null;
                        }
                    }

                    endedAsItOpened = _endedAsItOpened;
                    _endedAsItOpened = null;

                    if (!isOpen)
                    {
                        _early = null;

                        return Task.CompletedTask;
                    }

                    // * after what came before its connect returned, in order, then each as it comes
                    _participant.Scheduler.Post(() =>
                    {
                        var early = _early ?? [];

                        _early = null;

                        // through its hold, which a pause meanwhile holds them in, behind what it holds
                        foreach (var message in early)
                        {
                            connection.Hand(message);
                        }
                    });

                    return Task.CompletedTask;
                });

                if (isOpen)
                {
                    return;
                }

                if (record.IsMarked)
                {
                    throw _participant.StoppedAsItConnected();
                }

                // * what ended it as it opened names the connect's failure: a refusal or a loss of its
                // own, its cause; its link's loss or its takeover as a connect awaiting its answer; or
                // its server's close (spec 15.21)
                if (connection.State != BrokerConnectionState.Open)
                {
                    throw endedAsItOpened ?? new ConnectException("the server closed the connection as it opened");
                }

                _participant.Scheduler.Post(() =>
                {
                    connection.Reset();
                });

                throw new ConnectException("the transport client was disposed as it connected");
            }
            catch (Exception reason) when (record.IsMarked && reason is not ConnectException)
            {
                // * its participant's stop before it settled, whatever it awaited: stopped as it
                // connected, at once, in its words alone, whichever of its signals came first (spec 15.21)
                throw _participant.StoppedAsItConnected();
            }
            catch (OperationCanceledException reason) when (connecting.IsCancellationRequested)
            {
                throw new ConnectException("the transport client was disposed as it connected", reason);
            }
            catch (OperationCanceledException reason) when (timeout is { IsCancellationRequested: true } && !token.IsCancellationRequested)
            {
                throw new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"timed out after {options.Timeout.TotalMilliseconds}ms"), reason);
            }
        }
        catch
        {
            lock (_gate)
            {
                if (_connecting == connecting)
                {
                    _connecting = null;
                }

                // * what its ACCEPT drew is no connection of its own: let go of in its participant's turn
                _connection = null;

                if (!isAttempt)
                {
                    _readyState = ReadyState.Closed;
                }
            }

            throw;
        }
        finally
        {
            connecting.Dispose();
        }
    }

    // its OPEN, once its link is up, to the server's name, living in its broker the connect's time
    // left, none when it is without end (spec 15.18); its connection once the first ACCEPT naming its
    // half came, failed as its link goes down before its answer; settled by the first of its answer
    // and its OPEN's word
    private async Task<BrokerConnection> Opening((BrokerTransportClientConnectOptions Options, long Started, BrokerStopRecord Record) connect, CancellationToken cancellationToken)
    {
        var (options, started, record) = connect;

        await _participant.WhenLinked(record, cancellationToken);

        var opening = await _participant.Scheduler.Run(() =>
        {
            // ! given up, or its participant's stop come, as its link came up: no OPEN goes
            if (record.IsMarked)
            {
                throw _participant.StoppedAsItConnected();
            }

            cancellationToken.ThrowIfCancellationRequested();

            var pending = new BrokerPendingConnect
            {
                Opener = _participant.DrawHalf(),
                Accept = Accepted,
            };
            _participant.Await(pending);
            var open = new BrokerParcel
            {
                Kind = BrokerParcelKinds.Open,
                Flags = _participant.Adapter.IsSecure ? BrokerParcelFlags.Secure : (byte)0,
                Opener = pending.Opener,
                Sequence = 1,
                Id = _participant.Id,
                Incarnation = _participant.Incarnation,
                Bound = _participant.ReceiveBound,
            };

            // * the link it goes on, which its word is judged against
            var epoch = _participant.LinkEpoch;
            var published = _participant.Publish(new BrokerPublication
            {
                Topic = _participant.NameOf(options.Server),
                ExpiresAfter = LeftOf((options.Timeout, started)),
                Payload = BrokerParcels.Write(open),
            }, open);

            // ! its word observed on every exit: one that fails once its answer settled the connect
            // is a late failure, dropped
            _ = published.ContinueWith(
                static (done) =>
                {
                    _ = done.Exception;
                },
                CancellationToken.None,
                TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
                TaskScheduler.Default);

            return Task.FromResult(new OpenPublication
            {
                Pending = pending,
                Published = published,
                Parcel = open,
                Epoch = epoch,
            });
        });

        try
        {
            // * the first of its answer and its OPEN's word, an answer already come first
            if (await Task.WhenAny(opening.Pending.Settled, opening.Published).WaitAsync(cancellationToken) == opening.Published)
            {
                if (opening.Published.IsCompletedSuccessfully)
                {
                    // * a broker that says nothing serves the name fails the connect at once (spec 15.18)
                    if (await opening.Published == BrokerPublished.NoSubscriber)
                    {
                        throw BrokerRefusedException.ConnectOf(new BrokerRefusal { Reason = BrokerRefusal.NoSubscriber });
                    }
                }
                else if (await Judged() is { } failed)
                {
                    throw failed;
                }
            }

            return await opening.Pending.Settled.WaitAsync(cancellationToken);
        }
        catch
        {
            // ! what the connect drew as it ended is let go: a later ACCEPT is reset, one taken is
            // (spec 15.15, 15.18)
            _participant.Scheduler.Post(() =>
            {
                _participant.GiveUp(opening.Pending);

                if (opening.Pending.Settled.IsCompletedSuccessfully)
                {
                    opening.Pending.Settled.Result.Reset();
                    _early = null;
                    _endedAsItOpened = null;
                }
            });

            throw;
        }

        // in its participant's turn, its OPEN's word failed before its answer: judged against the
        // link it went on, its broker's refusal names it, its cause the adapter's; otherwise its
        // participant's stop, or its link's loss, fails it as either fails a connect awaiting its
        // answer; none where its answer was taken first, the word's failure a late one, dropped
        async Task<ConnectException?> Judged()
        {
            ConnectException? failed = null;

            await _participant.Scheduler.Run(() =>
            {
                if (opening.Pending.Settled.IsCompleted)
                {
                    return Task.CompletedTask;
                }

                if (_participant.RefusalOf(opening.Parcel, (opening.Published, opening.Epoch)) is { } refused)
                {
                    // its adapter's error beneath its words, which RefusalOf always carries
                    failed = refused.InnerException is { } reason
                        ? new ConnectException(refused.Message, reason)
                        : new ConnectException(refused.Message);
                }
                else
                {
                    failed = record.IsMarked ? _participant.StoppedAsItConnected() : new ConnectException($"the link of {_participant.Id} went down as it connected");
                }

                return Task.CompletedTask;
            });

            return failed;
        }
    }

    // in its participant's turn: the first ACCEPT naming its half taken, its connection held and
    // opened, its third leg sent at once
    private BrokerConnection Accepted(BrokerHandshake accept)
    {
        var connection = new BrokerConnection(_participant, new BrokerConnectionSetup
        {
            Owner = this,
            Opener = accept.Parcel.Opener,
            Acceptor = accept.Parcel.Acceptor,
            PeerId = accept.Id,
            PeerIncarnation = accept.Incarnation,
            PeerBound = accept.Bound,
            IsPeerSecure = accept.Parcel.Has(BrokerParcelFlags.Secure),
            Sent = 1,
            Awaited = 2,
            MaximumUnsentBytes = _maximumUnsentBytes,
            IsHalfOpen = false,
        });

        _early = [];
        _endedAsItOpened = null;
        lock (_gate)
        {
            _connection = connection;
        }

        // a pause outlasts the connection it was made on
        if (_isPaused)
        {
            connection.Pause();
        }

        _participant.Hold(connection);
        connection.Open();
        connection.Ping();

        return connection;
    }

    // a connect's OPEN, published: what awaits its answer, its word, and what its refusal is judged by
    private sealed record OpenPublication
    {
        public required BrokerPendingConnect Pending { get; init; }

        public required Task<BrokerPublished> Published { get; init; }

        public required BrokerParcel Parcel { get; init; }

        public required long Epoch { get; init; }
    }
}
