using System.Globalization;

namespace Bead;

/// <summary>What an end of a broker connection is told of it: its client's or its server's transport.</summary>
internal interface IBrokerConnectionOwner
{
    /// <summary>Whether it opened the connection: a client's, which takes no credential from its server (spec 15.22).</summary>
    bool IsOpener { get; }

    /// <summary>The acceptor's third leg came: the connection is proven, and its router told of it (spec 15.18).</summary>
    void Opened(BrokerConnection connection);

    /// <summary>An envelope came whole, with the credential its DATA carried.</summary>
    void Delivered(BrokerConnection connection, TransportMessage message);

    /// <summary>
    /// The connection ended: clean or not, what it is reported for of its own, none when nothing,
    /// and what ended it where nothing is reported; a half-open one ends telling nothing. Whether
    /// it told what it is reported for.
    /// </summary>
    bool Ended(BrokerConnection connection, BrokerConnectionEnd end);

    /// <summary>What it is reported for of its own once it ended: a parcel of it its broker refused (spec 15.1, 15.21). Whether it told it.</summary>
    bool Reported(BrokerConnection connection, Exception reason);
}

/// <summary>How a broker connection ended, as its owner is told.</summary>
internal readonly record struct BrokerConnectionEnd
{
    /// <summary>Whether it ended clean.</summary>
    public bool IsClean { get; init; }

    /// <summary>What it is reported for of its own; none when nothing.</summary>
    public Exception? Reported { get; init; }

    /// <summary>What ended it where nothing is reported: a connect under way fails with it.</summary>
    public ConnectException? Why { get; init; }
}

/// <summary>Where a broker connection stands.</summary>
internal enum BrokerConnectionState
{
    /// <summary>Accepted, its third leg awaited: it holds its place and tells nothing (spec 15.18).</summary>
    HalfOpen,

    /// <summary>Open: its parcels go both ways.</summary>
    Open,

    /// <summary>Ended: what comes of its pair is dropped.</summary>
    Closed,
}

/// <summary>What a broker connection is, as it is made.</summary>
internal sealed record BrokerConnectionSetup
{
    public required IBrokerConnectionOwner Owner { get; init; }

    public required ulong Opener { get; init; }

    public required ulong Acceptor { get; init; }

    /// <summary>The peer participant's id, proven at its third leg.</summary>
    public required string PeerId { get; init; }

    /// <summary>The peer participant's incarnation, which its connection is bound to (spec 15.21).</summary>
    public required UInt128 PeerIncarnation { get; init; }

    /// <summary>The largest parcel the peer's inbox takes whole.</summary>
    public required long PeerBound { get; init; }

    /// <summary>Whether the peer's own leg is secure, as its OPEN or its ACCEPT said.</summary>
    public required bool IsPeerSecure { get; init; }

    /// <summary>The name its OPEN reached, a server's end's (spec 15.18); none for a client's.</summary>
    public string? Name { get; init; }

    /// <summary>The last sequence this end sent: a client's OPEN, 1; none yet, 0, for a server's, whose ACCEPT it publishes.</summary>
    public required ulong Sent { get; init; }

    /// <summary>The next sequence this end awaits.</summary>
    public required ulong Awaited { get; init; }

    /// <summary>What may wait for its broker on it.</summary>
    public required long MaximumUnsentBytes { get; init; }

    /// <summary>Whether it is half-open, its third leg awaited; open otherwise.</summary>
    public required bool IsHalfOpen { get; init; }
}

/// <summary>
/// One end of a connection over a broker (spec 15.17 to 15.23): its pair, the halves both its ends
/// drew; what it sent, numbered from its first; what it awaits, by its sequence, a copy dropped and
/// a gap a loss; its envelope in parts each way; what waits for its broker; what it holds for its
/// router, paused; its heartbeat; its end. Touched on its participant's scheduler alone, but its
/// pause and its resume, which its router asks from any thread.
/// </summary>
internal sealed class BrokerConnection
{
    private readonly BrokerParticipant _participant;
    private readonly BrokerConnectionSetup _setup;
    private readonly BrokerSequence _sequence;
    private readonly BrokerParts _parts;

