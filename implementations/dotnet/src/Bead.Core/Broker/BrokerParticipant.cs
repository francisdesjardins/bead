using System.Buffers.Binary;
using System.Globalization;
using System.Runtime.ExceptionServices;
using System.Security.Cryptography;

namespace Bead;

/// <summary>How a broker's participant is built (spec 15.21, 15.23).</summary>
public sealed record BrokerParticipantOptions
{
    /// <summary>The first token of every topic, one for every participant of a deployment: <c>bead</c> unless told; a token.</summary>
    public string Root { get; init; } = "bead";

    /// <summary>What its stack runs on, the rate of parts and a server's accept timeout among them; the system's clock when none.</summary>
    public TimeProvider? Clock { get; init; }

    /// <summary>
    /// How long a connection is silent before it is pinged, and a ping unanswered before it is
    /// closed with 4001 (spec 15.21): 30 seconds unless told, or
    /// <see cref="Timeout.InfiniteTimeSpan"/>, never; on its platform's clock, whatever clock it is
    /// given (0011).
    /// </summary>
    public TimeSpan Heartbeat { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>What it holds in parts across its connections (spec 15.23): 268,435,456 bytes unless told.</summary>
    public long HeldBytesBudget { get; init; } = 268_435_456;

    /// <summary>
    /// What it holds of the envelopes of one connection its router paused, past which it loses that
    /// connection, a CLOSE of 4000 (spec 15.12, 15.23): a whole number above 0, charged to no budget
    /// of its parts. Each connection's <c>maximumUnsentBytes</c>, its transport's, unless told: the
    /// most a conforming peer has under way on it.
    /// </summary>
    public long? MaximumHeldEnvelopeBytes { get; init; }

    /// <summary>One envelope's parts together (spec 15.23): the router's <c>maximumEnvelopeBytes</c> unless told, at its default.</summary>
    public long MaximumEnvelopePartsBytes { get; init; } = RouterLimits.Default.MaximumEnvelopeBytes;

    /// <summary>The slowest parts may come, in bytes a second, once the grace passed since an envelope's first (spec 15.12): 240 unless told; a whole number above 0.</summary>
    public int MinimumBodyBytesPerSecond { get; init; } = ServerBounds.MinimumBodyBytesPerSecond;

    /// <summary>How long an envelope's parts come before their rate is held (spec 15.12): 5 seconds unless told; never is refused.</summary>
    public TimeSpan BodyGracePeriod { get; init; } = ServerBounds.BodyGracePeriod;

    /// <summary>The delivery its application requires: an adapter that gives less is refused as it is built (spec 15.19); none when none.</summary>
    public BrokerDelivery? RequireDelivery { get; init; }

    /// <summary>
    /// How its link connects again once lost, each time a new incarnation (spec 15.21), as a
    /// transport client's reconnection takes it: a second between attempts unless told, a fixed
    /// delay held as it is built whatever <see cref="Reconnects"/>; its attempts without end unless
    /// <see cref="TransportClientReconnectOptions.MaximumAttempts"/> bounds them; its token read
    /// before each attempt and during each wait, an attempt under way not cut short; a wait of zero
    /// none, its next attempt in a later turn of its scheduler; its tap told each wait. A link it
    /// brought, lost before its up or within a second of it, is no attempt that failed: the attempts
    /// and their delays begin anew behind it, after a wait of a second, or of the fixed delay where
    /// that is longer, which its tap is told as attempt 0 and the delay's resolver is not asked for.
    /// A stop ends it at once, in a wait or once its attempt under way failed, no wait told after it,
    /// the stop its cause. Once it ends it is reported through <see cref="BrokerParticipant.Error"/>,
    /// what ended it the inner exception, and the next start or connect links it anew.
    /// </summary>
    public TransportClientReconnectOptions? Reconnect { get; init; }

    /// <summary>
    /// Whether its link connects again once lost, as <see cref="Reconnect"/> says: true unless told;
    /// false leaves it down, reported, until a start or a connect links it anew.
    /// </summary>
    public bool Reconnects { get; init; } = true;

    /// <summary>Where its state is touched, one turn at a time: one of its own when none; the tests' way to share one with a broker in memory.</summary>
    internal SerialScheduler? Scheduler { get; init; }

    /// <summary>The platform's clock its own bounds of a platform run on: <c>TimeProvider.System</c> unless a test replaces it.</summary>
    internal TimeProvider? Platform { get; init; }
}

/// <summary>Why a participant lets a name go (spec 15.18, 15.21).</summary>
internal enum NameLetGoCause
{
    /// <summary>Its server's transport stops: the name wanted no more.</summary>
    Stop,

    /// <summary>Its server's transport holds <c>maximumConnections</c>: the name wanted no more until it holds fewer.</summary>
    Full,

    /// <summary>The participant stops: the name kept wanted for its next link.</summary>
    ParticipantStop,

    /// <summary>An OPEN refused 503 for a name held still, which a let-go of it failed to let go: its failure reported no more.</summary>
    Again,
}

/// <summary>
/// One link of a side to a broker (spec 15.16, 15.21), over its adapter: its inbox, the topic every
/// parcel of its connections reaches, subscribed as its link starts, before anything of it goes;
/// its incarnation, 16 bytes drawn from a cryptographic source each time its link connects, which
/// keeps no broker session; the connections of its client and server transports, by the pair of
/// halves their ends drew; its will, a GONE its broker publishes where its adapter offers one; and
/// the heartbeat of each connection. When its link goes down it closes each connection, unclean,
/// and connects again as another incarnation, its inbox and names subscribed anew before anything
/// goes, then resets each peer it held a connection with; when another link of its id takes its
/// link over, it closes each connection alike, reports it, and connects no more until it is started
/// again, so that two holders of one id never take each other over without end. Its stop ends its
/// link in place, each connection closed with 1001 and no will gone, and what is under way with it;
/// its next link, at its application's word, is another incarnation, its transports kept. Its
/// dispose is final.
/// </summary>
public sealed class BrokerParticipant : IAsyncDisposable
{
    private readonly IBrokerAdapter _adapter;
    private readonly BrokerParticipantOptions _options;
    // * the platform's clock its own bounds of a platform run on: each connection's heartbeat
    private readonly TimeProvider _platform;
    private readonly TimeProvider _clock;
    // where its state is touched, one turn at a time
    private readonly SerialScheduler _scheduler;
    private readonly Lock _gate = new();
    // the connections held, by their pair
    private readonly Dictionary<(ulong Opener, ulong Acceptor), BrokerConnection> _connections = [];
    // the connects awaiting their ACCEPT or REFUSE, by their opener's half
    private readonly Dictionary<ulong, BrokerPendingConnect> _connects = [];
    // in its turn: each connect whose link was lost before its OPEN's word came, which that word ends
    private readonly HashSet<BrokerPendingConnect> _unsaid = [];
    // the server transports over it, by each name they serve
    private readonly Dictionary<string, BrokerTransportServer> _names = new(StringComparer.Ordinal);
    private readonly List<BrokerTransportServer> _servers = [];
    // ! the last server transport disposed, told while none stands: what this participant's stop
    // reports reaches its server's listeners still (spec 15.21)
    private BrokerTransportServer? _last;
    // the peers' departures it asked, by the peer's id: the connections each counts, and whether its
    // broker holds it
    private readonly Dictionary<string, Departure> _departures = new(StringComparer.Ordinal);
    private readonly BrokerBudget _budget;
    // the receive bound its inbox takes, asked of its adapter once, as it is built
    private readonly long _receiveBound;
    private Task? _starting;
    // its link taken over by another of its id: fenced, until its application starts it again
    private bool _isTakenOver;
    // its link went down as it connected: that attempt fails, rather than call it linked
    private bool _isDownAsItLinks;
    // ! each loss its adapter told, counted as it tells it, and each its turns took: a call its
    // adapter fails between the two is judged on a lost link, as one failed after that loss's turn
    // is (spec 15.24); under its gate
    private long _downsHeard;
    private long _downsTaken;
    // its link went down as it stopped, held until its stop settles: a let-go that fails then is that
    // loss, never reported (spec 15.21); set under its gate
    private bool _isDownAsItStops;
    // what gives up the reconnection under way, as its link is taken over
    private CancellationTokenSource? _relinking;
    private TaskCompletionSource _live = new(TaskCreationOptions.RunContinuationsAsynchronously);
    // ! the current stop's record, which each operation captures at its call; renewed under its gate
    // as its stop settles, the former never disposed, an operation holding it still
    private BrokerStopRecord _current = new();
    // its stop under way, and its dispose come: a start in either is its application's misuse
    private bool _isStopping;
    private bool _isDisposed;
    // its adapter's start under way, which its stop awaits before it stops its adapter; touched in its turn alone
    private Task? _adapterStart;
    // its adapter's stop that ended a failed attempt's link, which its stop awaits beside its start;
    // touched in its turn alone (spec 15.21)
    private Task? _adapterEnd;
    // its reconnection under way, which its stop awaits before it tells stopped, so that its end is
    // reported first; set under its gate (spec 15.21)
    private Task? _reconnection;
    // * its adapter up: its start settled in the attempt under way, its link not lost and its stop
    // not asked since, so that an OPEN its server's transports hold can be refused; touched in its
    // turn alone (spec 15.21)
    private bool _isAdapterUp;
    // in its turn: whether the link holds its inbox and asks its names
    private bool _areNamesAsked;
    // its last stop's end, which a stop called before its next link's start shares; set under its gate
    private Task? _stopped;
    // its dispose's end, which every later dispose shares; set under its gate
    private Task? _disposed;
    // each peer whose CLOSE or RESET its broker did not take as it last stopped, reset at its next link, with the
    // name its OPEN came to, none at its opener; touched in its turn alone
    private readonly List<(string? Name, (string PeerId, (ulong Opener, ulong Acceptor) Pair) Peer)> _unreset = [];
    // * whether a reconnection brought its link, no start nor connect, and when that link told up, on its clock (spec
    // 15.21); touched in its turn alone
    private bool _isBrought;
    private long _upAt;
    // what hears its adapter, let go of as it is disposed
    private readonly Action<BrokerMessage> _hearMessage;
    private readonly Action<BrokerDown> _hearDown;
    private long _ordinal;
    private UInt128 _incarnation;
    // ! the names its broker holds, by their group, as it was told: what its pull and each server's
    // gauge read, from any thread, under its gate; written in its turn alone
    private readonly Dictionary<string, string?> _heldNames = new(StringComparer.Ordinal);
    // * the names its broker held as its link connected, by their group, in the order it acknowledged
    // them: told as that link tells up, just before it, to a listener come meanwhile among them, and
    // none once it is lost or stopped (debugging 13.5); kept whether or not its trace is watched, in
    // its turn alone
    private readonly List<(string Name, string? Group)> _heldForUp = [];
    // what it knows of each name its server's transports serve, read and written in its turn alone
    private readonly Dictionary<string, NameRecord> _records = new(StringComparer.Ordinal);
    // * what releases each of its names' operations whose adapter's answer it awaits, all of them
    // released as it sees their link end, in its turn alone (spec 15.21)
    private readonly HashSet<TaskCompletionSource> _awaited = [];
    // * the link its names' operations are judged by: moved as a link starts, as one is lost, and
    // as its stop ends one once each let-go it awaits settled (spec 15.21)
    private long _linkEpoch;

