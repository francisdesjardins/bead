using System.Collections.Frozen;
using System.Diagnostics;
using System.Globalization;

namespace Bead;

/// <summary>How a broker's server transport is built (spec 15.12, 15.18, 15.23).</summary>
public sealed record BrokerTransportServerOptions
{
    /// <summary>The names it serves, each a token, a server's as a host name is (spec 15.16): its clients' OPENs go to them; one at least, none given twice.</summary>
    public required IReadOnlyList<string> Names { get; init; }

    /// <summary>
    /// Whether it serves its names in a group, its broker handing each OPEN to one of the
    /// participants serving it, as a name served by several needs (spec 15.18); while it holds
    /// <see cref="MaximumConnections"/> open connections, never counting a half-open one, it then
    /// leaves its names, and serves them again once it holds fewer. False unless told, a name served
    /// by this participant alone.
    /// </summary>
    public bool IsInGroup { get; init; }

    /// <summary>
    /// The connections it holds at once, half-open ones among them, past which an OPEN takes the
    /// place of the oldest half-open one, and is refused 503 where none is (spec 15.12, 15.18):
    /// 10,000 unless told.
    /// </summary>
    public int MaximumConnections { get; init; } = 10_000;

    /// <summary>
    /// The connections one participant's id holds at once, half-open ones among them, past which an
    /// OPEN of that id takes the place of its oldest half-open one, and is refused 503 where it holds
    /// none (spec 15.12, 15.18): 64 unless told.
    /// </summary>
    public int MaximumConnectionsPerAddress { get; init; } = 64;

    /// <summary>
    /// What may wait for its broker on a connection (spec 15.23), past which the connection is lost,
    /// a CLOSE of 4000; what a peer keeping every rule can be owed under the router's limits unless told.
    /// </summary>
    public long? MaximumUnsentBytes { get; init; }

    /// <summary>
    /// How long a half-open connection waits for its client's first parcel naming both halves (spec
    /// 15.23): 30 seconds unless told, on its participant's clock; never is refused.
    /// </summary>
    public TimeSpan AcceptTimeout { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>
    /// Whether its own leg is secure, as its application says of what stands in front of it (spec
    /// 15.22); its adapter's word when none.
    /// </summary>
    public bool? Secure { get; init; }

    /// <summary>
    /// The procedures each of its connections takes, by their addresses, on every name it serves
    /// but those <see cref="ProceduresByName"/> gives (spec 9.11): a request to any other, which
    /// names no destination, is answered as one to no resolver, <c>SERVICE_UNKNOWN</c> or
    /// <c>PROCEDURE_UNKNOWN</c>. None takes every procedure; empty, none. An address of service 0
    /// or of procedure 0 is an <see cref="ArgumentException"/> as the transport is built, and one
    /// named twice is one (spec 9.12).
    /// </summary>
    public IReadOnlyCollection<ProcedureAddress>? Procedures { get; init; }

    /// <summary>
    /// The procedures a connection takes by the name its OPEN reached, in place of
    /// <see cref="Procedures"/>, each list as it is (spec 9.11, 15.18): a name it does not serve is
    /// an <see cref="ArgumentException"/> as the transport is built (spec 9.12).
    /// </summary>
    public IReadOnlyDictionary<string, IReadOnlyCollection<ProcedureAddress>>? ProceduresByName { get; init; }
}

/// <summary>
/// A server's transport over a broker's participant (spec 15.18): it serves its names, judges each
/// OPEN that comes to them in order — a layout to come refused 426, a receive bound under 1,024
/// refused 400, a copy of a connection or an OPEN it holds dropped, once its stop or its
/// participant's began 503; past <c>maximumConnectionsPerAddress</c> an OPEN takes the place of
/// its id's oldest half-open connection, and past <c>maximumConnections</c> of the oldest it holds,
/// refused 503 where there is none — and answers any other with an ACCEPT, its connection then
/// half-open, holding its place and telling nothing. While its participant's link is not up, it
/// holds such an OPEN unanswered, in the place of a half-open connection, one whose place an OPEN
/// takes refused 503, and answers each in the order it came once that link is up (spec 15.21). It
/// tells its router the connection, drawing its handle
/// <c>type=…;participant=…;ordinal=…</c>, once the client's first parcel naming both halves proves
/// it reads its inbox, and forgets one whose third leg did not come within its accept timeout, or
/// whose place an OPEN takes, telling nothing, the second with a RESET to its peer before that
/// OPEN's ACCEPT. In a group, it lets its names go while it holds <c>maximumConnections</c> open
/// connections, never counting a half-open one. It
/// hands its router each envelope with its peer participant's id as its address and no port, the
/// credential its DATA carried beside it; it carries none toward its client. A connection its
/// router paused is held by its participant, in order, its CLOSE behind what it holds, to
/// <c>maximumHeldEnvelopeBytes</c>, past which that connection alone is lost: nothing of a pause
/// reaches its peer over a broker, whose link carries other connections (spec 15.12, 15.23).
/// </summary>
public sealed class BrokerTransportServer : IServerTransport, IAsyncDisposable, IBrokerConnectionOwner
{
    // the layouts this side reads, which a 426 names
    private static readonly byte[] Layouts = [BrokerParcels.Layout];

