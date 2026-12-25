using System.Globalization;

namespace Bead;

/// <summary>
/// How much a router reads, writes and holds. What a router's options leave out is
/// <see cref="Default"/>'s. They must hold together, or the router is an
/// <see cref="ArgumentException"/>: <see cref="Validate"/> says how.
/// </summary>
public sealed record RouterLimits
{
    // constants

    // what a failure's envelope holds besides its detail: its prefix, the announcement it may carry,
    // and its record
    private const int FailureOverheadBytes = 8 + Credential.AnnouncementBytes + 4;

    // spec 12.2's ranges: an envelope's and a chunk's floor, and their ceiling
    private const int EnvelopeFloor = 64;

    private const int ByteCeiling = 1_073_741_823;

    private readonly int _maximumTransfers = 4;

    /// <summary>The limits a router holds by when its options say nothing.</summary>
    public static RouterLimits Default { get; } = new();

    /// <summary>
    /// A router's limits over a transport that carries each envelope whole and no transfer — HTTP's,
    /// whose body is the envelope: no transfer either way, a payload up to what one envelope holds,
    /// and a window the rules want and nothing reads. <paramref name="limits"/> that ask for a
    /// transfer, a <see cref="MaximumTransfers"/> given other than 0, are an
    /// <see cref="ArgumentException"/>; the chunk and the window are replaced, given or not.
    /// </summary>
    internal static RouterLimits WholeEnvelopeOf(RouterLimits? limits)
    {
        var given = limits ?? Default;

        // ! a transfer asked for over a transport that carries none would fail a call far from its
        // cause: refused as it is built (spec 15.11)
        if (given.IsMaximumTransfersGiven && given.MaximumTransfers != 0)
        {
            throw new ArgumentException(string.Create(CultureInfo.InvariantCulture,
                $"a transport of whole envelopes carries no transfer: {nameof(MaximumTransfers)} is 0, not {given.MaximumTransfers}"));
        }

        // before the chunk and the window are set from it (spec 15.11)
        if (given.MaximumEnvelopeBytes is < EnvelopeFloor or > ByteCeiling)
        {
            throw new ArgumentException(string.Create(CultureInfo.InvariantCulture,
                $"{nameof(MaximumEnvelopeBytes)} is a whole number from {EnvelopeFloor} to {ByteCeiling}, not {given.MaximumEnvelopeBytes}"));
        }

        return given with
        {
            ChunkBytes = given.MaximumEnvelopeBytes,
            MaximumTransfers = 0,
            WindowBytes = 2 * given.MaximumEnvelopeBytes,
        };
    }

    /// <summary>
    /// The bytes the transfers the router receives reserve together: each one's total, from its
    /// admission until its payload is whole or it ends; from 1 to 9,007,199,254,740,991 bytes.
    /// </summary>
    public long BufferedBytesBudget { get; init; } = 268_435_456;

    /// <summary>
    /// A chunk's envelope, its header included, in bytes: a payload whose envelope would be larger
    /// goes as a transfer, in chunks of this size. Both ends are set alike.
    /// </summary>
    public int ChunkBytes { get; init; } = LimitDefaults.ChunkBytes;

    /// <summary>The runs of bytes apart one transfer received may hold before it is whole.</summary>
    public int MaximumChunkRuns { get; init; } = 1_024;

    /// <summary>A failure's detail, in bytes, cut at a character's boundary, written and read.</summary>
    public int MaximumDetailBytes { get; init; } = LimitDefaults.MaximumDetailBytes;

    /// <summary>
    /// The calls a connection's peer has this side answer at once, each from its request until its
    /// answer is wholly sent, its cancel or its connection's close; and the calls this side has wait
    /// on a connection, each failed before it goes past them. Both ends are set alike.
    /// </summary>
    public int MaximumAnsweringCalls { get; init; } = LimitDefaults.MaximumAnsweringCalls;

    /// <summary>A whole envelope, its header included, in bytes, as it comes in and goes out.</summary>
    public int MaximumEnvelopeBytes { get; init; } = LimitDefaults.MaximumEnvelopeBytes;

    /// <summary>A whole payload, in bytes, sent in one envelope or as a transfer.</summary>
    public int MaximumPayloadBytes { get; init; } = LimitDefaults.MaximumPayloadBytes;