    /// <summary>
    /// A participant over <paramref name="adapter"/>, not yet started. An adapter whose id is no
    /// token, a root that is none, or an adapter that delivers at most once where at least once is
    /// required, is an <see cref="ArgumentException"/>; a bound out of its range, or a fixed
    /// reconnection delay out of bounds, an <see cref="ArgumentOutOfRangeException"/> naming it.
    /// </summary>
    public BrokerParticipant(IBrokerAdapter adapter, BrokerParticipantOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(adapter);

        var given = options ?? new BrokerParticipantOptions();

        if (!BrokerParcels.IsToken(adapter.Id))
        {
            throw new ArgumentException($"a participant's id is a token of base64url's alphabet, 1 to 64 characters, not \"{adapter.Id}\"", nameof(adapter));
        }

        if (!BrokerParcels.IsToken(given.Root))
        {
            throw new ArgumentException($"a participant's root is a token of base64url's alphabet, 1 to 64 characters, not \"{given.Root}\"", nameof(options));
        }

        if (given.RequireDelivery == BrokerDelivery.AtLeastOnce && adapter.Delivery == BrokerDelivery.AtMostOnce)
        {
            throw new ArgumentException($"its application requires delivery at least once, and the adapter of {adapter.Id} gives it at most once", nameof(options));
        }

        ServerBounds.AssertCount((nameof(BrokerParticipantOptions.HeldBytesBudget), given.HeldBytesBudget));

        if (given.MaximumHeldEnvelopeBytes is { } maximumHeldEnvelopeBytes)
        {
            ServerBounds.AssertCount((nameof(BrokerParticipantOptions.MaximumHeldEnvelopeBytes), maximumHeldEnvelopeBytes));
        }

        ServerBounds.AssertCount((nameof(BrokerParticipantOptions.MaximumEnvelopePartsBytes), given.MaximumEnvelopePartsBytes));
        ServerBounds.AssertCount((nameof(BrokerParticipantOptions.MinimumBodyBytesPerSecond), given.MinimumBodyBytesPerSecond));

        // * asked by its inbox's topic, which a broker that counts a packet's every byte needs
        var receiveBound = Math.Min(adapter.ReceiveBound([given.Root, "i", adapter.Id]), BrokerParcels.LargestBound);

        if (receiveBound < BrokerParcels.LeastBound)
        {
            throw new ArgumentException(string.Create(CultureInfo.InvariantCulture, $"a participant's inbox takes a parcel of 1,024 bytes at least, and the adapter of {adapter.Id} takes {receiveBound}"), nameof(adapter));
        }

        // * a fixed delay held as it is given, whether or not it reconnects (spec 1.4)
        TransportReconnection.Held(given.Reconnect ?? new TransportClientReconnectOptions());

        _options = given with
        {
            Heartbeat = Clocks.AssertHeld(("a heartbeat", nameof(BrokerParticipantOptions.Heartbeat)), given.Heartbeat),
            BodyGracePeriod = Clocks.AssertHeldFinite((nameof(BrokerParticipantOptions.BodyGracePeriod), nameof(BrokerParticipantOptions.BodyGracePeriod)), given.BodyGracePeriod),
        };
        _adapter = adapter;
        _receiveBound = receiveBound;
#pragma warning disable RS0030 // the platform's clock, read where the stack starts and held there
        _platform = _options.Platform ?? TimeProvider.System;
#pragma warning restore RS0030
        _clock = _options.Clock ?? _platform;
        _scheduler = _options.Scheduler ?? new SerialScheduler();
        _budget = new BrokerBudget(_options.HeldBytesBudget);
        PartsBounds = new BrokerPartsBounds
        {
            MaximumEnvelopePartsBytes = _options.MaximumEnvelopePartsBytes,
            MinimumBodyBytesPerSecond = _options.MinimumBodyBytesPerSecond,
            BodyGracePeriod = _options.BodyGracePeriod,
            Budget = _budget,
            Clock = _clock,
        };
        _hearMessage = (message) =>
        {
            _scheduler.Post(() =>
            {
                Take(message);
            });
        };
        _hearDown = (down) =>
        {
            // * counted as its adapter tells it: what that adapter fails after it is judged on a lost
            // link, though its turn comes later (spec 15.24)
            lock (_gate)
            {
                _downsHeard += 1;
                _scheduler.Post(() =>
                {
                    lock (_gate)
                    {
                        _downsTaken += 1;
                    }

                    LinkDown(down);
                });
            }
        };
        adapter.Message += _hearMessage;
        adapter.Down += _hearDown;
    }

    /// <summary>
    /// What it reports of its own: a message to it that is no parcel, or an OPEN that does not read,
    /// which it drops; a parcel of no connection its broker refused, naming the refusal; its link
    /// given up on, or its link taken over (spec 15.1).
    /// </summary>
    public event Action<Exception>? Error;

    /// <summary>The trace of parcels (debugging 13), synchronous on its scheduler, each listener guarded.</summary>
    public event Action<ParticipantDebugEvent>? Debug;

    /// <summary>Whether anyone listens to the trace.</summary>
    public bool IsDebugging
    {
        get
        {
            return Debug is not null;
        }
    }

    /// <summary>The names its broker holds, read by pull.</summary>
    public IReadOnlySet<string> Names
    {
        get
        {
            lock (_gate)
            {
                return new HashSet<string>(_heldNames.Keys, StringComparer.Ordinal);
            }
        }
    }

    // ! called only behind IsDebugging: no record or listener snapshot while nobody watches
    internal void Trace(ParticipantDebugEvent debugEvent)
    {
        var listeners = Debug;

        if (listeners is null)
        {
            return;
        }

        foreach (var listener in listeners.GetInvocationList())
        {
            try
            {
                ((Action<ParticipantDebugEvent>)listener)(debugEvent);
            }
            catch (Exception reason)
            {
                // a debug listener's own error never becomes another report event
                TellError(reason);
            }
        }
    }

    // each error listener within a guard that drops what it throws, the listeners after it told:
    // an error listener cannot fail its participant (spec 15.1)
    private void TellError(Exception reason)
    {
        ListenerGuard.TellError(Error, reason);
    }

    internal long DrawOrdinal()
    {
        return ++_ordinal;
    }

    internal void TraceParcel(BrokerParcel? parcel, ParticipantDebugEvent debugEvent)
    {
        if (parcel is null)
        {
            Trace(debugEvent);
            return;
        }

        var kind = parcel.Kind;
        var readsBody = debugEvent.Verdict != ParcelVerdict.DoesNotRead;
        var isOpening = readsBody && kind is BrokerParcelKinds.Open or BrokerParcelKinds.Accept;
        var isData = readsBody && parcel.Layout == BrokerParcels.Layout && kind == BrokerParcelKinds.Data;
        var namesIdentity = readsBody && (isOpening || kind == BrokerParcelKinds.Gone);
        Trace(debugEvent with
        {
            Layout = parcel.Layout,
            Kind = kind >= 0x80 ? string.Create(CultureInfo.InvariantCulture, $"advisory {kind}") : BrokerParcels.NameOf(kind),
            Flags = debugEvent.Flags ?? parcel.Flags,
            Sequence = parcel.Sequence,
            Opener = parcel.Opener.ToString("x16", CultureInfo.InvariantCulture),
            Id = namesIdentity ? parcel.Id : null,
            Incarnation = namesIdentity ? parcel.Incarnation?.ToString("x32", CultureInfo.InvariantCulture) : null,
            Bound = isOpening ? parcel.Bound : null,
            Secure = isOpening && parcel.Bound is not null ? parcel.Has(BrokerParcelFlags.Secure) : null,
            Status = readsBody && kind == BrokerParcelKinds.Refuse ? parcel.Status : null,
            CarriedBytes = isData ? parcel.Carried.Length : null,
            More = isData ? parcel.Has(BrokerParcelFlags.More) : null,
            HasCredential = isData ? parcel.Has(BrokerParcelFlags.Credential) : null,
            Answers = readsBody && kind == BrokerParcelKinds.Pong ? parcel.Answers : null,
            Code = readsBody && kind == BrokerParcelKinds.Close ? parcel.Code : null,
        });
    }

    private void Transition(string state, IReadOnlyList<long>? ended = null)
    {
        if (IsDebugging)
        {
            Trace(new ParticipantDebugEvent { Event = "link", State = state, Ended = ended, Incarnation = Incarnation.ToString("x32", CultureInfo.InvariantCulture) });
        }
    }

    /// <summary>The identity its broker authenticates its link by: its adapter's.</summary>
    public string Id
    {
        get
        {
            return _adapter.Id;
        }
    }

    /// <summary>The first token of each of its topics.</summary>
    public string Root
    {
        get
        {
            return _options.Root;
        }
    }

    /// <summary>What its stack runs on: the clock its options gave, the system's when none.</summary>
    public TimeProvider Clock
    {
        get
        {
            return _clock;
        }
    }

    /// <summary>Whether its link is up, its <c>up</c> told: its inbox and the names it asks before <c>up</c> subscribed, and not lost since.</summary>
    public bool IsLinked
    {
        get
        {
            lock (_gate)
            {
                return _live.Task.IsCompletedSuccessfully;
            }
        }
    }

    /// <summary>
    /// Whether its stop is under way, from its call to its settle, or it is disposed: an OPEN that
    /// comes then is refused 503 <c>busy</c> (spec 15.18, 15.21).
    /// </summary>
    internal bool IsStopping
    {
        get
        {
            lock (_gate)
            {
                return _isStopping || _isDisposed;
            }
        }
    }

    /// <summary>
    /// In its turn: whether its adapter is up, its start settled in the attempt under way, and its
    /// link neither lost nor stopped since: an OPEN its server's transports hold until its link is up
    /// is refused 503 then, and forgotten otherwise (spec 15.21).
    /// </summary>
    internal bool IsAdapterUp
    {
        get
        {
            return _isAdapterUp;
        }
    }

    internal SerialScheduler Scheduler
    {
        get
        {
            return _scheduler;
        }
    }

    internal IBrokerAdapter Adapter
    {
        get
        {
            return _adapter;
        }
    }

    internal BrokerPartsBounds PartsBounds { get; }

    // what one connection its router paused holds at most; its own maximumUnsentBytes when none
    internal long? MaximumHeldEnvelopeBytes
    {
        get
        {
            return _options.MaximumHeldEnvelopeBytes;
        }
    }

    internal TimeSpan HeartbeatPeriod
    {
        get
        {
            return _options.Heartbeat;
        }
    }

    // the platform's clock its connections' heartbeats run on
    internal TimeProvider Platform
    {
        get
        {
            return _platform;
        }
    }

    /// <summary>Its incarnation, drawn as its link last connected.</summary>
    public UInt128 Incarnation
    {
        get
        {
            lock (_gate) { return _incarnation; }
        }
        private set
        {
            lock (_gate) { _incarnation = value; }
        }
    }

    /// <summary>The receive bound it announces: what its adapter's inbox takes whole, as its field holds it.</summary>
    internal long ReceiveBound
    {
        get
        {
            return _receiveBound;
        }
    }

    /// <summary>What it holds in parts across its connections.</summary>
    internal long PartsBytes
    {
        get
        {
            return _budget.Held;
        }
    }

    /// <summary>The peers' departures its broker holds a subscription to, never one asked and not answered, nor one refused.</summary>
    internal int Departures
    {
        get
        {
            return _departures.Values.Count((departure) =>
            {
                return departure.IsHeld;
            });
        }
    }