    private readonly BrokerParticipant _participant;
    private readonly BrokerTransportServerOptions _options;
    private readonly long _maximumUnsentBytes;
    private readonly bool _isSecure;
    // the procedures its connections take, on every name but those that have their own; none, every one
    private readonly FrozenSet<ProcedureAddress>? _procedures;
    private readonly FrozenDictionary<string, FrozenSet<ProcedureAddress>> _proceduresByName;
    private readonly TransportServerLife _life = new();
    private readonly ListenerGuard _listeners;
    private readonly Lock _gate = new();
    // the connections its router was told of, by their handle, and every one held, half-open among them
    private readonly Dictionary<string, BrokerConnection> _connections = new(StringComparer.Ordinal);
    private readonly HashSet<BrokerConnection> _held = [];
    // the accept timeout of each half-open connection
    private readonly Dictionary<BrokerConnection, ITimer> _accepting = [];
    // * each OPEN it holds unanswered while its participant's link is not up, and the name it
    // reached, the first that came first (spec 15.18, 15.21): written in its participant's turn,
    // under its gate, as its gauges read them from any thread
    private readonly List<(BrokerHandshake Open, string Name)> _opens = [];
    // whether it left its names while it holds its bound, served in a group
    private bool _isFull;
    // ! whether its last start asked its names, and has not failed since: a link asks none of them
    // before, so that a refusal there is its start's own, nor from the turn that let them go, before
    // its ready state says closed (spec 15.21)
    private volatile bool _hasAsked;
    // whether its start is under way, until its names settled
    private volatile bool _isStarting;
    // the end of a link last reported as its broker's refusal; touched in its participant's turn alone
    private Exception? _ending;
    private long _arrivals;

    internal BrokerTransportServer(BrokerParticipant participant, BrokerTransportServerOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(options.Names, nameof(options));

        if (options.Names.Count == 0 || options.Names.Any((name) =>
        {
            return !BrokerParcels.IsToken(name);
        }))
        {
            throw new ArgumentException("a broker's server transport serves one name at least, each a token of base64url's alphabet, 1 to 64 characters", nameof(options));
        }

        // * a name given twice, refused once its names are tokens, before any is reserved (spec 15.16)
        var given = new HashSet<string>(StringComparer.Ordinal);

        foreach (var name in options.Names)
        {
            if (!given.Add(name))
            {
                throw new ArgumentException($"the name {name} is given twice", nameof(options));
            }
        }

        if (options.IsInGroup && (participant.Adapter.Capabilities & BrokerCapabilities.Groups) == 0)
        {
            throw new ArgumentException($"a name served in a group needs an adapter that offers groups, and the adapter of {participant.Id} does not", nameof(options));
        }

        // * the procedures it takes, checked before any name is served (spec 9.12)
        _procedures = ProceduresTaken.Of(options.Procedures, ("a broker's server transport", nameof(options)));
        _proceduresByName = ProceduresByNameOf(options);

        ServerBounds.AssertCount((nameof(BrokerTransportServerOptions.MaximumConnections), options.MaximumConnections));
        ServerBounds.AssertCount((nameof(BrokerTransportServerOptions.MaximumConnectionsPerAddress), options.MaximumConnectionsPerAddress));
        ServerBounds.AssertCount((nameof(BrokerTransportServerOptions.MaximumUnsentBytes), options.MaximumUnsentBytes ?? 1));

        _participant = participant;
        _options = options with
        {
            Names = [.. options.Names],

            // ! never without end: a half-open place held for ever is a place taken (spec 15.23)
            AcceptTimeout = Clocks.AssertHeldFinite((nameof(BrokerTransportServerOptions.AcceptTimeout), nameof(BrokerTransportServerOptions.AcceptTimeout)), options.AcceptTimeout),
        };
        _maximumUnsentBytes = options.MaximumUnsentBytes ?? ServerBounds.UnsentBytesOf(RouterLimits.Default);
        _isSecure = options.Secure ?? participant.Adapter.IsSecure;
        _listeners = new ListenerGuard((reason, connectionHandle) =>
        {
            ListenerGuard.TellError(Error, (reason, connectionHandle));
        });
    }

    /// <inheritdoc/>
    public event Action<string>? Connection;

    /// <inheritdoc/>
    public event Action<TransportMessage, string>? Message;

    /// <summary>A connection closed, and its handle: clean when it closed with 1000, at either end (spec 15.21).</summary>
    public event Action<bool, string>? Close;

    /// <summary>
    /// Each OPEN it refused (spec 15.1, 15.18): its status, its reason, and the id the OPEN claims
    /// as its address; no authority, no origin, and port 0, since a broker names none.
    /// </summary>
    public event Action<TransportServerRefusal>? Refusal;