    // its connection's, one for every envelope it brings its server
    private readonly ClientAddress? _clientAddress;
    private Heartbeat? _heartbeat;
    private ulong _sent;
    private long _unsent;

    // * what its router paused it for: each envelope come whole held in order, its bytes counted
    // apart from its parts', and the CLOSE that came behind them, whether clean (spec 15.12, 15.23);
    // the flag set from any thread, the rest touched in its participant's turn
    private readonly Queue<TransportMessage> _held = new();
    private volatile bool _isPaused;
    private long _heldBytes;
    private bool? _closing;

    public BrokerConnection(BrokerParticipant participant, BrokerConnectionSetup setup)
    {
        _participant = participant;
        _setup = setup;
        Ordinal = participant.DrawOrdinal();
        _sent = setup.Sent;
        _sequence = new BrokerSequence(setup.Awaited);
        _parts = new BrokerParts(participant.PartsBounds, PartsLate);
        _clientAddress = setup.Owner.IsOpener ? null : new ClientAddress.Broker(setup.PeerId, participant.Adapter.Type);
        State = setup.IsHalfOpen ? BrokerConnectionState.HalfOpen : BrokerConnectionState.Open;
    }

    public long Ordinal { get; }

    public string? TraceHandle
    {
        get
        {
            return _setup.Owner.IsOpener ? "server" : ConnectionHandle;
        }
    }

    public (ulong Opener, ulong Acceptor) Pair
    {
        get
        {
            return (_setup.Opener, _setup.Acceptor);
        }
    }

    public string PeerId
    {
        get
        {
            return _setup.PeerId;
        }
    }

    public UInt128 PeerIncarnation
    {
        get
        {
            return _setup.PeerIncarnation;
        }
    }

    public bool IsPeerSecure
    {
        get
        {
            return _setup.IsPeerSecure;
        }
    }

    // the name its OPEN reached, a server's end's; none for a client's
    public string? Name
    {
        get
        {
            return _setup.Name;
        }
    }

    public BrokerConnectionState State { get; private set; }

    /// <summary>Its handle, once its router was told of it: a server's alone.</summary>
    public string? ConnectionHandle { get; set; }

    /// <summary>The rank its server drew it at, from 1; none for a client's.</summary>
    public long Arrival { get; set; }

    /// <summary>When it last delivered an envelope, on its participant's clock.</summary>
    public DateTimeOffset? LastActivity { get; private set; }

    /// <summary>What waits for its broker on it.</summary>
    public long MaximumUnsentBytes
    {
        get
        {
            return _setup.MaximumUnsentBytes;
        }
    }

    public long UnsentBytes
    {
        get
        {
            return _unsent;
        }
    }

    /// <summary>What it holds in parts.</summary>
    public long PartsBytes
    {
        get
        {
            return _parts.HeldBytes;
        }
    }

    /// <summary>The largest parcel toward its peer: the smaller of its peer's bound and what its adapter publishes to its peer's inbox (spec 15.20).</summary>
    public long Room
    {
        get
        {
            return Math.Min(_setup.PeerBound, _participant.MaximumPayloadBytes(PeerInbox));
        }
    }

    private IReadOnlyList<string> PeerInbox
    {
        get
        {
            return _participant.InboxOf(_setup.PeerId);
        }
    }

    /// <summary>What it holds, in bytes, of the envelopes its router paused it for.</summary>
    public long HeldEnvelopeBytes
    {
        get
        {
            return _heldBytes;
        }
    }

    /// <summary>
    /// Holds each envelope that comes whole for it from now on, its router paused (spec 15.12): in
    /// order, its peer's CLOSE behind them, to <c>maximumHeldEnvelopeBytes</c>, past which it is
    /// lost; its link reads on, which carries other connections. Idempotent, from any thread.
    /// </summary>
    public void Pause()
    {
        // ! a flag alone, never a lock its participant holds as it tells
        _isPaused = true;
    }