    /// <summary>
    /// What it holds: <c>connections</c>, those of its transports open, and <c>halfOpen</c>, those
    /// whose third leg has not come; <c>partsBytes</c>, what it holds in parts, and
    /// <c>unsentBytes</c>, what waits for its broker, with the largest of each one connection holds;
    /// <c>departures</c>, the peers' departures its broker holds a subscription to. The ceiling of
    /// <c>unsentBytes</c> is the sum of its connections' <c>maximumUnsentBytes</c>, and that of
    /// <c>largestUnsentBytes</c> that of the connection with the most unsent bytes, the smallest
    /// among connections tied (debugging 13.8).
    /// </summary>
    public Gauges Gauges()
    {
        // * counts read as they stand, from any thread: each one its turn's last word
        lock (_gate)
        {
            var held = _connections.Values.ToList();
            var ceilings = new Dictionary<string, long>
            {
                ["largestPartsBytes"] = PartsBounds.MaximumEnvelopePartsBytes,
                ["partsBytes"] = _budget.Budget,
            };
            long unsentCeiling = 0;
            BrokerConnection? largest = null;
            foreach (var connection in held)
            {
                unsentCeiling = unsentCeiling > long.MaxValue - connection.MaximumUnsentBytes ? long.MaxValue : unsentCeiling + connection.MaximumUnsentBytes;
                // * a tie goes to the smallest ceiling
                if (largest is null || connection.UnsentBytes > largest.UnsentBytes || (connection.UnsentBytes == largest.UnsentBytes && connection.MaximumUnsentBytes < largest.MaximumUnsentBytes))
                {
                    largest = connection;
                }
            }
            if (largest is not null)
            {
                ceilings["unsentBytes"] = unsentCeiling;
                ceilings["largestUnsentBytes"] = largest.MaximumUnsentBytes;
            }

            return new Gauges
            {
                Counts = new Dictionary<string, long>
                {
                    ["connections"] = held.Count((connection) =>
                    {
                        return connection.State == BrokerConnectionState.Open;
                    }),
                    ["departures"] = Departures,
                    ["halfOpen"] = held.Count((connection) =>
                    {
                        return connection.State == BrokerConnectionState.HalfOpen;
                    }),
                    ["largestPartsBytes"] = held.Select((connection) =>
                    {
                        return connection.PartsBytes;
                    }).DefaultIfEmpty().Max(),
                    ["largestUnsentBytes"] = held.Select((connection) =>
                    {
                        return connection.UnsentBytes;
                    }).DefaultIfEmpty().Max(),
                    ["partsBytes"] = PartsBytes,
                    ["unsentBytes"] = held.Sum((connection) =>
                    {
                        return connection.UnsentBytes;
                    }),
                },
                Ceilings = ceilings,
            };
        }
    }

    /// <summary>
    /// A server transport over it, serving <see cref="BrokerTransportServerOptions.Names"/>; a name
    /// they give twice, or one another of its server transports has until its dispose settles, is
    /// an <see cref="ArgumentException"/> (spec 15.16). A name its broker refuses to let go is
    /// freed by this participant's stop. Its <see cref="BrokerTransportServer.Error"/> tells each
    /// report of this participant too, after its own dispose as well.
    /// </summary>
    public BrokerTransportServer Server(BrokerTransportServerOptions options)
    {
        var server = new BrokerTransportServer(this, options);

        lock (_gate)
        {
            foreach (var name in server.Names)
            {
                if (_names.ContainsKey(name))
                {
                    throw new ArgumentException($"the name {name} is served already by a server transport of this participant", nameof(options));
                }
            }

            foreach (var name in server.Names)
            {
                _names[name] = server;
            }

            _servers.Add(server);
            _last = null;
        }

        return server;
    }

    internal void GiveBack(BrokerTransportServer server)
    {
        lock (_gate)
        {
            foreach (var name in server.Names)
            {
                if (_names.GetValueOrDefault(name) == server)
                {
                    _names.Remove(name);
                }
            }

            // ! a later dispose of it gives nothing back
            if (_servers.Remove(server) && _servers.Count == 0)
            {
                _last = server;
            }
        }
    }

    /// <summary>A client transport over it, of one connection at a time.</summary>
    public BrokerTransportClient Client(BrokerTransportClientOptions? options = null)
    {
        return new BrokerTransportClient(this, options);
    }

    /// <summary>
    /// Starts its link: its incarnation drawn, its adapter started, its will set where it offers
    /// one, its inbox subscribed and the names of its server transports that serve; settles once all
    /// of it is held. A second start shares the first, or starts anew once the first failed, once its
    /// link went down and stays down, once its link was taken over, its application's start lifting
    /// the fence a takeover set, or once its stop settled: another incarnation, its transports kept,
    /// each peer whose CLOSE its broker did not take as it stopped reset (spec 15.21). Refused with
    /// an <see cref="InvalidOperationException"/> while its stop is under way, and with an
    /// <see cref="ObjectDisposedException"/> once it is disposed, before anything moves.
    /// </summary>
    public Task Start()
    {
        return Starting(null);
    }

    // its start; for a connect, given the stop's record it captured, failed once that stop came, so
    // that a connect a stop overtook links nothing after it
    private Task Starting(BrokerStopRecord? captured)
    {
        lock (_gate)
        {
            if (_isDisposed)
            {
                return Task.FromException(DisposedRefusal());
            }

            if (_isStopping)
            {
                return Task.FromException(new InvalidOperationException($"the participant {Id} is stopping"));
            }

            if (captured is { IsMarked: true })
            {
                return Task.FromException(StoppedAsItStarted());
            }

            // * its application's start lifts the fence a takeover set
            _isTakenOver = false;

            // * one attempt shared; one that failed is let go, so the next starts another
            if (_starting is null || _starting.IsFaulted || _starting.IsCanceled)
            {
                var record = _current;

                // * a link starts: the last stop is shared no more, and a stop called from now on
                // stops this link
                _stopped = null;

                // ! behind the turn under way, which may be its last link's loss still being told
                _starting = _scheduler.RunBehind(() =>
                {
                    // * a start or a connect links it, no reconnection
                    _isBrought = false;

                    return Link(record);
                });
            }

            return _starting;
        }
    }

    /// <summary>
    /// Ends its link in place, and with it what is under way as it is called (spec 15.21): its link
    /// down from its call; in its turn, lets go of each name its broker holds or was asked to hold
    /// on the link, each kept wanted for its next link, then closes each of its connections with a
    /// CLOSE of 1001; gives up its link's start under way and awaits it, then awaits its broker's
    /// word on each name, within its adapter's bound, refusing 503 <c>busy</c> an OPEN its broker
    /// hands it meanwhile, a <c>names</c> event told for each name let go; refuses 503 <c>busy</c>
    /// each OPEN its server's transports hold until its link is up where its adapter is up, and
    /// forgets them otherwise; then stops its adapter,
    /// which sends those CLOSEs, then has its broker let go of each subscription of its link, before
    /// it ends the link, so its broker publishes no will of a link it held and hands it nothing once
    /// it settled. A name its broker refuses to let go is reported, unless its link was lost
    /// meanwhile, and stays held until it stopped. A connect awaiting its link, answer or opening
    /// fails at once, stopped as it connected unless another end came first. A reconnection ends
    /// at once, the stop its cause only where it came first.
    /// Once it settled, its start, a server's start over it, or a client's connect or reconnection
    /// over it links it anew as another incarnation, its transports kept, and resets each peer whose
    /// CLOSE its broker did not take. A stop called again before its next link's start settles with
    /// the first, and tells nothing; a participant no longer in use is disposed. An adapter that
    /// awaits its participant's stop from within one of its own calls waits on itself.
    /// </summary>
    public Task Stop()
    {
        BrokerStopRecord record;
        TaskCompletionSource ending;
        bool isLinked;

        lock (_gate)
        {
            // * a stop under way, or one settled with no link started since: this one settles with it
            if (_stopped is not null)
            {
                return _stopped;
            }

            record = _current;
            record.Mark();

            // * a link up as it is called lets its names go; one not up lets go of nothing, its
            // adapter's start, given up, ending with what it brought up
            isLinked = _live.Task.IsCompletedSuccessfully;

            if (!_isDisposed)
            {
                _isStopping = true;
            }

            // ! a start shared no more, and its link down at once: a link up before the stop is the
            // next start's to make anew
            _starting = null;
            _live.TrySetCanceled();
            _live = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            ending = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _stopped = ending.Task;
        }

        // * outside its gate: no callback of its signals runs under it
        _ = Ending((ending, (record, isLinked)));

        return ending.Task;
    }

    // its stop's body: its signals cancelled right after its mark, its start under way given up, its
    // names let go where its link was up as it was called, its connections closed, its link ended;
    // its record renewed, unless it is disposed, then its end settled whatever the turn did, so that
    // no later stop waits for ever and a start made as it settles links anew
    private async Task Ending((TaskCompletionSource Ended, (BrokerStopRecord Record, bool IsLinked) Stopped) stop)
    {
        var (ended, (record, isLinked)) = stop;

        try
        {
            await record.Cancel();
            await Unlinking(isLinked);
            Renew();
            ended.SetResult();
        }
        catch (Exception reason)
        {
            Renew();
            ended.SetException(reason);
        }
    }

    // its stop settled: a record of its own for the next, unless it is disposed
    private void Renew()
    {
        lock (_gate)
        {
            _isDownAsItStops = false;

            if (!_isDisposed)
            {
                _isStopping = false;
                _current = new BrokerStopRecord();
            }
        }
    }

    // in its turn: each name its broker holds or was asked to hold let go, where its link was up as
    // it was called, then its connections closed with 1001, each CLOSE handed to its adapter before
    // its stop, its connects failed; then its adapter's start under way awaited, its broker's word on
    // each name awaited, then its adapter stopped once; each peer whose CLOSE its broker did not take
    // kept for its next link, and its server transports kept, their names held no more
    private Task Unlinking(bool isLinked)
    {
        return _scheduler.Run(async () =>
        {
            List<BrokerTransportServer> serving;
            Task? reconnection;
            List<string> unheld;

            lock (_gate)
            {
                serving = [.. _servers];
                unheld = [.. _records.Keys.Where((name) => { return !_names.ContainsKey(name); })];
                reconnection = _reconnection;
            }

            // ! its names first, in this turn: each unsubscription taking effect as it is called, so
            // its broker reads it before each CLOSE, and once it let a name go an OPEN to it goes
            // elsewhere (spec 15.21)
            var letting = isLinked
                ? serving.Select((server) =>
                {
                    return server.LettingGo();
                }).Concat(unheld.Select((name) =>
                {
                    return Unsubscribe((name, NameLetGoCause.ParticipantStop));
                })).ToList()
                : [];
            // * each OPEN its server's transports hold until its link is up: refused 503 at its call
            // while its adapter is up, handed before its stop, forgotten otherwise, telling nothing
            // (spec 15.21)
            var isAdapterUp = _isAdapterUp;

            _isAdapterUp = false;

            foreach (var server in serving)
            {
                server.EndHeld(isAdapterUp);
            }

            var ended = IsDebugging ? _connections.Values.Select((connection) => { return connection.Ordinal; }).ToArray() : null;
            var closing = new List<((string? Name, (string PeerId, (ulong Opener, ulong Acceptor) Pair) Peer) Unreset, Task<BrokerPublished> Published)>();

            foreach (var connection in _connections.Values.ToList())
            {
                if (connection.Close((1001, false)) is { } published)
                {
                    closing.Add(((connection.Name, (connection.PeerId, connection.Pair)), published));
                }
            }

            // * the RESETs a server's start still held go beside those CLOSEs, on the link that is up, and
            // each its broker does not take waits for its next link as they do
            if (isLinked)
            {
                foreach (var unreset in _unreset)
                {
                    var (publication, parcel) = ResetOf(unreset.Peer);

                    closing.Add((unreset, Publish(publication, parcel)));
                }

                _unreset.Clear();
            }

            foreach (var pending in _connects.Values.Concat(_unsaid).ToList())
            {
                pending.Fail(StoppedAsItConnected());
            }

            _connects.Clear();
            _unsaid.Clear();

            // * its adapter's start under way, given up, settles before its stop: the two never
            // overlap, and what that start brought up after the stop ends with it
            if (_adapterStart is { IsCompleted: false } started)
            {
                await started.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing | ConfigureAwaitOptions.ContinueOnCapturedContext);
            }

            // * and the stop that ends a failed attempt's link (spec 15.21)
            if (_adapterEnd is { IsCompleted: false } ending)
            {
                await ending.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing | ConfigureAwaitOptions.ContinueOnCapturedContext);
            }

            // * its broker's word on each name, within its adapter's bound, its adapter still up: an
            // OPEN its broker hands it meanwhile is refused 503, its REFUSE published (spec 15.18,
            // 15.24)
            await Task.WhenAll(letting);

            // ! once its names were let go, so that the event of each is told under the epoch it
            // began in; a SUBACK that comes from now on holds nothing
            _linkEpoch += 1;

            // * its stop sends what it was handed before it, each CLOSE among it, within a bound of
            // its own, and fails what has not gone by then (spec 15.24); its adapter up no more,
            // though the start it gave up settled since
            _isAdapterUp = false;
            _areNamesAsked = false;
            await _adapter.Stop();

            foreach (var (unreset, published) in closing)
            {
                await ((Task)published).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing | ConfigureAwaitOptions.ContinueOnCapturedContext);

                if (!published.IsCompletedSuccessfully || published.Result != BrokerPublished.Taken)
                {
                    _unreset.Add(unreset);
                }
            }