    /// <summary>
    /// What it ends a connection for of its own — a gap, a bound, a parcel that does not read, a
    /// parcel its broker refused — with its handle, none for a half-open one; what its participant
    /// reports of no connection — a message that is no parcel, an OPEN that does not read, a parcel
    /// of no connection its broker refused — with none (spec 15.1, 15.21); and what a listener of
    /// its events threw. Its participant's reports come after its own dispose too, while no other
    /// server transport of that participant stands. Keep what a listener uses until that
    /// participant's dispose settles, or take the listener off first.
    /// </summary>
    public event Action<Exception, string?>? Error;

    /// <summary>Its handles' type: its adapter's.</summary>
    public string Type
    {
        get
        {
            return _participant.Adapter.Type;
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

    /// <summary>The names it serves.</summary>
    public IReadOnlyList<string> Names
    {
        get
        {
            return _options.Names;
        }
    }

    /// <summary>Where it is in its life: Uninitialized until its first start.</summary>
    public ReadyState ReadyState
    {
        get
        {
            return _life.ReadyState;
        }
    }

    /// <summary>
    /// The connections its router was told of, in the order they came, as a copy: each its peer
    /// participant's id as its address, port 0, and when it last delivered an envelope.
    /// </summary>
    public IReadOnlyList<TransportServerClient> Clients
    {
        get
        {
            lock (_gate)
            {
                return [.. _connections.OrderBy((entry) =>
                {
                    return entry.Value.Arrival;
                }).Select((entry) =>
                {
                    var (handle, connection) = entry;

                    return new TransportServerClient { Address = connection.PeerId, ConnectionHandle = handle, LastActivity = connection.LastActivity, Port = 0, Type = Type };
                })];
            }
        }
    }

    bool IBrokerConnectionOwner.IsOpener
    {
        get
        {
            return false;
        }
    }

    /// <summary>
    /// What it holds: <c>connections</c>, those its router was told of; <c>halfOpen</c>, those
    /// whose third leg has not come, and each OPEN it holds until its participant's link is up;
    /// <c>partsBytes</c>, what its participant holds in parts;
    /// <c>unsentBytes</c>, what waits for its broker on its connections; the largest of each one
    /// connection holds; <c>names</c>, the names its broker holds a subscription to, from its SUBACK
    /// to its UNSUBACK; <c>departures</c>, the peers' departures its participant subscribes.
    /// </summary>
    public Gauges Gauges()
    {
        // * its participant's word on its names, read before its own gate
        var names = _participant.HeldOf(this);

        lock (_gate)
        {
            var held = _held.ToList();

            return new Gauges
            {
                ConnectionHandles = _connections.Keys.ToHashSet(StringComparer.Ordinal),
                Counts = new Dictionary<string, long>
                {
                    ["connections"] = _connections.Count,
                    ["departures"] = _participant.Departures,
                    ["halfOpen"] = held.Count((connection) =>
                    {
                        return connection.State == BrokerConnectionState.HalfOpen;
                    }) + _opens.Count,
                    ["largestPartsBytes"] = held.Select((connection) =>
                    {
                        return connection.PartsBytes;
                    }).DefaultIfEmpty().Max(),
                    ["largestUnsentBytes"] = held.Select((connection) =>
                    {
                        return connection.UnsentBytes;
                    }).DefaultIfEmpty().Max(),
                    ["names"] = names,
                    ["partsBytes"] = _participant.PartsBytes,
                    ["unsentBytes"] = held.Sum((connection) =>
                    {
                        return connection.UnsentBytes;
                    }),
                },
                Ceilings = new Dictionary<string, long>
                {
                    ["connections"] = _options.MaximumConnections,
                    ["halfOpen"] = _options.MaximumConnections,
                    ["largestPartsBytes"] = _participant.PartsBounds.MaximumEnvelopePartsBytes,
                    ["largestUnsentBytes"] = _maximumUnsentBytes,
                    ["partsBytes"] = _participant.PartsBounds.Budget.Budget,
                },
            };
        }
    }

    /// <summary>
    /// Starts its participant where it was not, or links it anew where its link was taken over or
    /// its stop settled, and serves its names, each subscribed, in its group where it serves in one;
    /// settles once its broker holds each, giving its participant's id and port 0, and fails on a
    /// name its broker refused, or as its participant's start fails, a start while its stop is under
    /// way among them. Refused with an <see cref="ObjectDisposedException"/> once its participant is
    /// disposed, its state kept, before anything else (spec 15.21), then once it is disposed itself
    /// (decision 0003); then with an <see cref="InvalidOperationException"/> unless Uninitialized or
    /// Closed. It fails with an <see cref="IOException"/> when its stop or its dispose comes as it
    /// starts, once that settled: its own wait given up, its participant's link kept.
    /// </summary>
    public Task<TransportServerAddress> Start()
    {
        // ! its participant disposed: its application's misuse, its state kept (spec 15.21)
        if (_participant.IsDisposed)
        {
            return Task.FromException<TransportServerAddress>(_participant.DisposedRefusal());
        }

        return _life.Start(async (ending) =>
        {
            _isStarting = true;
            _hasAsked = false;

            try
            {
                await Within(_participant.Start(), ending);
                await _participant.Scheduler.Run(async () =>
                {
                    try
                    {
                        _hasAsked = true;
                        await Within(Join(true), ending);
                    }
                    catch
                    {
                        // * a start that fails serves nothing: each name its broker granted it, or
                        // grants it late, let go as its stop lets it go, handed before it fails (spec
                        // 15.21); a stop that met it lets them go itself, asking each once
                        _hasAsked = false;

                        if (_life.ReadyState != ReadyState.Closing)
                        {
                            _ = Leaving(NameLetGoCause.Stop);
                        }

                        throw;
                    }
                });
            }
            finally
            {
                _isStarting = false;
                _participant.Started();
            }

            return new TransportServerAddress(_participant.Id, 0);
        });
    }

    /// <summary>
    /// Takes no OPEN from now on, refusing 503 one that comes; lets its names go, and closes each
    /// connection with a CLOSE of 1001, its close told unclean, its names' unsubscriptions handed
    /// first; its participant's link is kept (spec 15.21). It settles once its broker let each name
    /// go, a name its broker refuses to let go reported and held still, and ends Closed. One that
    /// comes as it starts ends that start, which fails with an <see cref="IOException"/>, and lets go
    /// of each name already asked, never waiting for its subscription's answer; its participant's
    /// link, and the starts of its other servers, go on.
    /// </summary>
    public Task Stop()
    {
        return _life.Stop(Stopping);
    }

    /// <summary>As <see cref="Stop"/>, by the name every server's transport has.</summary>
    public Task Shutdown()
    {
        return Stop();
    }

    /// <summary>
    /// Stops it, as <see cref="Stop"/>, then ends it for good (decision 0003): a start after it is
    /// its application's misuse, an <see cref="ObjectDisposedException"/>, its state kept; a later
    /// dispose settles with the first. Its participant is its application's to dispose.
    /// Its names are given back to its participant as the dispose settles.
    /// </summary>
    public async ValueTask DisposeAsync()
    {
        try
        {
            await _life.Dispose(Stopping);
        }
        finally
        {
            _participant.GiveBack(this);
        }
    }

    // waits for `task` until `ending`: what it gives up goes on, and what that fails with later is
    // observed
    private static async Task Within(Task task, CancellationToken ending)
    {
        try
        {
            await task.WaitAsync(ending);
        }
        catch (OperationCanceledException) when (ending.IsCancellationRequested)
        {
            LateFailures.Observe(task);

            throw;
        }
    }

    // its stop's body, in its participant's turn: its names let go, then each connection closed
    // with 1001
    private Task Stopping()
    {
        return _participant.Scheduler.Run(async () =>
        {
            // * all let go at once, each unsubscription before its CLOSEs in this turn, never behind a
            // subscription's answer, a name counted until its UNSUBACK came: its broker's word, not
            // the request's (spec 15.21)
            var leaving = Leaving(NameLetGoCause.Stop);

            // * each OPEN it holds until its participant's link is up: refused 503 while its
            // participant's adapter is up, forgotten otherwise (spec 15.21)
            EndHeld(_participant.IsAdapterUp);

            foreach (var connection in _held.ToList())
            {
                _ = connection.Close((1001, false));
            }

            await Task.WhenAll(leaving);
        });
    }

    /// <summary>Closes a connection with a CLOSE of 1000, its close told clean; false when it held none by that handle.</summary>
    public async Task<bool> CloseConnection(string connectionHandle)
    {
        return await _participant.Scheduler.Run(() =>
        {
            BrokerConnection? connection;

            lock (_gate)
            {
                connection = _connections.GetValueOrDefault(connectionHandle);
            }

            connection?.Close((1000, true));

            return Task.FromResult(connection is not null);
        });
    }

    /// <summary>
    /// Sends an envelope on a connection, in DATA parcels, at once, after what went before; what
    /// goes to a connection not open goes nowhere. A text message, which is no envelope, is an
    /// <see cref="ArgumentException"/>, and so is a parcel toward its client that leaves no byte of
    /// the envelope, refused before it goes, the connection kept.
    /// </summary>
    public Task Send(TransportMessage message, string connectionHandle)
    {
        if (message.IsText)
        {
            return Task.FromException(new ArgumentException("a broker connection carries envelopes, as bytes", nameof(message)));
        }

        BrokerConnection? held;

        lock (_gate)
        {
            held = _connections.GetValueOrDefault(connectionHandle);
        }

        if (held is not null && !BrokerParts.Fits((held.Room, null)))
        {
            return Task.FromException(new ArgumentException(string.Create(CultureInfo.InvariantCulture, $"a parcel of {FailureException.ByteCountOf(held.Room)} leaves no byte of an envelope beside its credential"), nameof(message)));
        }

        // * copied as it is sent: the sender's buffer stays its own
        var copy = new TransportMessage(message.Bytes.ToArray(), false);

        _participant.Scheduler.Post(() =>
        {
            BrokerConnection? connection;

            lock (_gate)
            {
                connection = _connections.GetValueOrDefault(connectionHandle);
            }

            connection?.Send(copy);
        });

        return Task.CompletedTask;
    }

    /// <summary>
    /// Pauses a connection: its participant holds what comes for it, in order, its CLOSE behind what
    /// it holds, to <c>maximumHeldEnvelopeBytes</c>, past which that connection alone is lost; it
    /// never pauses its link, which carries other connections, so nothing of a pause reaches its
    /// peer (spec 15.12, 15.23). Nothing for a connection it does not hold.
    /// </summary>
    public void Pause(string connectionHandle)
    {
        // ! its own lock, never held as it tells, then the connection's flag
        BrokerConnection? connection;

        lock (_gate)
        {
            connection = _connections.GetValueOrDefault(connectionHandle);
        }

        connection?.Pause();
    }

    /// <summary>
    /// Resumes a connection: what its participant held handed on, in order, in a turn of its
    /// participant's, never within this call. Nothing for a connection it does not hold.
    /// </summary>
    public void Resume(string connectionHandle)
    {
        BrokerConnection? connection;

        lock (_gate)
        {
            connection = _connections.GetValueOrDefault(connectionHandle);
        }

        connection?.Resume();
    }

    /// <summary>Nothing is carried toward a client (spec 15.22): a command presenting ELSEWHERE fails before it goes.</summary>
    public bool CarriesCredential(string connectionHandle)
    {
        return false;
    }

    /// <summary>
    /// Whether it was given the procedures its connections take, on every name or on one (spec
    /// 9.11).
    /// </summary>
    public bool NamesProcedures()
    {
        return _procedures is not null || _proceduresByName.Count > 0;
    }

    /// <summary>
    /// Whether a connection takes a procedure: by the procedures given for the name its OPEN
    /// reached, else by <see cref="BrokerTransportServerOptions.Procedures"/>, every one when neither
    /// was given (spec 9.11, 15.18); none for a connection it does not hold.
    /// </summary>
    public bool TakesProcedure(string connectionHandle, ProcedureAddress address)
    {
        string? name;

        lock (_gate)
        {
            if (!_connections.TryGetValue(connectionHandle, out var connection))
            {
                return false;
            }

            name = connection.Name;
        }

        return ProceduresTaken.Takes(name is not null && _proceduresByName.TryGetValue(name, out var own) ? own : _procedures, address);
    }

    /// <summary>Whether a connection is secure: its own leg and its peer's, as its OPEN said (spec 15.22).</summary>
    public bool IsSecure(string connectionHandle)
    {
        lock (_gate)
        {
            return _isSecure && _connections.TryGetValue(connectionHandle, out var connection) && connection.IsPeerSecure;
        }
    }

    void IBrokerConnectionOwner.Opened(BrokerConnection connection)
    {
        if (_accepting.Remove(connection, out var timer))
        {
            timer.Dispose();
        }

        // * the handle drawn at the third leg, by the proven id and the rank it came at, never
        // given twice (spec 15.1, 0025)
        var arrival = Interlocked.Increment(ref _arrivals);

        connection.Arrival = arrival;
        connection.ConnectionHandle = string.Create(CultureInfo.InvariantCulture, $"type={Type};participant={connection.PeerId};ordinal={arrival}");

        lock (_gate)
        {
            _connections[connection.ConnectionHandle] = connection;
        }

        connection.Open();
        _listeners.Tell(Connection, connection.ConnectionHandle);
        Leave();
    }

    void IBrokerConnectionOwner.Delivered(BrokerConnection connection, TransportMessage message)
    {
        var received = message with { CallerAddress = new CallerAddress.Broker(connection.PeerId, Type) };

        _listeners.Tell(Message, (received, connection.ConnectionHandle ?? throw new UnreachableException()));
    }

    bool IBrokerConnectionOwner.Reported(BrokerConnection connection, Exception reason)
    {
        ListenerGuard.TellError(Error, (reason, connection.ConnectionHandle));

        return true;
    }

    bool IBrokerConnectionOwner.Ended(BrokerConnection connection, BrokerConnectionEnd end)
    {
        if (_accepting.Remove(connection, out var timer))
        {
            timer.Dispose();
        }

        var handle = connection.ConnectionHandle;

        lock (_gate)
        {
            _held.Remove(connection);

            if (handle is not null)
            {
                _connections.Remove(handle);
            }
        }

        // a half-open connection lost is reported with no handle, as its router was never told it
        if (end.Reported is { } reported)
        {
            ListenerGuard.TellError(Error, (reported, handle));
        }

        if (handle is not null)
        {
            _listeners.Tell(Close, (end.IsClean, handle));
        }

        Rejoin();

        return end.Reported is not null;
    }

    /// <summary>
    /// In its participant's turn: an OPEN, or what came to <paramref name="name"/>, one of its names,
    /// judged in the order spec 15.18 states; no parcel, or an OPEN that does not read, dropped and
    /// reported.
    /// </summary>
    internal void TakeOpen(string name, BrokerParcelReading reading)
    {
        if (reading.Parcel is not { } open)
        {
            _participant.Report(new InvalidDataException($"a message to the name {name} is no parcel: {reading.Why}"));

            return;
        }

        if (reading is { Verdict: ParcelVerdict.DoesNotRead, Parcel.Kind: BrokerParcelKinds.Open })
        {
            _participant.Report(new InvalidDataException($"an OPEN to the name {name} does not read, dropped: {reading.Why}"));

            return;
        }

        if (reading.Verdict != ParcelVerdict.Taken || open.Kind != BrokerParcelKinds.Open)
        {
            return;
        }

        // ! closed or never started, its name left held: another may serve it, whose ACCEPT a refusal would beat
        if (_life.ReadyState is ReadyState.Closed or ReadyState.Uninitialized && _participant.IsLeft(name))
        {
            _participant.AskLetGoAgain(name);

            return;
        }

        if (open.Layout != BrokerParcels.Layout)
        {
            Refuse((open, 426, "layout-refused"));

            return;
        }

        // * its id a token, since an OPEN whose id is no token does not read (spec 15.17)
        if (open.Bound < BrokerParcels.LeastBound)
        {
            Refuse((open, 400, "malformed"));

            return;
        }

        var handshake = BrokerHandshake.Of(open);

        // ! an OPEN whose id and half name a connection held, or an OPEN it holds, is a copy,
        // dropped in silence
        if (_held.Any((connection) =>
        {
            return connection.PeerId == handshake.Id && connection.Pair.Opener == open.Opener;
        }) || _opens.Any((held) =>
        {
            return held.Open.Id == handshake.Id && held.Open.Parcel.Opener == open.Opener;
        }))
        {
            return;
        }

        // * its participant's stop under way, what its broker hands it as it lets its names go, or
        // itself not open, a name granted while its start awaits another among them: refused, its
        // adapter still up (spec 15.18, 15.21)
        if (_participant.IsStopping || _life.ReadyState != ReadyState.Open || !IsPlaceFor(handshake.Id))
        {
            Refuse((open, 503, "busy"));

            // * a name its broker hands it still, though it wants it no more, a let-go of it having
            // failed: that let-go asked again (spec 15.18, 15.21)
            _participant.AskLetGoAgain(name);

            return;
        }

        // * its participant's link not up: held unanswered, its place taken, until that link is up
        // (spec 15.18, 15.21)
        if (!_participant.IsLinked)
        {
            lock (_gate)
            {
                _opens.Add((handshake, name));
            }

            return;
        }

        Accept(handshake, name);
    }

    /// <summary>
    /// In its participant's turn, as its link tells up: each OPEN it held answered, in the order it
    /// came, before any that comes later, its accept timeout running from its ACCEPT; none while its
    /// own stop is under way, which ends them (spec 15.18, 15.21).
    /// </summary>
    internal void AnswerHeld()
    {
        if (_life.ReadyState != ReadyState.Open)
        {
            return;
        }

        while (_opens.Count > 0)
        {
            var (open, name) = _opens[0];

            lock (_gate)
            {
                _opens.RemoveAt(0);
            }

            Accept(open, name);
        }
    }

    /// <summary>
    /// In its participant's turn: each OPEN it holds until its participant's link is up, refused 503
    /// <c>busy</c> where <paramref name="isRefused"/> says so, its participant's adapter up, and
    /// forgotten otherwise, telling nothing; no let-go asked for any (spec 15.18, 15.21).
    /// </summary>
    internal void EndHeld(bool isRefused)
    {
        List<(BrokerHandshake Open, string Name)> held;

        lock (_gate)
        {
            held = [.. _opens];
            _opens.Clear();
        }

        if (!isRefused)
        {
            return;
        }

        foreach (var (open, _) in held)
        {
            Refuse((open.Parcel, 503, "busy"));
        }
    }

    /// <summary>Whether its start is under way, its names not all settled: its participant's RESETs to its peers wait (spec 15.21).</summary>
    internal bool IsStarting
    {
        get
        {
            return _isStarting;
        }
    }

    /// <summary>
    /// In its participant's turn, as its link connects: its names subscribed, once its start asked
    /// them, never before; a name refused by its broker or by its adapter, or failed past its
    /// adapter's bound, reported in its adapter's words and left unheld until its next start, its
    /// group's next rejoin, or its participant's next link (spec 15.21).
    /// </summary>
    internal async Task Relink()
    {
        if (_life.ReadyState is ReadyState.Open or ReadyState.Connecting && _hasAsked)
        {
            await Join(false);
        }
    }

    /// <summary>
    /// In its participant's turn: a name of its own refused to a link or to its group's return, told
    /// here alone, for <paramref name="reason"/>; one judged once its stop began is told nowhere, as
    /// one that stop met, and a link's end that refused several is one refusal, reported once (spec
    /// 15.21).
    /// </summary>
    internal void Unserved(string name, Exception reason)
    {
        if (reason is BrokerDeniedException { InnerException: { } ending })
        {
            if (ReferenceEquals(ending, _ending))
            {
                return;
            }

            _ending = ending;
        }

        if (_life.ReadyState is ReadyState.Open or ReadyState.Connecting)
        {
            Report(new IOException($"the name {name} is not served: {reason.Message}", reason));
        }
    }

    /// <summary>
    /// In its participant's turn, as it stops: each name its broker holds or was asked to hold let
    /// go, its unsubscription made as it is called, a let-go under way joined, its served state kept
    /// so that its participant's next link serves it again; settles once its broker's word on each
    /// came (spec 15.21).
    /// </summary>
    internal Task LettingGo()
    {
        return Task.WhenAll(Leaving(NameLetGoCause.ParticipantStop));
    }

    /// <summary>What its participant ends no connection for, reported with none.</summary>
    internal void Report(Exception reason, bool isParticipantReport = false)
    {
        if (!isParticipantReport && _participant.IsDebugging)
        {
            _participant.Trace(new ParticipantDebugEvent { Event = "report", Report = reason.Message });
        }
        ListenerGuard.TellError(Error, (reason, null));
    }

    // the connections its third leg opened, never a half-open one
    private int OpenCount
    {
        get
        {
            lock (_gate)
            {
                return _connections.Count;
            }
        }
    }

    // the procedures given for each name, each checked, and each a name it serves (spec 9.12)
    private static FrozenDictionary<string, FrozenSet<ProcedureAddress>> ProceduresByNameOf(BrokerTransportServerOptions options)
    {
        var byName = new Dictionary<string, FrozenSet<ProcedureAddress>>(StringComparer.Ordinal);

        foreach (var (name, procedures) in options.ProceduresByName ?? new Dictionary<string, IReadOnlyCollection<ProcedureAddress>>())
        {
            if (!options.Names.Contains(name, StringComparer.Ordinal))
            {
                throw new ArgumentException($"a broker's server transport takes procedures for {name}, a name it does not serve (spec 9.12)", nameof(options));
            }

            ArgumentNullException.ThrowIfNull(procedures, nameof(options));
            byName[name] = ProceduresTaken.Of(procedures, ("a broker's server transport", nameof(options)));
        }

        return byName.ToFrozenDictionary(StringComparer.Ordinal);
    }

    // in its participant's turn: an OPEN to one of its names answered with an ACCEPT, its
    // connection half-open, holding its place and the name it reached, its accept timeout armed on
    // the clock given
    private void Accept(BrokerHandshake open, string name)
    {
        var connection = new BrokerConnection(_participant, new BrokerConnectionSetup
        {
            Owner = this,
            Opener = open.Parcel.Opener,
            Acceptor = _participant.DrawHalf(),
            PeerId = open.Id,
            PeerIncarnation = open.Incarnation,
            PeerBound = open.Bound,
            IsPeerSecure = open.Parcel.Has(BrokerParcelFlags.Secure),
            Name = name,
            Sent = 0,
            Awaited = 2,
            MaximumUnsentBytes = _maximumUnsentBytes,
            IsHalfOpen = true,
        });

        lock (_gate)
        {
            _held.Add(connection);
        }

        _participant.Hold(connection);
        _accepting[connection] = _participant.Clock.CreateTimer(
            (_) =>
            {
                _participant.Scheduler.Post(() =>
                {
                    // * forgotten, nothing told and nothing sent (spec 15.18)
                    if (connection.State == BrokerConnectionState.HalfOpen)
                    {
                        connection.Drop();
                    }
                });
            },
            null,
            _options.AcceptTimeout,
            Timeout.InfiniteTimeSpan);

        // * its first parcel, as each of its connection's: held to what may wait for its broker
        connection.Publish(new BrokerParcel
        {
            Kind = BrokerParcelKinds.Accept,
            Flags = _isSecure ? BrokerParcelFlags.Secure : (byte)0,
            Id = _participant.Id,
            Incarnation = _participant.Incarnation,
            Bound = _participant.ReceiveBound,
        });
    }

    // * in its participant's turn: past a bound, the oldest half-open connection's place taken, of
    // the OPEN's id first, then of every id, each OPEN it holds until its participant's link is up
    // counted as one; whether a place is left to the OPEN (spec 15.18)
    private bool IsPlaceFor(string id)
    {
        var ofId = _held.Count((connection) =>
        {
            return connection.PeerId == id;
        }) + _opens.Count((held) =>
        {
            return held.Open.Id == id;
        });

        // ! each bound read as it is reached: a place its id's bound took leaves the second
        if (ofId >= _options.MaximumConnectionsPerAddress && !TakePlaceOf(id))
        {
            return false;
        }

        return _held.Count + _opens.Count < _options.MaximumConnections || TakePlaceOf(null);
    }

    // * in its participant's turn: the place of the oldest half-open connection it holds, of `id`
    // where given, taken: the first its ACCEPTs drew, by its ordinal. Forgotten, telling nothing,
    // its accept timeout stopped, then a RESET of its pair to the inbox its OPEN named, before the
    // ACCEPT of the OPEN that takes it, so that its client learns at once (spec 15.18, after RFC
    // 4987 §3.4); whether there was one
    private bool TakePlaceOf(string? id)
    {
        // * an OPEN it holds until its participant's link is up first, the first that came: it holds
        // none once that link is up, and no connection before, so the two never meet. Refused 503, so
        // that its client learns at once, no let-go asked (spec 15.18, 15.21)
        var index = _opens.FindIndex((held) =>
        {
            return id is null || held.Open.Id == id;
        });

        if (index >= 0)
        {
            var (open, _) = _opens[index];

            lock (_gate)
            {
                _opens.RemoveAt(index);
            }

            Refuse((open.Parcel, 503, "busy"));

            return true;
        }

        var oldest = _held
            .Where((connection) =>
            {
                return connection.State == BrokerConnectionState.HalfOpen && (id is null || connection.PeerId == id);
            })
            .MinBy((connection) =>
            {
                return connection.Ordinal;
            });

        if (oldest is null)
        {
            return false;
        }

        oldest.Drop();
        _participant.Reset((oldest.PeerId, oldest.Pair));

        return true;
    }

    // in its participant's turn: an OPEN refused, to the inbox it names, and told (spec 15.1)
    private void Refuse((BrokerParcel Open, int Status, string Reason) refusal)
    {
        var (open, status, reason) = refusal;

        // what names no inbox, nor a half, is answered nowhere
        if (open.Id is not { } id || open.Opener == 0)
        {
            return;
        }

        var parcel = new BrokerParcel
        {
            Kind = BrokerParcelKinds.Refuse,
            Opener = open.Opener,
            Sequence = 1,
            Status = status,
            Layouts = status == 426 ? Layouts : null,
        };
        _participant.Send(new BrokerPublication
        {
            Topic = _participant.InboxOf(id),
            Payload = BrokerParcels.Write(parcel),
        }, parcel);
        _listeners.Tell(Refusal, new TransportServerRefusal { Address = id, Reason = reason, Status = status });
    }

    // in its participant's turn: its names subscribed, alone or in its group, all asked at once, each
    // counted once its broker holds it; refused or failed past its adapter's bound as it starts, its
    // start fails, and at a link anew or a rejoin, it is reported and left unheld, the gauge saying so
    private async Task Join(bool isStart)
    {
        if (_isFull)
        {
            return;
        }

        // * a name its broker holds already is asked nothing, one a let-go of it failed to let go
        // asked again, and one under way waited for (spec 15.21)
        var joining = _options.Names.Select((name) =>
        {
            return JoinOne(name, isStart);
        }).ToList();

        // ! a start fails at its first name refused, as soon as its broker refused it, the others
        // left to settle on their own, their failure observed
        foreach (var each in joining)
        {
            LateFailures.Observe(each);
        }

        while (joining.Count > 0)
        {
            var settled = await Task.WhenAny(joining);

            joining.Remove(settled);
            await settled;
        }
    }

    // in its participant's turn: one name subscribed; a subscription a let-go met, or one of a link
    // lost, settles unheld, never a failure, so that a start its participant's stop met settles
    // started, its name kept wanted for its participant's next link (spec 15.21)
    private async Task JoinOne(string name, bool isStart)
    {
        try
        {
            await _participant.Subscribe((name, _options.IsInGroup));
        }
        catch (Exception reason) when (!isStart)
        {
            Unserved(name, reason);
        }
        catch
        {
            // ! its start fails some turns later, by when its participant's next link may ask its names
            _hasAsked = false;

            throw;
        }
    }

    // in its participant's turn: each name its broker holds, or was asked to hold and has not
    // answered yet, let go for `cause`, each unsubscription made as it is called; one its broker
    // refuses to let go reported once, unless its link was lost meanwhile, and held still
    private List<Task> Leaving(NameLetGoCause cause)
    {
        // ! a list made here: each unsubscription asked of its adapter in this turn, before what
        // follows it
        return [.. _options.Names.Select((name) =>
        {
            return _participant.Unsubscribe((name, cause));
        })];
    }

    // * served in a group: its names left while it holds its bound of open connections, so its
    // capacity is its broker's placement, and a flood of OPENs never lets them go; a rejoin waiting
    // behind a let-go is cancelled by it, and a name a let-go of it failed to let go is asked again
    // at the next fill (spec 15.18)
    private void Leave()
    {
        if (!_options.IsInGroup || _isFull || OpenCount < _options.MaximumConnections)
        {
            return;
        }

        _isFull = true;

        // * counted until its UNSUBACK came
        _ = Leaving(NameLetGoCause.Full);
    }

    // served in a group: its names served again once it holds fewer open connections than its bound
    private void Rejoin()
    {
        if (!_isFull || OpenCount >= _options.MaximumConnections)
        {
            return;
        }

        _isFull = false;

        if (_life.ReadyState == ReadyState.Open && _participant.IsLinked)
        {
            _participant.Scheduler.Cover(Join(false));
        }
    }
}