    /// <summary>
    /// Hands on what it holds, in order, in a turn of its participant's, never within this call,
    /// asking before each whether it was paused again; then a CLOSE held behind them ends it.
    /// Idempotent, from any thread.
    /// </summary>
    public void Resume()
    {
        _isPaused = false;
        _participant.Scheduler.Post(Release);
    }

    /// <summary>
    /// An envelope come whole, in its participant's turn: handed on to its owner; or, while its
    /// router paused it or anything is held, held behind what is held, in order, the connection lost
    /// past what it may hold.
    /// </summary>
    public void Hand(TransportMessage message)
    {
        if (State == BrokerConnectionState.Closed)
        {
            return;
        }

        if (!_isPaused && _held.Count == 0)
        {
            _setup.Owner.Delivered(this, message);

            return;
        }

        var bound = _participant.MaximumHeldEnvelopeBytes ?? _setup.MaximumUnsentBytes;

        if (_heldBytes + message.Bytes.Length > bound)
        {
            Lose((BrokerParcelCodes.Lost, string.Create(CultureInfo.InvariantCulture, $"what it holds for its router, paused, would pass maximumHeldEnvelopeBytes, {FailureException.ByteCountOf(bound)}")));

            return;
        }

        _heldBytes += message.Bytes.Length;
        _held.Enqueue(message);
    }

    /// <summary>Opens it: its heartbeat started, its peer's departure subscribed (spec 15.21).</summary>
    public void Open()
    {
        State = BrokerConnectionState.Open;
        _participant.Depart((_setup.PeerId, 1));
        _heartbeat = new Heartbeat(_participant.HeartbeatPeriod, new HeartbeatHooks
        {
            Ping = () =>
            {
                _participant.Scheduler.Post(() =>
                {
                    if (State == BrokerConnectionState.Open)
                    {
                        Publish(new BrokerParcel { Kind = BrokerParcelKinds.Ping });
                    }
                });
            },
            Drop = () =>
            {
                _participant.Scheduler.Post(() =>
                {
                    if (State == BrokerConnectionState.Open)
                    {
                        End((BrokerParcelCodes.Unanswered, false, null));
                    }
                });
            },
        }, new HeartbeatOptions { Clock = _participant.Platform });
    }

    /// <summary>Sends a PING, the next of its sequence: the client's third leg (spec 15.18).</summary>
    public void Ping()
    {
        Publish(new BrokerParcel { Kind = BrokerParcelKinds.Ping });
    }