            // ! a connection held still as its link ended, none taken since its stop began: dropped,
            // unclean
            foreach (var connection in _connections.Values.ToList())
            {
                connection.Drop();
            }

            // * its server transports kept, their names wanted and held no more
            NamesLost(true);

            // * a reconnection it ends reported before its stopped, the stop settled after both
            // (spec 15.21; debugging 13.5)
            if (reconnection is not null)
            {
                await reconnection.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing | ConfigureAwaitOptions.ContinueOnCapturedContext);
            }

            if (!_isTakenOver)
            {
                Transition("stopped", ended);
            }
        });
    }

    /// <summary>
    /// Stops it, then ends it for good (spec 15.21; decision 0003): its listeners on its adapter let
    /// go of. Its start, and a client's connect or reconnection or a server's start over it, made
    /// after it, is its application's misuse, an <see cref="ObjectDisposedException"/>, refused before
    /// anything moves; a stop or a dispose after it settles with it. An adapter that awaits it from
    /// within one of its own calls waits on itself.
    /// </summary>
    public async ValueTask DisposeAsync()
    {
        var disposing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        BrokerStopRecord? record = null;
        Task disposed;

        lock (_gate)
        {
            if (_disposed is null)
            {
                _disposed = disposing.Task;
                _isDisposed = true;

                // ! what is under way as it is called ends with it, though a stop settled before it
                record = _current;
                record.Mark();
            }

            disposed = _disposed;
        }

        if (record is not null)
        {
            try
            {
                await record.Cancel();
                await Stop();
                _adapter.Message -= _hearMessage;
                _adapter.Down -= _hearDown;

                lock (_gate)
                {
                    _last = null;
                }

                record.Dispose();
                disposing.SetResult();
            }
            catch (Exception reason)
            {
                disposing.SetException(reason);
            }
        }

        await disposed;
    }

    /// <summary>A participant's inbox: its root, <c>i</c> and its id (spec 15.16).</summary>
    internal IReadOnlyList<string> InboxOf(string id)
    {
        return [_options.Root, "i", id];
    }

    /// <summary>A server's name: its root, <c>s</c> and the name.</summary>
    internal IReadOnlyList<string> NameOf(string name)
    {
        return [_options.Root, "s", name];
    }

    /// <summary>A participant's departure: its root, <c>d</c> and its id.</summary>
    internal IReadOnlyList<string> DepartureOf(string id)
    {
        return [_options.Root, "d", id];
    }

    /// <summary>The largest payload its adapter publishes to <paramref name="topic"/>, as a receive bound's field holds it.</summary>
    internal long MaximumPayloadBytes(IReadOnlyList<string> topic)
    {
        return Math.Min(_adapter.MaximumPayloadBytes(topic), BrokerParcels.LargestBound);
    }

    /// <summary>
    /// Settles once its link is up, started, connected again, or linked anew once its stop settled;
    /// a cancel ends the wait. The stop <paramref name="captured"/> names, the one current as its
    /// connect was called, fails it at once with a <see cref="ConnectException"/>, stopped as it
    /// connected, whether it awaits its link or its start, before its takeover is read; its link
    /// taken over, with one naming it: a connect never lifts the fence, which its application's start
    /// alone does. A takeover as it awaits its link or its start fails it at once, taken over as it
    /// connected, and the end of its participant's reconnection fails it at once in that end's words.
    /// What its link's start fails with fails the connect: its adapter's misuse a
    /// <see cref="ConnectException"/> with it inside, which another attempt may mend (spec 15.21).
    /// </summary>
    internal async Task WhenLinked(BrokerStopRecord captured, CancellationToken cancellationToken)
    {
        // ! its ends first, its stop among them: a connect it overtook never fails in the takeover's words
        cancellationToken.ThrowIfCancellationRequested();

        lock (_gate)
        {
            if (_isTakenOver)
            {
                throw new ConnectException($"{TakenOver}, and connects no more until it is started again");
            }
        }

        try
        {
            await Starting(captured).WaitAsync(cancellationToken);

            Task live;

            lock (_gate)
            {
                live = _live.Task;
            }

            await live.WaitAsync(cancellationToken);
        }
        catch (Exception reason) when (reason is not (ConnectException or OperationCanceledException) && IsFenced)
        {
            // * its link taken over as it connected, whether it awaited its start or its up: the
            // words of a connect awaiting its answer (spec 15.21)
            throw new ConnectException($"{TakenOver} as it connected", reason);
        }
        catch (Exception reason) when (reason is (InvalidOperationException and not ObjectDisposedException) or ArgumentException)
        {
            // * its adapter's misuse, a failure of this connect another attempt may mend; a
            // disposed object's never one of its link's
            throw new ConnectException(reason.Message, reason);
        }
    }

    /// <summary>A half drawn from a cryptographic source, never all zero, none it holds already (spec 15.17).</summary>
    internal ulong DrawHalf()
    {
        var bytes = new byte[8];

        while (true)
        {
            RandomNumberGenerator.Fill(bytes);

            var half = BinaryPrimitives.ReadUInt64BigEndian(bytes);

            if (half != 0 && !_connects.ContainsKey(half) && !_connections.Keys.Any((pair) =>
            {
                return pair.Opener == half || pair.Acceptor == half;
            }))
            {
                return half;
            }
        }
    }

    /// <summary>A publication of its adapter's, its parcel in its payload.</summary>
    internal Task<BrokerPublished> Publish(BrokerPublication publication, BrokerParcel? parcel = null)
    {
        if (IsDebugging && parcel is not null)
        {
            var connection = _connections.GetValueOrDefault((parcel.Opener, parcel.Acceptor));
            TraceParcel(parcel, new ParticipantDebugEvent { Event = "parcel", Direction = "tx", Topic = publication.Topic, Bytes = publication.Payload.Length, Connection = connection?.Ordinal, ConnectionHandle = connection?.TraceHandle });
        }
        var expires = publication.ExpiresAfter is { } life && (_adapter.Capabilities & BrokerCapabilities.Expiry) != 0 ? life : (TimeSpan?)null;

        try
        {
            return _adapter.Publish(publication with { ExpiresAfter = expires });
        }
        catch (Exception reason) when (reason is not ArgumentException)
        {
            return Task.FromException<BrokerPublished>(reason);
        }
    }

    /// <summary>
    /// In its turn: what a publication is asked under, its link's epoch, renewed as it links, as it
    /// goes down and as it stops, and the record of its current stop.
    /// </summary>
    internal (long Epoch, BrokerStopRecord Stop) AskedUnder
    {
        get
        {
            return (_linkEpoch, Captured());
        }
    }

    /// <summary>
    /// In its turn, as a parcel's publication settled: what reports it, naming its broker's or its
    /// adapter's refusal; none where it settled, and none where its stop or its link's loss failed
    /// it, the stop current as it was asked come since, its link down or linked anew, but its
    /// broker's refusal, which its adapter gives before that loss (spec 15.1, 15.21).
    /// </summary>
    internal IOException? RefusalOf(BrokerParcel parcel, (Task<BrokerPublished> Published, (long Epoch, BrokerStopRecord Stop) Asked) publication)
    {
        var (published, (epoch, stop)) = publication;

        if (published.IsCompletedSuccessfully || stop.IsMarked)
        {
            return null;
        }

        var reason = published.Exception?.InnerException ?? new OperationCanceledException("the publication was given up on");

        if (reason is not BrokerDeniedException && (!IsLinked || epoch != _linkEpoch))
        {
            return null;
        }

        return new IOException($"its broker refused {BrokerParcels.KindNamed(parcel.Kind)}: {reason.Message}", reason);
    }

    /// <summary>
    /// In its turn: a parcel of no connection published, a REFUSE or a RESET, its refusal reported
    /// by it as <see cref="RefusalOf"/> says (spec 15.1).
    /// </summary>
    internal void Send(BrokerPublication publication, BrokerParcel parcel)
    {
        var asked = AskedUnder;
        var published = Publish(publication, parcel);

        _ = published.ContinueWith(
            (done) =>
            {
                _scheduler.Post(() =>
                {
                    if (RefusalOf(parcel, (done, asked)) is { } refused)
                    {
                        Report(refused);
                    }
                });
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
    }

    /// <summary>In its turn: a connection held by its pair.</summary>
    internal void Hold(BrokerConnection connection)
    {
        // ! under its gate, as its gauges read them from any thread
        lock (_gate)
        {
            _connections[connection.Pair] = connection;
        }
    }

    /// <summary>In its turn: a connection that ended, held no more.</summary>
    internal void Forget(BrokerConnection connection)
    {
        if (_connections.TryGetValue(connection.Pair, out var held) && held == connection)
        {
            lock (_gate)
            {
                _connections.Remove(connection.Pair);
            }
        }
    }

    /// <summary>In its turn: a connect awaiting the first ACCEPT or REFUSE naming its half.</summary>
    internal void Await(BrokerPendingConnect pending)
    {
        _connects[pending.Opener] = pending;
    }

    /// <summary>In its turn: a connect that ended, awaiting nothing more, so a late ACCEPT of it is reset.</summary>
    internal void GiveUp(BrokerPendingConnect pending)
    {
        if (_connects.TryGetValue(pending.Opener, out var held) && held == pending)
        {
            _connects.Remove(pending.Opener);
        }

        _unsaid.Remove(pending);
    }

    /// <summary>In its turn: whether a connect's link was lost before its OPEN's word came, which that word ends.</summary>
    internal bool IsUnsaid(BrokerPendingConnect pending)
    {
        return _unsaid.Contains(pending);
    }

    /// <summary>In its turn: a RESET of a pair, to its peer's inbox.</summary>
    internal void Reset((string PeerId, (ulong Opener, ulong Acceptor) Pair) reset)
    {
        var (publication, parcel) = ResetOf(reset);

        Send(publication, parcel);
    }

    private (BrokerPublication Publication, BrokerParcel Parcel) ResetOf((string PeerId, (ulong Opener, ulong Acceptor) Pair) reset)
    {
        var (opener, acceptor) = reset.Pair;
        var parcel = new BrokerParcel { Kind = BrokerParcelKinds.Reset, Opener = opener, Acceptor = acceptor };

        return (new BrokerPublication
        {
            Topic = InboxOf(reset.PeerId),
            Payload = BrokerParcels.Write(parcel),
        }, parcel);
    }

    /// <summary>
    /// In its turn: a connection to a peer opened, or ended, by <c>Count</c>: its departure
    /// subscribed while it holds one, where its adapter offers a will (spec 15.21), never awaited,
    /// and counted once its broker holds it. One its broker refuses, or its adapter fails past its
    /// bound, is not asked again while that connection lasts.
    /// </summary>
    internal void Depart((string PeerId, int Count) departing)
    {
        if ((_adapter.Capabilities & BrokerCapabilities.Will) == 0)
        {
            return;
        }

        var (peerId, count) = departing;
        var topic = DepartureOf(peerId);

        if (!_departures.TryGetValue(peerId, out var departure))
        {
            departure = new Departure();
        }

        var held = departure.Count + count;

        if (held > 0)
        {
            if (!_departures.ContainsKey(peerId))
            {
                var subscribing = _adapter.Subscribe(topic);

                // its failure is the link's to find: its loss tells it
                LateFailures.Observe(subscribing);

                // * held once its broker said so, in its turn
                _ = subscribing.ContinueWith(
                    (_) =>
                    {
                        departure.IsHeld = true;
                    },
                    CancellationToken.None,
                    TaskContinuationOptions.OnlyOnRanToCompletion,
                    _scheduler);
                _departures[peerId] = departure;
            }

            departure.Count = held;
        }
        else if (_departures.Remove(peerId))
        {
            LateFailures.Observe(_adapter.Unsubscribe(topic));
        }
    }

    /// <summary>
    /// In its turn: subscribes a name served, alone or in its group, the name wanted from then on
    /// (spec 15.21). Asked while a subscription or a let-go of the name is under way on its link, it
    /// waits, unhanded, until those answered, then asks only if the name is wanted still and not
    /// held, or held only as a residual. Settles true once its broker holds the name, false where its
    /// link was lost meanwhile, a let-go met it or cancelled it, or the name is wanted no more, never
    /// a failure then; its broker's refusal otherwise fails it, one its adapter gave before it told
    /// that loss among them.
    /// </summary>
    internal Task<bool> Subscribe((string Name, bool IsInGroup) name)
    {
        if (!_records.TryGetValue(name.Name, out var record))
        {
            record = new NameRecord();
            _records[name.Name] = record;
        }

        record.Group = name.IsInGroup ? name.Name : null;
        record.IsWanted = true;

        // ! behind what is under way on its link, never beside it (spec 15.21)
        if (IsUnderWay(record))
        {
            record.Waiting ??= new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

            return record.Waiting.Task;
        }

        if (IsHeld(name.Name) && !record.IsResidual)
        {
            return Task.FromResult(true);
        }

        if (IsHeldOtherwise((name.Name, record)))
        {
            _ = Unsubscribe((name.Name, NameLetGoCause.Again));
            record.Waiting = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

            return record.Waiting.Task;
        }

        // ! no link asks its names yet: wanted, for the next one to ask
        if (!_areNamesAsked)
        {
            return Task.FromResult(false);
        }

        return Subscribing((name.Name, record));
    }

    private bool IsHeldOtherwise((string Name, NameRecord Record) asked)
    {
        return _heldNames.TryGetValue(asked.Name, out var group) && group != asked.Record.Group;
    }

    /// <summary>
    /// In its turn: lets a name go, its unsubscription made as it is called (spec 15.21). One under
    /// way on its link is joined, its broker asked once; a subscription waiting behind it is
    /// cancelled; one under way is met, the name never held by it. Only a name held, or one whose
    /// subscription is under way, is asked of its broker. Settles once its broker's word on it was
    /// taken, never a failure: a refusal is reported once, unless the link that asked it was lost,
    /// or <paramref name="letGo"/>'s cause asks it again of a name held still.
    /// </summary>
    internal Task Unsubscribe((string Name, NameLetGoCause Cause) letGo)
    {
        var (name, cause) = letGo;

        if (!_records.TryGetValue(name, out var record))
        {
            return Task.CompletedTask;
        }

        var isUnwanting = cause is NameLetGoCause.Stop or NameLetGoCause.Full;

        if (isUnwanting)
        {
            record.IsWanted = false;
        }

        // * a subscription waiting unhanded is cancelled: it did not hold
        if (record.Waiting is { } waiting)
        {
            record.Waiting = null;
            waiting.TrySetResult(false);
        }

        // * one let-go a name on a link: the second awaits the first's answer, a quiet one asked again
        // reported once a let-go that reports joins it
        if (record.LetGo is { } under && IsOnLink(under.Link))
        {
            under.IsReported |= cause != NameLetGoCause.Again;

            if (cause == NameLetGoCause.ParticipantStop && under.Met is { } joined)
            {
                joined.IsHoldable = false;
            }

            return under.Done;
        }

        var met = record.Subscription is { } subscription && IsOnLink(subscription.Link) ? subscription : null;

        // * a name never held, nor asked, has nothing to let go, and tells nothing
        if (met is null && !IsHeld(name))
        {
            return Task.CompletedTask;
        }

        if (met is not null)
        {
            met.IsMet = true;
            met.IsLetGoFailed = false;
            met.IsHoldable = isUnwanting;
        }

        var asked = new NameLetGo { Link = _linkEpoch, Met = met, IsReported = cause != NameLetGoCause.Again };

        record.LetGo = asked;
        asked.Done = LettingGo((name, record), asked);

        return asked.Done;
    }

    /// <summary>In its turn: whether its broker still holds <paramref name="name"/>, a let-go of it having failed, though no server wants it.</summary>
    internal bool IsLeft(string name)
    {
        return _records.TryGetValue(name, out var record) && record.IsResidual && !record.IsWanted && IsHeld(name);
    }

    /// <summary>
    /// In its turn, as an OPEN to <paramref name="name"/> is refused 503 or dropped: a name left held
    /// asks its let-go again, unless one is under way; a failure of it reported no more (spec 15.18,
    /// 15.21).
    /// </summary>
    internal void AskLetGoAgain(string name)
    {
        if (IsLeft(name))
        {
            _ = Unsubscribe((name, NameLetGoCause.Again));
        }
    }

    /// <summary>The names of <paramref name="server"/> its broker holds: what a server's transport counts.</summary>
    internal int HeldOf(BrokerTransportServer server)
    {
        lock (_gate)
        {
            return server.Names.Count((name) =>
            {
                return _heldNames.ContainsKey(name) && _names.GetValueOrDefault(name) == server;
            });
        }
    }

    // in its turn: whether the link `link` names is the one it holds, never heard lost, a loss its
    // adapter told whose turn has not come yet among them (spec 15.24)
    private bool IsOnLink(long link)
    {
        if (link != _linkEpoch || _isDownAsItLinks)
        {
            return false;
        }

        lock (_gate)
        {
            return !_isDownAsItStops && _downsHeard == _downsTaken;
        }
    }

    // whether its adapter told a loss whose turn has not come yet: that turn is queued, and a turn
    // asked from now on comes behind it
    private bool IsLossUntaken
    {
        get
        {
            lock (_gate)
            {
                return _downsHeard != _downsTaken;
            }
        }
    }

    // in its turn: whether a subscription or a let-go of the name is under way on its link
    private bool IsUnderWay(NameRecord record)
    {
        return (record.Subscription is { } subscription && IsOnLink(subscription.Link)) || (record.LetGo is { } letGo && IsOnLink(letGo.Link));
    }

    // in its turn: whether its broker holds the name, as it was told
    private bool IsHeld(string name)
    {
        return _heldNames.ContainsKey(name);
    }

    // in its turn: a name's subscription asked of its broker, its answer judged by the link it was
    // asked on (spec 15.21)
    private async Task<bool> Subscribing((string Name, NameRecord Record) subscribing)
    {
        var (name, record) = subscribing;
        var stop = Captured();
        var asked = new NameSubscription { Group = record.Group, Link = _linkEpoch };
        Exception? failure = null;

        record.Subscription = asked;
        _awaited.Add(asked.Released);

        try
        {
            await Answered(_adapter.Subscribe(NameOf(name), new BrokerSubscription { Group = record.Group }), asked.Released.Task);
        }
        catch (Exception reason)
        {
            failure = reason;
        }

        // ! an answer read once its adapter told its link lost, that loss's turn not come yet: judged
        // behind that turn, so that its link is told down before what this settles (spec 15.21,
        // 15.24; debugging 13.5)
        if (IsLossUntaken)
        {
            await _scheduler.RunBehind(() =>
            {
                return Task.CompletedTask;
            });
        }

        _awaited.Remove(asked.Released);

        if (record.Subscription == asked)
        {
            record.Subscription = null;
        }

        // ! an answer of a link lost, or of one its stop began to end, holds nothing and tells
        // nothing, whenever it comes; one released as its link ended is read as such, whatever came
        var isOnLink = !asked.IsReleased && IsOnLink(asked.Link) && !stop.IsMarked;
        var isHeld = false;

        if (isOnLink && failure is null)
        {
            if (!asked.IsMet)
            {
                record.IsResidual = false;
                isHeld = true;
                Hold((name, asked.Group));
            }
            else if (asked.IsLetGoFailed && asked.IsHoldable && !IsStopping)
            {
                // * a let-go that met it failed first: held, told once, after its report
                record.IsResidual = true;
                Hold((name, asked.Group));
            }
            else
            {
                asked.IsGranted = true;
            }
        }

        Waited((name, record));

        // * a refusal on its link fails it, unless a let-go met it, and so does its broker's its
        // adapter gave before it told that link lost (spec 15.21)
        if (failure is not null && !asked.IsMet && (isOnLink || (failure is BrokerDeniedException && !stop.IsMarked)))
        {
            ExceptionDispatchInfo.Throw(failure);
        }

        return isHeld;
    }

    /// <summary>A server's start settled: the RESETs its last stop left to the peers of its names go (spec 15.21).</summary>
    internal void Started()
    {
        _scheduler.Post(() =>
        {
            if (IsLinked)
            {
                ResetUnclosed();
            }
        });
    }

    // * in its turn, its link up: each peer whose CLOSE its broker did not take as it last stopped,
    // reset, unless a start under way asks the name it had opened to, whichever server serves it now:
    // one that connects again at once then finds that name held, and one that let its pair go drops it
    // in silence (spec 15.21). Sent once, its broker's word on it left: one that ends its link on a
    // publication it refuses would end each link after it
    private void ResetUnclosed()
    {
        List<BrokerTransportServer> starting;

        lock (_gate)
        {
            starting = [.. _servers.Where((server) => { return server.IsStarting; })];
        }

        foreach (var unreset in _unreset.ToList())
        {
            if (!starting.Any((server) => { return server.Names.Contains(unreset.Name, StringComparer.Ordinal); }))
            {
                _unreset.Remove(unreset);
                Reset(unreset.Peer);
            }
        }
    }

    // in its turn: a name's let-go asked of its broker, its answer judged by the link it was asked on,
    // in a turn behind the one that asked it
    private async Task LettingGo((string Name, NameRecord Record) letting, NameLetGo asked)
    {
        Exception? failure = null;

        _awaited.Add(asked.Released);

        try
        {
            await Answered(_adapter.Unsubscribe(NameOf(letting.Name)), asked.Released.Task);
        }
        catch (Exception reason)
        {
            failure = reason;
        }

        // * released as its link ended: only the let-go whose own bound ended it still has a report
        if (asked.IsReleased && failure?.InnerException is not NameReleaseTimeout)
        {
            return;
        }

        // ! on its scheduler by name, behind the turn that let it go, wherever this resumed: a stop's
        // CLOSEs, handed in that turn, come first (debugging 13.5)
        await _scheduler.RunBehind(() =>
        {
            _awaited.Remove(asked.Released);
            LetGoAnswered(letting, (asked, failure));

            return Task.CompletedTask;
        });
    }

    // what its adapter answered, or nothing once the operation that awaits it was released as its link
    // ended, whichever came first; a failure that comes after that release observed, never thrown
    private static async Task Answered(Task answer, Task released)
    {
        await Task.WhenAny(answer, released);

        // ! read by its state: of an answer and a loss told right behind it, WhenAny may give the loss
        if (answer.IsCompleted)
        {
            await answer;

            return;
        }

        LateFailures.Observe(answer);
    }

    // in its turn: a let-go's answer. Granted, a name held is told let go; refused, reported once and
    // held still, a residual, a subscription it met held once its broker grants it, where its server's
    // stop or its bound asked it; none of it where its link was lost meanwhile (spec 15.21)
    private void LetGoAnswered((string Name, NameRecord Record) letting, (NameLetGo Asked, Exception? Failure) answer)
    {
        var (name, record) = letting;
        var (asked, failure) = answer;

        if (record.LetGo == asked)
        {
            record.LetGo = null;
        }

        var isOnLink = IsOnLink(asked.Link);
        // * the causal timeout is reported once even if the loss has already released its name
        if (asked.IsReported && failure is not null and not InvalidOperationException &&
            (isOnLink || failure.InnerException is NameReleaseTimeout))
        {
            Report(failure);
        }

        if (isOnLink)
        {
            if (failure is null)
            {
                Release((name, record));
            }
            else
            {
                if (asked.Met is not { } met)
                {
                    record.IsResidual = IsHeld(name);
                }
                else if (met.IsHoldable && !IsStopping)
                {
                    if (met.IsGranted)
                    {
                        record.IsResidual = true;
                        Hold((name, met.Group));
                    }
                    else
                    {
                        met.IsLetGoFailed = true;
                    }
                }
            }
        }

        Waited((name, record));
    }

    // the failure of the let-go that ends the link, carried in that call's IOException alone
    internal sealed class NameReleaseTimeout(string message, Exception cause) : TimeoutException(message, cause);

    // in its turn: a subscription waiting behind what was under way on its link, asked once nothing
    // is, where the name is wanted still and not held, or held only as a residual; settled at once
    // otherwise, held or not
    private void Waited((string Name, NameRecord Record) waited)
    {
        var (name, record) = waited;

        if (record.Waiting is not { } waiting || IsUnderWay(record))
        {
            return;
        }

        record.Waiting = null;

        if (record.IsWanted && IsHeldOtherwise(waited))
        {
            waiting.TrySetException(new IOException($"the name {name} is still held {(_heldNames[name] is null ? "alone" : "in its group")}, its let-go having failed"));

            return;
        }

        if (record.IsWanted && (!IsHeld(name) || record.IsResidual))
        {
            _ = Forwarded((Subscribing(waited), waiting));

            return;
        }

        waiting.TrySetResult(IsHeld(name));
    }

    // what a subscription settles with, handed to those that waited for it
    private static async Task Forwarded((Task<bool> Subscribing, TaskCompletionSource<bool> Waiting) forwarded)
    {
        try
        {
            forwarded.Waiting.TrySetResult(await forwarded.Subscribing);
        }
        catch (Exception reason)
        {
            forwarded.Waiting.TrySetException(reason);
        }
    }

    // in its turn: a name held, told once, as its broker said: at once on a link up, and as its link
    // tells up where it connects, its pull reading it held from now on (debugging 13.5)
    private void Hold((string Name, string? Group) held)
    {
        var (name, group) = held;
        bool isUp;

        lock (_gate)
        {
            if (!_heldNames.TryAdd(name, group))
            {
                return;
            }

            isUp = _live.Task.IsCompletedSuccessfully;
        }

        // * kept whether or not its trace is watched: a listener that comes before its up hears it
        if (!isUp)
        {
            _heldForUp.Add((name, group));

            return;
        }

        if (IsDebugging)
        {
            Trace(new ParticipantDebugEvent { Event = "names", Name = name, IsHeld = true, Group = group });
        }
    }

    // in its turn: a name let go, told once, where it was told held
    private void Release((string Name, NameRecord Record) released)
    {
        var (name, record) = released;
        string? group;

        record.IsResidual = false;

        lock (_gate)
        {
            if (!_heldNames.Remove(name, out group))
            {
                return;
            }
        }

        // * held as its link connected and let go before its up: told nothing (debugging 13.5)
        if (_heldForUp.RemoveAll((kept) => { return kept.Name == name; }) > 0)
        {
            return;
        }

        if (IsDebugging)
        {
            Trace(new ParticipantDebugEvent { Event = "names", Name = name, IsHeld = false, Group = group });
        }
    }

    // in its turn: its link lost or ended, as it saw it: each subscription waiting ends, unheld; each
    // subscription and let-go asked on it ends, its callers released, its adapter's answer awaited no
    // more, since no broker answers a link's operation once that link ended (spec 15.21); and where
    // `isEnded`, what it held on that link is let go of with it, telling nothing
    private void NamesLost(bool isEnded)
    {
        foreach (var record in _records.Values)
        {
            if (record.Waiting is { } waiting)
            {
                record.Waiting = null;
                waiting.TrySetResult(false);
            }

            record.Subscription = null;
            record.LetGo = null;

            if (isEnded)
            {
                record.IsResidual = false;
            }
        }

        // ! each released resumes in a later turn, its continuations run asynchronously, and reads
        // itself released before any answer
        foreach (var released in _awaited)
        {
            released.TrySetResult();
        }

        _awaited.Clear();

        if (isEnded)
        {
            lock (_gate)
            {
                _heldNames.Clear();
            }

            _heldForUp.Clear();
        }
    }

    /// <summary>
    /// What it ends no connection for, reported on its own and by each of its server's transports, the
    /// last disposed while none stands, with no handle: a message that is no parcel, or an OPEN that
    /// does not read, which it drops, and a parcel of no connection its broker refused (spec 15.1,
    /// 15.17, 15.21).
    /// </summary>
    internal void Report(Exception reason)
    {
        List<BrokerTransportServer> servers;

        lock (_gate)
        {
            servers = _servers.Count == 0 && _last is { } last ? [last] : [.. _servers];
        }

        if (IsDebugging)
        {
            Trace(new ParticipantDebugEvent { Event = "report", Report = reason.Message });
        }
        TellError(reason);

        foreach (var server in servers)
        {
            server.Report(reason, isParticipantReport: true);
        }
    }

    // what it knows of one name its server's transports serve (spec 15.21)
    private sealed class NameRecord
    {
        // its group, where its server serves it in one
        public string? Group { get; set; }

        // whether its server wants it: started, and not full at maximumConnections
        public bool IsWanted { get; set; }

        // whether it is held only as a let-go of it that failed left it
        public bool IsResidual { get; set; }

        // its subscription under way, its subscription waiting behind what is under way, and its
        // let-go under way
        public NameSubscription? Subscription { get; set; }

        public TaskCompletionSource<bool>? Waiting { get; set; }

        public NameLetGo? LetGo { get; set; }
    }

    // a name's subscription asked of its broker: the link it was asked on, whether a let-go met it,
    // whether that let-go's failure would hold it, whether that let-go failed, whether its broker
    // granted it first, and what releases it once its link ended
    private sealed class NameSubscription
    {
        public string? Group { get; init; }

        public long Link { get; init; }

        public bool IsMet { get; set; }

        public bool IsHoldable { get; set; }

        public bool IsLetGoFailed { get; set; }

        public bool IsGranted { get; set; }

        public TaskCompletionSource Released { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public bool IsReleased
        {
            get
            {
                return Released.Task.IsCompleted;
            }
        }
    }

    // a name's let-go asked of its broker: the link it was asked on, the subscription it met, whether
    // its failure is reported, what each caller awaits, and what releases it once its link ended
    private sealed class NameLetGo
    {
        public long Link { get; init; }

        public NameSubscription? Met { get; init; }

        public bool IsReported { get; set; }

        public Task Done { get; set; } = Task.CompletedTask;

        public TaskCompletionSource Released { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public bool IsReleased
        {
            get
            {
                return Released.Task.IsCompleted;
            }
        }
    }

    // a peer's departure it asked: the connections it holds with that peer, and whether its broker
    // holds that subscription, set in its turn
    private sealed class Departure
    {
        public int Count { get; set; }

        public bool IsHeld { get; set; }
    }

    // what its link taken over is reported by, and fails its connects with
    private string TakenOver
    {
        get
        {
            return $"the link of {Id} was taken over by another link of its id";
        }
    }

    // in its turn: its link connected, a new incarnation, its inbox and its names subscribed before
    // anything goes, then its up told, each OPEN its server's transports held answered, and each
    // peer whose CLOSE its broker did not take as it last stopped reset; the stop `record` names,
    // which the operation that links it captured, met as it connects fails it, stopped as it
    // started, nothing of it going on
    private async Task Link(BrokerStopRecord record)
    {
        // ! stopped between its caller's check and this turn: nothing of it goes
        if (record.IsMarked)
        {
            throw StoppedAsItStarted();
        }

        _isDownAsItLinks = false;
        _isAdapterUp = false;
        _areNamesAsked = false;
        _linkEpoch += 1;

        // * what an earlier link asked of its names and left under way ends with it, and what it held
        // with it: this link awaits none of it, and holds none (spec 15.21)
        NamesLost(true);

        var bytes = new byte[16];

        RandomNumberGenerator.Fill(bytes);
        Incarnation = BinaryPrimitives.ReadUInt128BigEndian(bytes);

        var will = (_adapter.Capabilities & BrokerCapabilities.Will) == 0
            ? null
            : new BrokerPublication
            {
                Topic = DepartureOf(Id),
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Gone, Incarnation = Incarnation, Id = Id }),
            };

        try
        {
            // * its stop's token to its start alone: a SUBSCRIBE given up by a token retires its link
            // with no DISCONNECT, so its will would go; its adapter's stop ends that one cleanly
            var started = _adapter.Start(new BrokerStart { Will = will, CancellationToken = record.Starting });

            _adapterStart = started;
            await started;
        }
        catch (Exception reason) when (record.IsMarked)
        {
            throw StoppedAsItStarted(reason);
        }

        // * a loss may have come before this start settled (spec 15.26)
        _isAdapterUp = !_isDownAsItLinks && !IsLossUntaken;

        try
        {
            await Linked(record);
        }
        catch (Exception) when (!record.IsMarked)
        {
            // ! an attempt that fails once its adapter's start settled ends that link by its
            // adapter's stop, within that stop's bounds, before it fails: its next attempt or start
            // links anew, and a stop called meanwhile awaits that end (spec 15.21)
            _isAdapterUp = false;
            _areNamesAsked = false;

            var ending = _adapter.Stop();

            _adapterEnd = ending;
            await ending.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing | ConfigureAwaitOptions.ContinueOnCapturedContext);

            // * what it held on that link let go of with it, telling nothing (spec 15.21)
            NamesLost(true);

            throw;
        }
    }

    // in its turn: the rest of a link whose adapter's start settled: its inbox and its names
    // subscribed, then its up told, each OPEN its server's transports held answered, and each peer
    // whose CLOSE its broker did not take as it last stopped reset; whatever fails in it fails the
    // attempt, the stop `record` names, met, failing it stopped as it started
    private async Task Linked(BrokerStopRecord record)
    {
        try
        {
            if (!record.IsMarked)
            {
                await _adapter.Subscribe(InboxOf(Id));
            }
        }
        catch (Exception reason) when (record.IsMarked)
        {
            throw StoppedAsItStarted(reason);
        }

        // ! stopped as it started: its inbox never subscribed, no name, no up; its stop ends what
        // this start brought up
        if (record.IsMarked)
        {
            throw StoppedAsItStarted();
        }

        _areNamesAsked = !_isDownAsItLinks;

        List<BrokerTransportServer> servers;

        lock (_gate)
        {
            servers = [.. _servers];
        }

        // * asked together, in the order its servers' transports were made, those of a server that
        // starts only once its start asked them; up waits for each to settle (spec 15.21)
        await Task.WhenAll(servers.Select((server) =>
        {
            return server.Relink();
        }).ToList());

        lock (_gate)
        {
            // ! stopped as it started, whether or not it heard its link lost first: what its stop let
            // go of stays let go, and this link goes no further (spec 15.21)
            if (record.IsMarked)
            {
                throw StoppedAsItStarted();
            }

            // ! a link that went down as it connected is none, its loss's turn come or not: this
            // attempt fails, and the next links anew, rather than call it up and miss its loss
            if (_isDownAsItLinks || _downsHeard != _downsTaken)
            {
                throw new IOException($"the link of {Id} went down as it connected");
            }

            _live.TrySetResult();
        }

        // ! in this turn, nothing awaited between: each name it held as it connected, in the order
        // its broker acknowledged them, then its up, then each OPEN its server's transports held, in
        // the order it came, before any that comes later (spec 15.21; debugging 13.5)
        if (IsDebugging)
        {
            foreach (var (name, group) in _heldForUp)
            {
                Trace(new ParticipantDebugEvent { Event = "names", Name = name, IsHeld = true, Group = group });
            }
        }

        _heldForUp.Clear();
        _upAt = _clock.GetTimestamp();
        Transition("up");

        foreach (var server in servers)
        {
            server.AnswerHeld();
        }

        ResetUnclosed();
    }

    // ! a connect whose OPEN's word had not come as its link was lost fails by that word, which its
    // adapter gives right behind that loss: its broker may have refused it first, and an adapter's own
    // call fails some turns after what failed it (spec 15.21, 15.24)
    private async Task Unsaid((BrokerPendingConnect Pending, Task<BrokerPublished> Published) lost, string words)
    {
        var (pending, published) = lost;

        await Task.WhenAny(published);

        _scheduler.Post(() =>
        {
            if (_unsaid.Remove(pending))
            {
                pending.Fail(RefusedBefore(pending) ?? new ConnectException(words));
            }
        });
    }

    // in its turn: what fails a connect whose link was lost, by its OPEN's word where that is a refusal or
    // that no subscriber takes it; none where its broker took it or the loss failed it (spec 15.21)
    private ConnectException? RefusedBefore(BrokerPendingConnect pending)
    {
        if (pending.Open is not { Published.IsCompleted: true } open)
        {
            return null;
        }

        if (open.Published.IsCompletedSuccessfully)
        {
            return open.Published.Result == BrokerPublished.NoSubscriber
                ? BrokerRefusedException.ConnectOf(new BrokerRefusal { Reason = BrokerRefusal.NoSubscriber })
                : null;
        }

        return RefusalOf(open.Parcel, (open.Published, open.Asked)) is { InnerException: { } reason } refused
            ? new ConnectException(refused.Message, reason)
            : null;
    }

    // in its turn: its link lost: each connection closed, unclean, each connect to send its OPEN
    // again once linked, then its link connected again as another incarnation, and each peer it held
    // a connection with reset; or taken over: each connection closed alike, reported, and fenced
    private void LinkDown(BrokerDown down)
    {
        BrokerStopRecord record;
        var isLinked = false;
        var isStopping = false;
        var isFenced = false;

        lock (_gate)
        {
            // ! the stop current as it went down, which its reconnection captures
            record = _current;

            // * a stop under way, or its dispose, ends the link itself: its loss noted, so that what
            // it lets go of and fails then is told apart from a refusal (spec 15.21)
            if (_isStopping || _isDisposed)
            {
                _isDownAsItStops = true;
                isStopping = true;
            }
            else if (!_live.Task.IsCompleted)
            {
                // * down as it connects: the attempt under way fails; taken over, none follows it
                _isDownAsItLinks = true;

                if (down.IsTakenOver)
                {
                    isFenced = Fence();
                }
            }
            else
            {
                isLinked = true;
                _live = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

                // ! no reconnection: the start that is over is shared no more from here, or a connect
                // made as its connections close would await a link nothing starts
                if (!_options.Reconnects && !down.IsTakenOver)
                {
                    _starting = null;
                }
            }
        }

        _isAdapterUp = false;
        _areNamesAsked = false;

        // ! a loss heard as it stops ends, as it sees them, its names' operations under way on that
        // link, its stop letting the rest go
        if (isStopping)
        {
            NamesLost(false);

            return;
        }

        // * a loss heard as it connects tells nothing, and ends what that link held, telling nothing:
        // its next link holds nothing of it and asks each name anew; a takeover then fences it, its
        // held OPENs forgotten, told taken over, ending no connection (spec 15.21; debugging 13.5)
        if (!isLinked)
        {
            NamesLost(true);

            if (isFenced)
            {
                EndHeld(false);
                Transition("taken-over", []);
            }

            return;
        }

        var ended = IsDebugging ? _connections.Values.Select((connection) => { return connection.Ordinal; }).ToArray() : null;
        var peers = _connections.Values.Select((connection) =>
        {
            return (connection.PeerId, connection.Pair);
        }).ToList();

        // * a connection whose connect is under way fails that connect as one awaiting its answer
        // does, in the same words, never reported (spec 15.21)
        var words = down.IsTakenOver ? $"{TakenOver} as it connected" : $"the link of {Id} went down as it connected";

        foreach (var connection in _connections.Values.ToList())
        {
            connection.Drop(new ConnectException(words));
        }

        foreach (var pending in _connects.Values.ToList())
        {
            if (pending.Open is { Published.IsCompleted: false } open)
            {
                _unsaid.Add(pending);
                _ = Unsaid((pending, open.Published), words);
            }
            else
            {
                pending.Fail(RefusedBefore(pending) ?? new ConnectException(words));
            }
        }

        _connects.Clear();
        _departures.Clear();
        NamesLost(true);
        _linkEpoch += 1;
        Transition(down.IsTakenOver ? "taken-over" : "down", ended);

        // * taken over: it connects no more, its server's transports taking no OPEN and its
        // clients' connects failing, until its application starts it again (spec 15.21)
        if (down.IsTakenOver)
        {
            lock (_gate)
            {
                _ = Fence();
            }

            return;
        }

        // * no reconnection: it stays down, said so, and the next start or connect links it anew
        if (!_options.Reconnects)
        {
            Report(new IOException($"the link of {Id} went down"));

            return;
        }

        var reconnection = Relinking((peers, record));

        lock (_gate)
        {
            // * unless it ended already, its finally run
            if (!reconnection.IsCompleted)
            {
                _reconnection = reconnection;
            }
        }

        _scheduler.Cover(reconnection);
    }

    // under its gate: its link taken over, reported once, each connect awaiting its link failed as
    // one awaiting its answer is, its reconnection under way given up and its next start a link anew;
    // whether this call fenced it
    private bool Fence()
    {
        if (_isTakenOver)
        {
            return false;
        }

        _isTakenOver = true;
        _starting = null;
        _relinking?.Cancel();
        Unlive(new ConnectException($"{TakenOver} as it connected"));
        _scheduler.Post(() =>
        {
            Report(new IOException(TakenOver));
        });

        return true;
    }

    // under its gate: each connect awaiting its link failed with `reason`, and its next up awaited
    // anew (spec 15.21)
    private void Unlive(Exception reason)
    {
        var failed = _live;

        _live = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        failed.TrySetException(reason);
        LateFailures.Observe(failed.Task);
    }

    // in its turn: each OPEN its server's transports hold until its link is up, refused 503 where
    // `isRefused`, forgotten otherwise, telling nothing (spec 15.21)
    private void EndHeld(bool isRefused)
    {
        List<BrokerTransportServer> servers;

        lock (_gate)
        {
            servers = [.. _servers];
        }

        foreach (var server in servers)
        {
            server.EndHeld(isRefused);
        }
    }

    // in its turn: its link connected, and whether it came up. One its broker took, then lost before its
    // up, is lost too soon as one lost behind it: which came first is its broker's timing. Its inbox
    // refused, it brought no link, and fails (spec 15.21)
    private async Task<bool> LinkedAnew(BrokerStopRecord record)
    {
        try
        {
            await Link(record);

            return true;
        }
        catch (Exception reason) when (!record.IsMarked && reason is not BrokerDeniedException && (_isDownAsItLinks || IsLossUntaken))
        {
            return false;
        }
    }

    // its link connected again, as its reconnection says, without end unless its application bounds
    // it; ended, reported, what ended it inside, and its next start or connect links it anew. The
    // stop `record` names ends it at once, in a wait or once its attempt under way failed, no wait
    // told after it, the stop its cause (spec 15.21)
    private async Task Relinking((List<(string PeerId, (ulong Opener, ulong Acceptor) Pair)> Peers, BrokerStopRecord Record) relinked)
    {
        var (peers, record) = relinked;
        var reconnect = _options.Reconnect ?? new TransportClientReconnectOptions();
        using var fenced = new CancellationTokenSource();
        // * the first of its application's token and its stop, which its cause names
        using var end = new ConnectEnd(static (words) => { return new ConnectException(words); }, reconnect.CancellationToken);
        var stopped = BrokerStopRecord.CauseOf(Id);

        record.Tell(end, stopped);

        // * ended by either, or by a takeover
        using var relinking = CancellationTokenSource.CreateLinkedTokenSource(end.Token, fenced.Token);
        // * a link its reconnection brought, lost too soon, has a wait go first, so that a
        // broker that ends each link is never linked again without a wait (spec 15.21)
        var isLost = _isBrought && _clock.GetElapsedTime(_upAt) < TransportReconnection.Soonest;
        // the attempts that brought no link, which its end's words count
        var attempts = 0;

        _isBrought = true;

        lock (_gate)
        {
            _relinking = fenced;
        }

        try
        {
            await TransportReconnection.Attempting(
                async (_) =>
                {
                    attempts += 1;

                    try
                    {
                        var isUp = await _scheduler.Run(() =>
                        {
                            return LinkedAnew(record);
                        });

                        if (!isUp)
                        {
                            attempts = 0;

                            if (end.HasCome)
                            {
                                await relinking.CancelAsync();
                            }
                        }

                        return isUp;
                    }
                    catch (Exception) when (end.HasCome)
                    {
                        // ! recorded before what joins it is cancelled, by a callback that runs apart:
                        // cancelled here, so no wait is told after it
                        await relinking.CancelAsync();

                        throw;
                    }
                    catch (ArgumentException reason)
                    {
                        // * a failure another attempt may mend, an adapter's misuse among them
                        throw new IOException(reason.Message, reason);
                    }
                },
                (reconnect with
                {
                    CancellationToken = relinking.Token,
                    MaximumAttempts = reconnect.MaximumAttempts ?? int.MaxValue,
                }, _clock),
                isLost);
        }
        catch (Exception) when (record.IsMarked)
        {
            // * ended as its stop came, which let go of its start already: the stop its cause, unless
            // its application's token was cancelled first (spec 15.21)
            Report(new IOException(
                $"the link of {Id} went down, and its reconnection ended: {TransportReconnection.Cancelled}",
                new OperationCanceledException(TransportReconnection.Cancelled, end.Failure == stopped ? stopped : null)));

            return;
        }
        catch (OperationCanceledException) when (fenced.IsCancellationRequested)
        {
            // taken over as it connected again: its fence reported it, and let go of its start
            return;
        }
        catch (ReconnectException reason)
        {
            Ended(new IOException(string.Create(CultureInfo.InvariantCulture, $"the link of {Id} went down, and {attempts} attempts did not bring it back"), reason));

            return;
        }
        catch (Exception reason)
        {
            // a delay refused or that threw, a tap that threw, or a cancel
            Ended(new IOException($"the link of {Id} went down, and its reconnection ended: {reason.Message}", reason));

            return;
        }
        finally
        {
            record.Forget(end);

            lock (_gate)
            {
                // * its own still, so that a stop awaits no reconnection that ended
                if (_relinking == fenced)
                {
                    _relinking = null;
                    _reconnection = null;
                }
            }
        }

        await _scheduler.Run(() =>
        {
            foreach (var peer in peers)
            {
                Reset(peer);
            }

            return Task.CompletedTask;
        });
    }

    // whether its link was taken over, fenced until its application starts it again
    private bool IsFenced
    {
        get
        {
            lock (_gate)
            {
                return _isTakenOver;
            }
        }
    }

    /// <summary>Whether it is disposed: a call made since is its application's misuse (spec 15.21).</summary>
    internal bool IsDisposed
    {
        get
        {
            lock (_gate)
            {
                return _isDisposed;
            }
        }
    }

    /// <summary>
    /// The current stop's record, which an operation that links it as it needs, a client's connect
    /// or reconnection, captures at its call: a stop called from then on stops what it links, never
    /// settles with the last one, so that what is under way as a stop is called ends with it, though
    /// its link has not started yet.
    /// </summary>
    internal BrokerStopRecord Linking()
    {
        lock (_gate)
        {
            if (!_isStopping && !_isDisposed && !_isTakenOver)
            {
                _stopped = null;
            }

            return _current;
        }
    }

    // the current stop's record, read under its gate
    private BrokerStopRecord Captured()
    {
        lock (_gate)
        {
            return _current;
        }
    }

    /// <summary>
    /// What a call made after its dispose is refused with, its application's misuse (spec 15.21):
    /// an <see cref="ObjectDisposedException"/>, the side's own words alone.
    /// </summary>
    internal ObjectDisposedException DisposedRefusal()
    {
        return new ObjectDisposedException(null, $"the participant {Id} is disposed");
    }

    /// <summary>A connect its stop met before that stop settled, awaiting its link or its answer: a failure of that connect's, never the misuse a call made once disposed is.</summary>
    internal ConnectException StoppedAsItConnected(Exception? reason = null)
    {
        var words = $"the participant {Id} stopped as it connected";

        return reason is null ? new ConnectException(words) : new ConnectException(words, reason);
    }

    // a link its stop met as it connected: a failure of that link's, what its adapter failed with inside
    private IOException StoppedAsItStarted(Exception? reason = null)
    {
        return new IOException($"the participant {Id} stopped as it started", reason);
    }

    // in its turn: its reconnection ended: it stays down, said so, each connect awaiting its link
    // failed at once in that end's words, each OPEN its server's transports held forgotten, telling
    // nothing, and the next start or connect links it anew (spec 15.21)
    private void Ended(IOException report)
    {
        lock (_gate)
        {
            _starting = null;
            Unlive(new ConnectException(report.Message, report));
        }

        EndHeld(false);
        Report(report);
    }

    // in its turn: a message its adapter received, taken, then acknowledged — never once its
    // router is done with it (spec 15.19)
    private void Take(BrokerMessage message)
    {
        try
        {
            // ! no parcel is retained: one that comes so is dropped in silence (spec 15.23)
            if (message.IsRetained)
            {
                TraceIncoming(null, (message, ParcelVerdict.Retained));
                return;
            }

            // a topic of its root: an inbox, a server's name, a departure, by its second token
            if (message.Topic is not [var root, var place, var name] || root != _options.Root)
            {
                TraceIncoming(null, (message, ParcelVerdict.OffTopic));
                return;
            }

            if (place == "i" && name == Id)
            {
                TakeInbox(message);
            }
            else if (place == "s")
            {
                BrokerTransportServer? server;

                lock (_gate)
                {
                    server = _names.GetValueOrDefault(name);
                }

                if (server is null)
                {
                    TraceIncoming(null, (message, ParcelVerdict.OffTopic));
                    AskLetGoAgain(name);
                    return;
                }
                var read = BrokerParcels.Read(message.Payload);
                TraceIncoming(read.Parcel, (message, read.Verdict == ParcelVerdict.Taken && read.Parcel?.Kind >= 0x80 ? ParcelVerdict.Advisory : read.Verdict));
                server?.TakeOpen(name, read);
            }
            else if (place == "d")
            {
                if (!_departures.ContainsKey(name))
                {
                    TraceIncoming(null, (message, ParcelVerdict.OffTopic));
                    return;
                }
                var read = BrokerParcels.Read(message.Payload);
                TraceIncoming(read.Parcel, (message, read.Verdict == ParcelVerdict.Taken && read.Parcel?.Kind >= 0x80 ? ParcelVerdict.Advisory : read.Verdict));
                TakeGone(read);
            }
            else
            {
                TraceIncoming(null, (message, ParcelVerdict.OffTopic));
            }
        }
        finally
        {
            message.Settle();
        }
    }

    // what reaches its inbox: each parcel of its connections, an ACCEPT or a REFUSE among them
    private void TraceIncoming(BrokerParcel? parcel, (BrokerMessage Message, ParcelVerdict Verdict) incoming)
    {
        if (IsDebugging)
        {
            TraceParcel(parcel, new ParticipantDebugEvent { Event = "parcel", Direction = "rx", Topic = incoming.Message.Topic, Bytes = incoming.Message.Payload.Length, Verdict = incoming.Verdict, Flags = parcel is null ? null : incoming.Message.Payload.Span[2] });
        }
    }

    private void TakeInbox(BrokerMessage message)
    {
        var reading = BrokerParcels.Read(message.Payload);

        if (reading.Parcel is not { } parcel)
        {
            TraceIncoming(null, (message, ParcelVerdict.NoParcel));
            Report(new InvalidDataException($"a message to the inbox of {Id} is no parcel: {reading.Why}"));

            return;
        }

        var held = _connections.GetValueOrDefault((parcel.Opener, parcel.Acceptor));

        if (reading.Why is { } why)
        {
            if (held is null)
            {
                TraceIncoming(parcel, (message, ParcelVerdict.DoesNotRead));
            }
            else
            {
                held.TakeUnread((parcel, why), message.Payload.Length);
            }

            return;
        }

        if (held is not null)
        {
            held.Take(parcel, IsDebugging ? (message.Payload.Length, message.Payload.Span[2]) : default);

            return;
        }

        TraceIncoming(parcel, (message, _connects.ContainsKey(parcel.Opener) && parcel.Kind is BrokerParcelKinds.Accept or BrokerParcelKinds.Refuse ? ParcelVerdict.Taken : ParcelVerdict.PairNotHeld));
        switch (parcel.Kind)
        {
            case BrokerParcelKinds.Accept when parcel.Layout == BrokerParcels.Layout:
                var accept = BrokerHandshake.Of(parcel);

                if (_connects.TryGetValue(parcel.Opener, out var pending))
                {
                    _connects.Remove(parcel.Opener);
                    pending.Accepted(accept);
                }
                else
                {
                    // * an ACCEPT of a connect that took another, ended or never was (spec 15.18)
                    Reset((accept.Id, (parcel.Opener, parcel.Acceptor)));
                }

                break;

            case BrokerParcelKinds.Refuse:
                if (_connects.TryGetValue(parcel.Opener, out var refused))
                {
                    _connects.Remove(parcel.Opener);
                    refused.Refused(parcel);
                }

                break;

            default:
                // a parcel of a pair it does not hold matches nothing (spec 15.21)
                break;
        }
    }

    // a GONE to a peer's departure: each connection bound to the id and the incarnation it names
    // closed, unclean, never one bound to another (spec 15.21)
    private void TakeGone(BrokerParcelReading reading)
    {
        if (reading is not { Verdict: ParcelVerdict.Taken, Parcel: { Kind: BrokerParcelKinds.Gone } gone })
        {
            return;
        }

        foreach (var connection in _connections.Values.Where((connection) =>
        {
            return connection.PeerId == gone.Id && connection.PeerIncarnation == gone.Incarnation;
        }).ToList())
        {
            connection.Drop();
        }
    }
}

