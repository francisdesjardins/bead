using System.Collections.Concurrent;

namespace Bead.Tests;

/// <summary>
/// An adapter that writes down each call its participant makes of it, in order, and passes it on:
/// what it publishes to a topic bounded by <see cref="Room"/> when given; its leg secure as
/// <see cref="Secure"/> says when given; each start after its first <see cref="Starts"/> refused as
/// it returns when given; its first <see cref="Refuses"/> starts refused as a misuse, as an adapter
/// whose link is up already refuses one, when given; each start waiting for its stop's token, then
/// failing, where <see cref="GivesUp"/> says so; each start awaiting what <see cref="AtStart"/> does
/// first, when given; each start after its first
/// <see cref="HoldsStart"/> held, heeding no token, until the test releases it, when given, and each
/// one while <see cref="HoldingStarts"/> holds; and each
/// start refused as a misuse while <see cref="Refusing"/> holds, as its broker would refuse one while
/// a link of its id is up, decided before its participant hears a loss, so no thread races it; each
/// subscription to a server's name made at once, its broker's word held until the test grants,
/// refuses or fails it, a refusal letting it go again, while <see cref="HoldsNames"/> says so, each
/// held failed with <see cref="FailsAtStop"/> as its stop is called, where it gives one; each
/// subscription answered as <see cref="AtSubscribe"/> answers it, where it answers one; each
/// unsubscription of a server's name held, unmade, until the test settles it, made then or failed as
/// it says, while <see cref="HoldsUnsubscribes"/> says so, one asked on a link since lost made on
/// none; each stop held, until the test releases it, where
/// <see cref="HoldsStops"/> says so, or settled as it is called, its broker's end of it left to
/// come, where <see cref="StopsAtOnce"/> says so; the CLOSE of the opener <see cref="HoldsClose"/> names, when
/// it names one, held, never handed on, until the test settles it, refused or taken by no subscriber;
/// each parcel of a kind <see cref="HoldsKinds"/> names held so too, each of a kind
/// <see cref="RefusesKinds"/> names refused at once and written down in <see cref="Refused"/>, each
/// of a kind <see cref="UnheardKinds"/> names taken by no subscriber at once,
/// <see cref="AtPing"/> called as a PING goes, and <see cref="AtUnsubscribe"/> as an unsubscription
/// is asked.
/// </summary>
internal sealed class CallingAdapter(MemoryBrokerAdapter inner) : IBrokerAdapter
{
    // the starts it holds, unreleased, the first asked first
    private readonly ConcurrentQueue<TaskCompletionSource> _held = new();

    // the stops it holds, unreleased, the first asked first
    private readonly ConcurrentQueue<TaskCompletionSource> _stops = new();

    // the subscriptions to a server's name it holds, ungranted, the first asked first, under their gate
    private readonly List<HeldName> _names = [];

    private readonly Lock _naming = new();

    // the unsubscriptions of a server's name it holds, unsettled, the first asked first
    private readonly ConcurrentQueue<(TaskCompletionSource Settle, Task Answer)> _unsubscribing = new();

    // the CLOSEs it holds, unsettled, the first asked first
    private readonly ConcurrentQueue<TaskCompletionSource<BrokerPublished>> _closes = new();

    // the parcels of the kinds it holds, unsettled, the first asked first
    private readonly ConcurrentQueue<TaskCompletionSource<BrokerPublished>> _parcels = new();

    // the opener whose CLOSE it holds, set by the test from its own thread
    private readonly Lock _closing = new();

    private ulong? _holdsClose;

    // whether a start is refused as a misuse, set by the test from its own thread
    private volatile bool _refusing;

    // whether each start is held, set by the test from its own thread
    private volatile bool _holdingStarts;

    // whether each subscription and each unsubscription of a server's name is held, set by the test
    // from its own thread
    private volatile bool _holdsNames;

    private volatile bool _holdsUnsubscribes;

    // the links started beneath it, so that what a lost link asked reaches no later one
    private int _generation;

    // the listeners its participant holds on it, counted as they come and go
    private int _listening;

    public long? Room { get; init; }

    public bool? Secure { get; init; }

    public int? Starts { get; init; }

    public int? Refuses { get; init; }

    public bool GivesUp { get; init; }

    /// <summary>What each start awaits first, as an adapter's own code; none when null.</summary>
    public Func<Task>? AtStart { get; init; }

    public int? HoldsStart { get; init; }

    public bool HoldsStops { get; init; }