    /// <summary>
    /// A parcel naming its pair, that reads: a RESET ends it at once, and one of a layout to come
    /// closes it with 1002; any other is taken in its sequence, a copy dropped, a gap a loss, and the
    /// next handed on by its kind, an advisory one skipped, and an OPEN, an ACCEPT, a REFUSE, a GONE,
    /// or anything but a DATA between an envelope's parts, closing it with 1002.
    /// </summary>
    public void Take(BrokerParcel parcel, (int Bytes, byte? Flags) incoming = default)
    {
        if (State == BrokerConnectionState.Closed)
        {
            return;
        }

        // * its peer's CLOSE held behind what it holds: nothing comes after a CLOSE but a RESET,
        // which ends it at once, what it holds lost with it (spec 15.21)
        if (_closing is not null && parcel.Kind != BrokerParcelKinds.Reset)
        {
            return;
        }

        _heartbeat?.Heard();
        var isDebugging = _participant.IsDebugging;

        if (parcel.Kind == BrokerParcelKinds.Reset)
        {
            if (isDebugging) { TraceReceive(parcel, (incoming.Bytes, ParcelVerdict.Taken, incoming.Flags)); }
            Ended(new BrokerConnectionEnd { IsClean = false });

            return;
        }

        if (parcel.Layout != BrokerParcels.Layout)
        {
            if (isDebugging) { TraceReceive(parcel, (incoming.Bytes, ParcelVerdict.Taken, incoming.Flags)); }
            Lose((BrokerParcelCodes.ProtocolError, $"a parcel of a layout to come, {BrokerParcels.HexOf(parcel.Layout)}"));

            return;
        }

        var verdict = ParcelVerdict.Taken;
        if (isDebugging)
        {
            verdict = parcel.Sequence < _sequence.Awaited ? ParcelVerdict.Copy : parcel.Sequence > _sequence.Awaited ? ParcelVerdict.Loss : BrokerParcelKinds.IsAdvisory(parcel.Kind) ? ParcelVerdict.Advisory : ParcelVerdict.Taken;
            if (verdict is ParcelVerdict.Copy or ParcelVerdict.Loss)
            {
                TraceReceive(parcel, (incoming.Bytes, verdict, incoming.Flags));
            }
        }
        if (!IsNext(parcel.Sequence))
        {
            return;
        }

        // * the third leg: the opener's first parcel naming both halves proves it reads its inbox
        if (State == BrokerConnectionState.HalfOpen)
        {
            _setup.Owner.Opened(this);

            if (State != BrokerConnectionState.Open)
            {
                return;
            }
        }

        if (isDebugging) { TraceReceive(parcel, (incoming.Bytes, verdict, incoming.Flags)); }
        if (BrokerParcelKinds.IsAdvisory(parcel.Kind))
        {
            return;
        }

        if (_parts.HeldBytes > 0 && parcel.Kind != BrokerParcelKinds.Data)
        {
            Lose((BrokerParcelCodes.ProtocolError, $"{BrokerParcels.KindNamed(parcel.Kind)} between an envelope's parts"));

            return;
        }

        switch (parcel.Kind)
        {
            case BrokerParcelKinds.Data:
                TakeData(parcel);

                break;

            case BrokerParcelKinds.Ping:
                Publish(new BrokerParcel { Kind = BrokerParcelKinds.Pong, Answers = parcel.Sequence });

                break;

            case BrokerParcelKinds.Pong:
                // a PONG answers what it heard
                break;

            case BrokerParcelKinds.Close:
                TakeClose(parcel.Code == BrokerParcelCodes.NormalClosure);

                break;

            default:
                Lose((BrokerParcelCodes.ProtocolError, $"{BrokerParcels.KindNamed(parcel.Kind)} on a connection open"));

                break;
        }
    }

    /// <summary>
    /// A parcel naming its pair that does not read: a kind to come taken in its order, a copy dropped
    /// and a gap a loss (spec 15.17); then the connection closed with 1002, reported naming it.
    /// </summary>
    public void TakeUnread((BrokerParcel Prefix, string Why) unread, int bytes = 0)
    {
        // nothing comes after a CLOSE: what comes once one is held behind what it holds is dropped
        if (State == BrokerConnectionState.Closed || _closing is not null)
        {
            return;
        }

        _heartbeat?.Heard();

        var sequence = unread.Prefix.Sequence;

        if (_participant.IsDebugging)
        {
            var verdict = BrokerParcelKinds.IsToCome(unread.Prefix.Kind) && sequence <= BrokerParcels.LargestSequence
                ? sequence < _sequence.Awaited ? ParcelVerdict.Copy : sequence > _sequence.Awaited ? ParcelVerdict.Loss : ParcelVerdict.DoesNotRead
                : ParcelVerdict.DoesNotRead;
            TraceReceive(unread.Prefix, (bytes, verdict, null));
        }
        // * a kind to come is taken in its order, a copy dropped and a gap a loss; any other closes at once
        if (BrokerParcelKinds.IsToCome(unread.Prefix.Kind) && sequence <= BrokerParcels.LargestSequence && !IsNext(sequence))
        {
            return;
        }

        Lose((BrokerParcelCodes.ProtocolError, $"a parcel that does not read: {unread.Why}"));
    }