/// <summary>
/// A connect's OPEN, published: what awaits its answer, its word, and what its refusal is judged by.
/// </summary>
internal sealed record OpenPublication
{
    public required BrokerPendingConnect Pending { get; init; }

    public required Task<BrokerPublished> Published { get; init; }

    public required BrokerParcel Parcel { get; init; }

    public required (long Epoch, BrokerStopRecord Stop) Asked { get; init; }
}

/// <summary>
/// A connect of a client transport, awaiting the first ACCEPT or REFUSE naming its half: what takes
/// one, in its participant's turn, and what fails it as its link goes down or its participant stops.
/// </summary>
internal sealed class BrokerPendingConnect
{
    private readonly TaskCompletionSource<BrokerConnection> _settled = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public required ulong Opener { get; init; }

    /// <summary>Its OPEN as it went, by whose word its link's loss fails it.</summary>
    public OpenPublication? Open { get; set; }

    /// <summary>Its connect's first end, which a failure of it is recorded in, in the turn that met it.</summary>
    public required ConnectEnd End { get; init; }

    /// <summary>Takes an ACCEPT naming its half: its connection made, held and opened, in that turn.</summary>
    public required Func<BrokerHandshake, BrokerConnection> Accept { get; init; }

    /// <summary>The connection it opened; failed with a <see cref="ConnectException"/> when refused, its <see cref="BrokerRefusedException"/> inner, or as its link went down.</summary>
    public Task<BrokerConnection> Settled
    {
        get
        {
            return _settled.Task;
        }
    }

    public void Accepted(BrokerHandshake accept)
    {
        _settled.TrySetResult(Accept(accept));
    }

    public void Refused(BrokerParcel refuse)
    {
        var reason = refuse.Status switch
        {
            400 => "malformed",
            426 => "layout-refused",
            _ => "busy",
        };

        Fail(BrokerRefusedException.ConnectOf(new BrokerRefusal
        {
            Reason = reason,
            Status = refuse.Status,
            Layouts = refuse.Layouts?.Select((layout) =>
            {
                return (int)layout;
            }).ToList(),
        }));
    }

    /// <summary>Fails it with <paramref name="reason"/>, unless an end of its connect came before it.</summary>
    public void Fail(Exception reason)
    {
        End.Come(reason);
        _settled.TrySetCanceled();
    }
}