    public bool StopsAtOnce { get; init; }

    /// <summary>
    /// What answers a subscription in its place, its broker asked nothing, where it gives an answer
    /// for that topic; set by the test from its own thread.
    /// </summary>
    public Func<IReadOnlyList<string>, Func<Task>?>? AtSubscribe { get; set; }

    /// <summary>
    /// What each subscription to a server's name it holds fails with as its stop is called, as an
    /// adapter whose stop fails what its link awaited; none when null.
    /// </summary>
    public Exception? FailsAtStop { get; set; }

    public bool HoldsNames
    {
        get
        {
            return _holdsNames;
        }

        set
        {
            _holdsNames = value;
        }
    }

    public bool HoldsUnsubscribes
    {
        get
        {
            return _holdsUnsubscribes;
        }

        set
        {
            _holdsUnsubscribes = value;
        }
    }

    /// <summary>The subscriptions to a server's name it holds, ungranted.</summary>
    public int Naming
    {
        get
        {
            lock (_naming)
            {
                return _names.Count;
            }
        }
    }

    /// <summary>The unsubscriptions of a server's name it holds, unsettled.</summary>
    public int Unsubscribing
    {
        get
        {
            return _unsubscribing.Count;
        }
    }

    /// <summary>The stops it holds, unreleased.</summary>
    public int Stopping
    {
        get
        {
            return _stops.Count;
        }
    }

    /// <summary>The opener whose CLOSE it holds, never handed on, until the test settles it; none when null.</summary>
    public ulong? HoldsClose
    {
        get
        {
            lock (_closing)
            {
                return _holdsClose;
            }
        }

        set
        {
            lock (_closing)
            {
                _holdsClose = value;
            }
        }
    }

    /// <summary>The kinds of the parcels it holds, never handed on, until the test settles each.</summary>
    public IReadOnlySet<byte> HoldsKinds { get; init; } = new HashSet<byte>();

    /// <summary>The kinds of the parcels it refuses at once, as a PUBACK of 0x87 would, read as each goes.</summary>
    public IReadOnlySet<byte> RefusesKinds { get; init; } = new HashSet<byte>();

    /// <summary>The kinds of the parcels its broker says at once no subscriber takes, never handed on.</summary>
    public IReadOnlySet<byte> UnheardKinds { get; init; } = new HashSet<byte>();

    /// <summary>Each parcel it refused, in the order it refused them.</summary>
    public ConcurrentQueue<BrokerParcel> Refused { get; } = new();

    /// <summary>What it calls as a PING goes, before it holds, refuses or hands it on.</summary>
    public Action? AtPing { get; init; }

    /// <summary>What it calls as an unsubscription is asked, before it holds or makes it; set by the test from its own thread.</summary>
    public Action? AtUnsubscribe { get; set; }

    /// <summary>What it calls as a publication is asked, before it holds, refuses or hands it on; set by the test from its own thread.</summary>
    public Action? AtPublish { get; set; }

    /// <summary>What each stop fails with, its link ended; none when null.</summary>
    public Exception? StopFailure { get; init; }

    /// <summary>The kind of each parcel it held, in the order it held them.</summary>
    public ConcurrentQueue<byte> HeldKinds { get; } = new();

    /// <summary>The CLOSEs it holds, unsettled.</summary>
    public int Closing
    {
        get
        {
            return _closes.Count;
        }
    }

    /// <summary>The listeners its participant holds on it, of its messages and of its link's loss.</summary>
    public int Listening
    {
        get
        {
            return Volatile.Read(ref _listening);
        }
    }

    /// <summary>Whether each start is refused as a misuse, as a link of its id up already is.</summary>
    public bool Refusing
    {
        get
        {
            return _refusing;
        }

        set
        {
            _refusing = value;
        }
    }

    /// <summary>Whether each start is held, heeding no token, until the test releases it.</summary>
    public bool HoldingStarts
    {
        get
        {
            return _holdingStarts;
        }

        set
        {
            _holdingStarts = value;
        }
    }

    /// <summary>The starts it holds, unreleased.</summary>
    public int Holding
    {
        get
        {
            return _held.Count;
        }
    }

    public event Action<BrokerMessage>? Message
    {
        add
        {
            Interlocked.Increment(ref _listening);
            inner.Message += value;
        }

        remove
        {
            Interlocked.Decrement(ref _listening);
            inner.Message -= value;
        }
    }