    /// <summary>
    /// The transfers a connection receives at once; 0 sends and takes none. A transport of whole
    /// envelopes refuses any other given.
    /// </summary>
    public int MaximumTransfers
    {
        get
        {
            return _maximumTransfers;
        }
        init
        {
            _maximumTransfers = value;
            IsMaximumTransfersGiven = true;
        }
    }

    // whether MaximumTransfers was given, its default among what may be, so a transport of whole
    // envelopes refuses a transfer asked for and takes the default unasked
    internal bool IsMaximumTransfersGiven { get; private init; }

    /// <summary>
    /// How long a transfer waits for its next chunk or credit before it stalls: from 1 to 2³¹ − 1
    /// milliseconds, rounded to the nearest whole one, never zero nor infinite. Half of it, in whole
    /// milliseconds rounded down, is how long an opening waits for the budget.
    /// </summary>
    public TimeSpan TransferInactivityTimeout { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>How far past the bytes it received, contiguous, a receiver lets its sender send.</summary>
    public int WindowBytes { get; init; } = 4_194_304;

    /// <summary>
    /// The bound of a failure's detail it writes: <see cref="MaximumDetailBytes"/>, within what an
    /// envelope of <see cref="MaximumEnvelopeBytes"/> holds of one besides its header (spec 7.4).
    /// </summary>
    internal int DetailBytes
    {
        get
        {
            return Math.Min(MaximumDetailBytes, MaximumEnvelopeBytes - FailureOverheadBytes);
        }
    }

    /// <summary>
    /// These limits, checked against their ranges in spec 12.2's order, then their relations,
    /// then the transfer's inactivity held by spec 1.4. Throws an <see cref="ArgumentException"/>
    /// for the first range or relation that fails, an <see cref="ArgumentOutOfRangeException"/>
    /// for the inactivity.
    /// </summary>
    public RouterLimits Validate()
    {
        // each limit's floor and ceiling, in spec 12.2's order
        (string Name, long Value, long Minimum, long Maximum)[] limits =
        [
            (nameof(BufferedBytesBudget), BufferedBytesBudget, 1, 9007199254740991L),
            (nameof(ChunkBytes), ChunkBytes, EnvelopeFloor, ByteCeiling),
            (nameof(MaximumAnsweringCalls), MaximumAnsweringCalls, 1, 2147483647L),
            (nameof(MaximumChunkRuns), MaximumChunkRuns, 1, 2147483647L),
            (nameof(MaximumDetailBytes), MaximumDetailBytes, 0, 16777215L),
            (nameof(MaximumEnvelopeBytes), MaximumEnvelopeBytes, EnvelopeFloor, ByteCeiling),
            (nameof(MaximumPayloadBytes), MaximumPayloadBytes, 1, ByteCeiling),
            (nameof(MaximumTransfers), MaximumTransfers, 0, 2147483647L),
            (nameof(WindowBytes), WindowBytes, 128, 2147483647L),
        ];

        foreach (var (name, value, minimum, maximum) in limits)
        {
            if (value < minimum || value > maximum)
            {
                throw new ArgumentException(string.Create(CultureInfo.InvariantCulture,
                    $"{name} is a whole number from {minimum} to {maximum}, not {value}"));
            }
        }

        (string Rule, bool Holds)[] rules =
        [
            ("a chunk's envelope is an envelope at most",
                ChunkBytes <= MaximumEnvelopeBytes),
            ("a window holds two chunks at least, so a sender waits for no credit it is owed",
                (long)WindowBytes >= 2L * ChunkBytes),
            ("a payload fits in the budget of the transfers received", MaximumPayloadBytes <= BufferedBytesBudget),
        ];

        foreach (var (rule, holds) in rules)
        {
            if (!holds)
            {
                throw new ArgumentException($"the router's limits do not hold together: {rule}");
            }
        }

        // never, refused: a silent transfer stalls in time, and the call id it keeps reserved goes free;
        // held, as its failures' details say it on the wire
        var held = Clocks.AssertHeldFinite(("a transfer's inactivity", nameof(TransferInactivityTimeout)), TransferInactivityTimeout);

        return held == TransferInactivityTimeout ? this : this with { TransferInactivityTimeout = held };
    }
}