    /// <summary>
    /// Sends an envelope in DATA parcels: whole where it fits the smaller of its peer's bound and
    /// what its adapter publishes to its peer's inbox, in parts otherwise, each as large as that bound
    /// lets it but the last, the credential on the first (spec 15.20); each held to what may wait for
    /// its broker. The part that carries a credential, and each of an envelope whose payload holds one, lives in its broker twice its heartbeat, none
    /// when its heartbeat is never, so that a credential waits there no longer than a live connection
    /// may be silent (spec 15.22).
    /// </summary>
    public void Send(TransportMessage message)
    {
        if (State != BrokerConnectionState.Open)
        {
            return;
        }

        var credential = string.IsNullOrEmpty(message.Credential) ? null : message.Credential;
        var limit = Room;
        var parts = BrokerParts.Cut(message.Bytes, (limit, credential));

        // ! none where its sender sends what no parcel fits: refused before it came, as Fits says
        if (parts.Count == 0)
        {
            return;
        }

        var heartbeat = _participant.HeartbeatPeriod;
        TimeSpan? life = heartbeat == Timeout.InfiniteTimeSpan ? null : heartbeat * 2;

        foreach (var part in parts)
        {
            _ = Publish((part, part.Credential is null && !message.IsCredential ? null : life));
        }
    }

    /// <summary>
    /// Publishes a parcel of its pair to its peer's inbox, the one way each of its parcels goes: the
    /// next of its sequence, a RESET unnumbered, what waits for its broker counted until it is taken.
    /// A parcel but a CLOSE that would take that past <c>maximumUnsentBytes</c> loses the connection
    /// instead, a CLOSE of 4000, reported naming the bound (spec 15.23); once it ended, none goes.
    /// </summary>
    public void Publish(BrokerParcel parcel)
    {
        _ = Publish((parcel, null));
    }