    public event Action<BrokerDown>? Down
    {
        add
        {
            Interlocked.Increment(ref _listening);
            inner.Down += value;
        }

        remove
        {
            Interlocked.Decrement(ref _listening);
            inner.Down -= value;
        }
    }

    /// <summary>Each call its participant made of it, in order.</summary>
    public ConcurrentQueue<string> Calls { get; } = new();

    /// <summary>Each server's name a subscription asked for, with its group, in order.</summary>
    public ConcurrentQueue<(string Name, string? Group)> NameSubscriptions { get; } = new();

    /// <summary>What each unsubscription of a server's name fails with; none when null.</summary>
    public Exception? NameLetGoFailure { get; set; }

    /// <summary>What an ACCEPT waits on before it is published.</summary>
    public Task? AcceptGate { get; init; }

    /// <summary>What it gave its participant for each subscription to a server's name it held, in the order asked.</summary>
    public ConcurrentQueue<Task> NameAnswers { get; } = new();

    // ! not the last asked: a participant may ask again before the test reads which one it answered
    /// <summary>
    /// What it gave its participant for the subscription to a server's name the test answered last:
    /// what a test awaits to know that answer is on its participant's scheduler.
    /// </summary>
    public Task NameAnswered { get; private set; } = Task.CompletedTask;

    /// <summary>What it gave its participant for the unsubscription of a server's name the test answered last.</summary>
    public Task LetGoAnswered { get; private set; } = Task.CompletedTask;

    public string Type
    {
        get
        {
            return inner.Type;
        }
    }

    public string Id
    {
        get
        {
            return inner.Id;
        }
    }

    public BrokerCapabilities Capabilities
    {
        get
        {
            return inner.Capabilities;
        }
    }

    public BrokerDelivery Delivery
    {
        get
        {
            return inner.Delivery;
        }
    }

    public bool IsSecure
    {
        get
        {
            return Secure ?? inner.IsSecure;
        }
    }

    public long ReceiveBound(IReadOnlyList<string> topic)
    {
        return inner.ReceiveBound(topic);
    }

    public Task Start(BrokerStart? start = null)
    {
        Calls.Enqueue("start");

        var started = Calls.Count((call) =>
        {
            return call == "start";
        });

        if (Starts is { } starts && started > starts)
        {
            return Task.FromException(new IOException("refused at once"));
        }

        if (_refusing || (Refuses is { } refuses && started <= refuses))
        {
            return Task.FromException(new InvalidOperationException($"the link of {Id} is up already"));
        }

        if (GivesUp)
        {
            return GivingUp(start);
        }

        if (AtStart is { } first)
        {
            return Behind(first, start);
        }

        if ((HoldsStart is { } holds && started > holds) || _holdingStarts)
        {
            return Held(start);
        }

        Interlocked.Increment(ref _generation);

        return inner.Start(start);
    }

    /// <summary>Releases the start its participant asked first of those it holds.</summary>
    public bool Release()
    {
        return _held.TryDequeue(out var release) && release.TrySetResult();
    }

    /// <summary>Releases the stop its participant asked first of those it holds.</summary>
    public bool ReleaseStop()
    {
        return _stops.TryDequeue(out var release) && release.TrySetResult();
    }

    /// <summary>Grants the subscription to a server's name its participant asked first, its broker's word.</summary>
    public bool GrantName()
    {
        return GrantNameAt(0);
    }

    /// <summary>
    /// Grants the subscription to a server's name at <paramref name="index"/> of those it holds, in
    /// the order its participant asked them, its broker's word.
    /// </summary>
    public bool GrantNameAt(int index)
    {
        return TakeName(index) is { } held && held.Grant.TrySetResult();
    }

    /// <summary>
    /// Fails the subscription to a server's name its participant asked first with
    /// <paramref name="failure"/>, as its adapter would, its broker asked nothing: on the caller's
    /// thread, what awaits it going on there where it can.
    /// </summary>
    public bool FailName(Exception failure)
    {
        return TakeName(0) is { } held && held.Answer.TrySetException(failure);
    }

    // the subscription to a server's name at `index` of those it holds, held no more; none past them
    private HeldName? TakeName(int index)
    {
        lock (_naming)
        {
            if (index >= _names.Count)
            {
                return null;
            }

            var held = _names[index];

            _names.RemoveAt(index);
            NameAnswered = held.Answer.Task;

            return held;
        }
    }

    /// <summary>
    /// Holds no subscription nor unsubscription of a server's name from now on, and grants or makes
    /// each it holds still: what a test calls before its participant's dispose, which awaits them.
    /// </summary>
    public void Unhold()
    {
        _holdsNames = false;
        _holdsUnsubscribes = false;

        while (GrantName())
        {
        }

        while (SettleUnsubscribe())
        {
        }
    }

    /// <summary>Refuses the subscription to a server's name its participant asked first with <paramref name="failure"/>, its broker's word.</summary>
    public bool RefuseName(Exception failure)
    {
        return TakeName(0) is { } held && held.Grant.TrySetException(failure);
    }

    /// <summary>
    /// Settles the unsubscription its participant asked first of those it holds: made then, or
    /// failed with <paramref name="failure"/> where one is given.
    /// </summary>
    public bool SettleUnsubscribe(Exception? failure = null)
    {
        if (!_unsubscribing.TryDequeue(out var held))
        {
            return false;
        }

        var (settle, answer) = held;

        LetGoAnswered = answer;

        return failure is null ? settle.TrySetResult() : settle.TrySetException(failure);
    }

    /// <summary>
    /// Settles the CLOSE its participant published first of those it holds: refused with
    /// <paramref name="failure"/> where one is given, taken by no subscriber otherwise.
    /// </summary>
    public bool SettleClose(Exception? failure = null)
    {
        if (!_closes.TryDequeue(out var settle))
        {
            return false;
        }

        return failure is null ? settle.TrySetResult(BrokerPublished.NoSubscriber) : settle.TrySetException(failure);
    }

    /// <summary>
    /// Settles the parcel of a kind it holds its participant published first: refused with
    /// <paramref name="failure"/> where one is given, <paramref name="published"/> otherwise.
    /// </summary>
    public bool SettleParcel(Exception? failure = null, BrokerPublished published = BrokerPublished.NoSubscriber)
    {
        if (!_parcels.TryDequeue(out var settle))
        {
            return false;
        }

        return failure is null ? settle.TrySetResult(published) : settle.TrySetException(failure);
    }

    // * it waits for its stop's token, then fails, saying so
    private static async Task GivingUp(BrokerStart? start)
    {
        var stopping = start?.CancellationToken ?? CancellationToken.None;

        await Task.Delay(Timeout.InfiniteTimeSpan, stopping).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);