    /// <summary>
    /// As <see cref="Publish(BrokerParcel)"/>, living in its broker as long as given, where its
    /// adapter offers a message's life; what its broker says of it, none when nothing went.
    /// </summary>
    public Task<BrokerPublished>? Publish((BrokerParcel Parcel, TimeSpan? ExpiresAfter) publication)
    {
        var (parcel, expiresAfter) = publication;

        // its peer's CLOSE came, held behind what it holds: nothing goes after a CLOSE
        if (State == BrokerConnectionState.Closed || _closing is not null)
        {
            return null;
        }

        var isReset = parcel.Kind == BrokerParcelKinds.Reset;
        parcel = parcel with { Opener = _setup.Opener, Acceptor = _setup.Acceptor, Sequence = isReset ? 0 : _sent + 1 };
        var bytes = BrokerParcels.Write(parcel);

        // ! held before its sequence is taken: the CLOSE that loses the connection is the next, with
        // no gap before it
        if (parcel.Kind != BrokerParcelKinds.Close && _unsent + bytes.Length > _setup.MaximumUnsentBytes)
        {
            Lose((BrokerParcelCodes.Lost, string.Create(CultureInfo.InvariantCulture, $"what waits for its broker would pass maximumUnsentBytes, {FailureException.ByteCountOf(_setup.MaximumUnsentBytes)}")));

            return null;
        }

        if (!isReset)
        {
            _sent += 1;
        }

        _unsent += bytes.Length;

        var asked = _participant.AskedUnder;
        var published = _participant.Publish(new BrokerPublication { Topic = PeerInbox, Payload = bytes, ExpiresAfter = expiresAfter }, parcel);

        _ = published.ContinueWith(
            (done) =>
            {
                _participant.Scheduler.Post(() =>
                {
                    _unsent -= bytes.Length;
                    Published((parcel, done), asked);
                });
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        return published;
    }

    /// <summary>
    /// Closes it of this end's own: a CLOSE of <paramref name="close"/>'s code handed to its adapter
    /// in this turn, its other end told, a half-open one's among them, which its client holds open;
    /// this end's owner told as it says. What its broker says of that CLOSE, none when none went.
    /// </summary>
    public Task<BrokerPublished>? Close((int Code, bool IsClean) close)
    {
        if (State == BrokerConnectionState.Closed)
        {
            return null;
        }

        var published = Publish((new BrokerParcel { Kind = BrokerParcelKinds.Close, Code = close.Code }, null));

        Ended(new BrokerConnectionEnd { IsClean = close.IsClean });

        return published;
    }

    /// <summary>
    /// Lets go of it at once, sending nothing, unclean: its link lost, its peer gone, or a half-open
    /// one forgotten; <paramref name="why"/> what ended it where nothing is reported, which a connect
    /// under way fails with.
    /// </summary>
    public void Drop(ConnectException? why = null)
    {
        Ended(new BrokerConnectionEnd { IsClean = false, Why = why });
    }

    /// <summary>Sends a RESET of its pair to its peer, unsequenced, and lets go of it, unclean.</summary>
    public void Reset()
    {
        if (State == BrokerConnectionState.Closed)
        {
            return;
        }

        Publish(new BrokerParcel { Kind = BrokerParcelKinds.Reset });
        Ended(new BrokerConnectionEnd { IsClean = false });
    }

    // * in its participant's turn, a parcel's outcome: one its broker refused, or no subscriber
    // took, ends it as a dropped socket does, its peer's inbox gone; the refusal reported, naming it,
    // to its owner, unless its stop or its link's loss failed it (spec 15.1, 15.21)
    private void Published((BrokerParcel Parcel, Task<BrokerPublished> Done) outcome, (long Epoch, BrokerStopRecord Stop) asked)
    {
        var (parcel, done) = outcome;
        var refused = _participant.RefusalOf(parcel, (done, asked));

        if (State == BrokerConnectionState.Closed)
        {
            // * traced once its owner told it alone (debugging 13.6)
            if (refused is not null && _setup.Owner.Reported(this, refused) && _participant.IsDebugging)
            {
                _participant.Trace(new ParticipantDebugEvent { Event = "report", Report = refused.Message, Connection = Ordinal, ConnectionHandle = TraceHandle });
            }

            return;
        }

        if (refused is not null)
        {
            Ended(new BrokerConnectionEnd { IsClean = false, Reported = refused });
        }
        else if (!done.IsCompletedSuccessfully || done.Result == BrokerPublished.NoSubscriber)
        {
            Drop();
        }
    }

    // its parts' timer, on the clock's thread: judged in its participant's turn, lost when late
    private void PartsLate()
    {
        _participant.Scheduler.Post(() =>
        {
            if (State == BrokerConnectionState.Closed || _parts.HeldBytes == 0)
            {
                return;
            }

            if (_parts.IsLate())
            {
                Lose((BrokerParcelCodes.Lost, _parts.LateOf()));
            }
            else
            {
                _parts.Rearm();
            }
        });
    }

    private void TraceReceive(BrokerParcel parcel, (int Bytes, ParcelVerdict Verdict, byte? Flags) incoming)
    {
        _participant.TraceParcel(parcel, new ParticipantDebugEvent
        {
            Event = "parcel",
            Direction = "rx",
            Topic = _participant.InboxOf(_participant.Id),
            Bytes = incoming.Bytes,
            Flags = incoming.Flags,
            Connection = Ordinal,
            ConnectionHandle = TraceHandle,
            Verdict = incoming.Verdict,
            Awaited = incoming.Verdict == ParcelVerdict.Loss ? _sequence.Awaited : null,
            Came = incoming.Verdict == ParcelVerdict.Loss ? parcel.Sequence : null,
        });
    }


    // whether a sequence is the next awaited; a copy dropped, a gap a loss
    private bool IsNext(ulong sequence)
    {
        switch (_sequence.Take(sequence))
        {
            case BrokerTaking.Copy:
                return false;

            case BrokerTaking.Gap:
                Lose((BrokerParcelCodes.Lost, _sequence.GapOf(sequence)));

                return false;

            default:
                return true;
        }
    }

    private void TakeData(BrokerParcel parcel)
    {
        // ! nothing is carried toward an opener (spec 15.22)
        if (_setup.Owner.IsOpener && parcel.Credential is not null)
        {
            Lose((BrokerParcelCodes.ProtocolError, "a DATA toward its client carries a credential, which no server's does"));

            return;
        }

        var taken = _parts.Take((parcel.Carried, parcel.Has(BrokerParcelFlags.More), parcel.Credential));

        if (taken.Lost is { } lost)
        {
            Lose(lost);

            return;
        }

        if (taken.Envelope is { } envelope)
        {
            LastActivity = _participant.Clock.GetUtcNow();
            Hand(new TransportMessage(envelope, false)
            {
                Credential = taken.Credential,
                ClientAddress = _clientAddress,
            });
        }
    }

    // * a resume's turn: what it holds handed on, in order, each after asking whether its router
    // paused it again, which handing one may do; then a CLOSE held behind them ends it (spec 15.21)
    private void Release()
    {
        while (!_isPaused && State != BrokerConnectionState.Closed && _held.TryDequeue(out var message))
        {
            _heldBytes -= message.Bytes.Length;
            _setup.Owner.Delivered(this, message);
        }

        if (!_isPaused && _held.Count == 0 && _closing is { } isClean)
        {
            Ended(new BrokerConnectionEnd { IsClean = isClean });
        }
    }

    // a CLOSE ends its connection once all before it was handed on: at once, unless what its router
    // paused it for is held, which it then waits behind, its heartbeat stopped
    private void TakeClose(bool isClean)
    {
        if (_held.Count == 0)
        {
            Ended(new BrokerConnectionEnd { IsClean = isClean });

            return;
        }

        _closing = isClean;
        _heartbeat?.Stop();
    }

    // lost of its own: a CLOSE of its code, its end unclean, reported naming why (spec 15.1)
    private void Lose((int Code, string Why) lost)
    {
        if (State == BrokerConnectionState.Closed)
        {
            return;
        }

        Publish(new BrokerParcel { Kind = BrokerParcelKinds.Close, Code = lost.Code });

        var subject = ConnectionHandle ?? (_setup.Owner.IsOpener ? $"the connection to {_setup.PeerId}" : $"a half-open connection of {_setup.PeerId}");

        Ended(new BrokerConnectionEnd { IsClean = false, Reported = new IOException(string.Create(CultureInfo.InvariantCulture, $"{subject} is closed with {lost.Code}: {lost.Why}")) });
    }

    // a CLOSE of a code sent, unclean, unreported: the heartbeat's own drop
    private void End((int Code, bool IsClean, Exception? Reported) end)
    {
        Publish(new BrokerParcel { Kind = BrokerParcelKinds.Close, Code = end.Code });
        Ended(new BrokerConnectionEnd { IsClean = end.IsClean, Reported = end.Reported });
    }

    // its end, once: its heartbeat and its parts let go of, its participant and its owner told
    private void Ended(BrokerConnectionEnd end)
    {
        if (State == BrokerConnectionState.Closed)
        {
            return;
        }

        var wasOpen = State == BrokerConnectionState.Open;

        State = BrokerConnectionState.Closed;
        _heartbeat?.Stop();
        _parts.Stop();
        _held.Clear();
        _heldBytes = 0;
        _participant.Forget(this);

        if (wasOpen)
        {
            _participant.Depart((_setup.PeerId, -1));
        }

        // * traced once its owner told what it is reported for alone (debugging 13.6)
        if (_setup.Owner.Ended(this, end) && end.Reported is { } reported && _participant.IsDebugging)
        {
            _participant.Trace(new ParticipantDebugEvent { Event = "report", Report = reported.Message, Connection = Ordinal, ConnectionHandle = TraceHandle });
        }
    }
}