        throw new IOException("the adapter gave up its start");
    }

    // it does what it is told first, then starts
    private async Task Behind(Func<Task> first, BrokerStart? start)
    {
        await first();
        Interlocked.Increment(ref _generation);
        await inner.Start(start);
    }

    // * held as it is asked, its token unheard: it goes on once the test releases it
    private async Task Held(BrokerStart? start)
    {
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        _held.Enqueue(release);
        await release.Task;
        Interlocked.Increment(ref _generation);
        await inner.Start(start);
    }

    public Task Subscribe(IReadOnlyList<string> topic, BrokerSubscription? subscription = null)
    {
        Calls.Enqueue($"subscribe {string.Join('/', topic)}");
        if (topic is [_, "s", var name])
        {
            NameSubscriptions.Enqueue((name, subscription?.Group));
        }

        if (AtSubscribe?.Invoke(topic) is { } answered)
        {
            return answered();
        }

        if (HoldsNames && topic is [_, "s", _])
        {
            // * made as it is asked: its broker's word held until the test grants it; what its
            // participant awaits settled by that word, or failed at once by the test
            var held = new HeldName();
            var subscribing = inner.Subscribe(topic, subscription);

            _ = Granted((held.Grant.Task, subscribing), (topic, Volatile.Read(ref _generation))).ContinueWith(
                (granted) =>
                {
                    if (granted.Exception is { } failed)
                    {
                        held.Answer.TrySetException(failed.InnerExceptions);
                    }
                    else
                    {
                        held.Answer.TrySetResult();
                    }
                },
                CancellationToken.None,
                TaskContinuationOptions.ExecuteSynchronously,
                TaskScheduler.Default);

            // ! its answer listed before the test can see it held, so that what the test awaits is there
            NameAnswers.Enqueue(held.Answer.Task);

            lock (_naming)
            {
                _names.Add(held);
            }

            return held.Answer.Task;
        }

        return inner.Subscribe(topic, subscription);
    }

    public Task Unsubscribe(IReadOnlyList<string> topic)
    {
        Calls.Enqueue($"unsubscribe {string.Join('/', topic)}");
        AtUnsubscribe?.Invoke();

        if (topic is [_, "s", _] && NameLetGoFailure is { } failed)
        {
            return Task.FromException(failed);
        }

        if (HoldsUnsubscribes && topic is [_, "s", _])
        {
            var settle = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            var answer = Unsubscribed((settle.Task, topic), Volatile.Read(ref _generation));

            _unsubscribing.Enqueue((settle, answer));

            return answer;
        }

        return inner.Unsubscribe(topic);
    }

    // its broker's word once the test granted it; refused, the subscription made let go again, on
    // the link that asked it alone
    private async Task Granted((Task Grant, Task Subscribing) granted, (IReadOnlyList<string> Topic, int Generation) asked)
    {
        try
        {
            await granted.Grant;
        }
        catch (Exception reason) when (reason is not OutOfMemoryException)
        {
            if (asked.Generation == Volatile.Read(ref _generation))
            {
                await inner.Unsubscribe(asked.Topic);
            }

            throw;
        }

        await granted.Subscribing;
    }

    // * unread by its broker until the test settles it: made then, on the link that asked it alone,
    // or failed as it says
    private async Task Unsubscribed((Task Settle, IReadOnlyList<string> Topic) unsubscribed, int generation)
    {
        await unsubscribed.Settle;

        if (generation == Volatile.Read(ref _generation))
        {
            await inner.Unsubscribe(unsubscribed.Topic);
        }
    }

    public Task<BrokerPublished> Publish(BrokerPublication publication)
    {
        Calls.Enqueue($"publish {string.Join('/', publication.Topic)}");
        AtPublish?.Invoke();

        var read = BrokerParcels.Read(publication.Payload).Parcel;
        var kind = read?.Kind;

        if (kind == BrokerParcelKinds.Ping)
        {
            AtPing?.Invoke();
        }

        if (kind is { } refused && RefusesKinds.Contains(refused))
        {
            Refused.Enqueue(read!);

            return Task.FromException<BrokerPublished>(new IOException("a PUBACK of 0x87, Not authorized"));
        }

        if (kind is { } unheard && UnheardKinds.Contains(unheard))
        {
            return Task.FromResult(BrokerPublished.NoSubscriber);
        }

        // * a parcel of a kind it holds, its broker's word on it held until the test settles it; its
        // participant's turn on that word posted before the settle returns, so that the side's
        // scheduler idle holds it
        if (kind is { } held && HoldsKinds.Contains(held))
        {
            var holding = new TaskCompletionSource<BrokerPublished>();

            HeldKinds.Enqueue(held);
            _parcels.Enqueue(holding);

            return holding.Task;
        }

        // * a CLOSE its broker has not answered yet: held until the test settles it, its participant's
        // turn on that word posted before the settle returns, as a held parcel's is
        if (HoldsClose is { } opener && read is { Kind: BrokerParcelKinds.Close } && read.Opener == opener)
        {
            var settle = new TaskCompletionSource<BrokerPublished>();

            _closes.Enqueue(settle);

            return settle.Task;
        }

        return kind == BrokerParcelKinds.Accept && AcceptGate is { } gate
            ? PublishAfter(publication, gate)
            : inner.Publish(publication);
    }

    private async Task<BrokerPublished> PublishAfter(BrokerPublication publication, Task gate)
    {
        await gate;
        return await inner.Publish(publication);
    }

    public long MaximumPayloadBytes(IReadOnlyList<string> topic)
    {
        return Room ?? inner.MaximumPayloadBytes(topic);
    }

    public Task Stop()
    {
        Calls.Enqueue("stop");

        if (FailsAtStop is { } failure)
        {
            while (TakeName(0) is { } held)
            {
                held.Answer.TrySetException(failure);
            }
        }

        if (StopsAtOnce)
        {
            _ = inner.Stop().ContinueWith(
                (stopped) =>
                {
                    _ = stopped.Exception;
                },
                CancellationToken.None,
                TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
                TaskScheduler.Default);

            return Task.CompletedTask;
        }

        return StopFailure is { } stopFailure ? FailedStop(stopFailure) : HoldsStops ? HeldStop() : inner.Stop();
    }

    private async Task FailedStop(Exception failure)
    {
        await inner.Stop();

        throw failure;
    }

    // a subscription to a server's name it holds: the test's grant, and what its participant awaits,
    // settled in the thread that settles it
    private sealed class HeldName
    {
        public TaskCompletionSource Grant { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource Answer { get; } = new();
    }

    // * held as it is asked: it goes on once the test releases it
    private async Task HeldStop()
    {
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        _stops.Enqueue(release);
        await release.Task;
        await inner.Stop();
    }
}
