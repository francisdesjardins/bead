using System.Diagnostics;
using System.Runtime.ExceptionServices;

namespace Bead;

/// <summary>A handle of a notification as its router sees it, its types set aside.</summary>
internal interface INotificationHandle : INotificationLike
{
    /// <summary>The one its router holds for every handle: the first given.</summary>
    INotificationLike Held { get; }

    /// <summary>The copy it is of, which reads for its callbacks.</summary>
    INotificationCopy Copy { get; }

    /// <summary>What triggers the subscription asked for now, and no other: its router binds its call to it.</summary>
    Func<ReadOnlyMemory<byte>, Task<IReadOnlyList<Exception>>> Binding { get; }
}

/// <summary>One copy of a notification as what it shares sees it, its types set aside.</summary>
internal interface INotificationCopy
{
    /// <summary>Reads a notification by its own codec, for every callback registered on it; one it does not read throws.</summary>
    INotificationReading Read(ReadOnlyMemory<byte> payload);
}

/// <summary>What a copy read of a notification: its callbacks take it typed.</summary>
internal interface INotificationReading
{
    /// <summary>The notification, as a trace holds it: a value type is boxed for it alone.</summary>
    object? Notification { get; }
}

/// <summary>A callback registered, and the copy that reads for it.</summary>
internal interface INotificationCallback
{
    /// <summary>The copy it was registered on.</summary>
    INotificationCopy Copy { get; }

    /// <summary>The handle it was registered on, held as long as it listens, so that the same ask is given it again.</summary>
    INotificationHandle Handle { get; }

    /// <summary>Calls it with what its copy read.</summary>
    Task Call(INotificationReading read);
}

/// <summary>A notification's three payloads, by which two asked for are copies of one or are two.</summary>
internal readonly record struct NotificationPayloads
{
    private PayloadIdentity Request { get; init; }

    private PayloadIdentity Result { get; init; }

    private PayloadIdentity Notification { get; init; }

    /// <summary>The payloads <paramref name="serializer"/> reads and writes: a hand-written one says no more than their types.</summary>
    public static NotificationPayloads Of<TRequest, TResponse, TNotification>(INotificationSerializerClient<TRequest, TResponse, TNotification> serializer)
    {
        var codecs = serializer as NotificationCodecs<TRequest, TResponse, TNotification>;

        return new NotificationPayloads
        {
            Request = PayloadIdentity.Of(codecs?.Request),
            Result = PayloadIdentity.Of(codecs?.Result),
            Notification = PayloadIdentity.Of(codecs?.Notification),
        };
    }

    /// <summary>Whether <paramref name="other"/> is the same three.</summary>
    public bool AreSameAs(NotificationPayloads other)
    {
        return Request.IsSameAs(other.Request) && Result.IsSameAs(other.Result) && Notification.IsSameAs(other.Notification);
    }
}

/// <summary>What one registration asks for.</summary>
internal sealed record NotificationAsk
{
    /// <summary>Whether it joins whatever subscription there is.</summary>
    public required bool JoinsExisting { get; init; }

    /// <summary>Has its rules judge its request as it was written, where it is the first.</summary>
    public required Action Judge { get; init; }

    /// <summary>Sends its own request where it is the first, and gives what unsubscribes.</summary>
    public required Func<Task<Func<Task>?>> Subscribe { get; init; }

    /// <summary>Why its request did not write, if it did not.</summary>
    public required ExceptionDispatchInfo? Unwritten { get; init; }

    /// <summary>What its request was written to; none where it did not write.</summary>
    public required WrittenPayload? Written { get; init; }

    /// <summary>Why it cannot join a subscription asked for by <paramref name="held"/>, none where that is not known; null when it can.</summary>
    public Exception? RefusalOf(WrittenPayload? held, Procedure procedure)
    {
        return JoinsExisting || IsSameAs(held) ? null : Unwritten?.SourceException ?? new DifferentRequestException(procedure);
    }

    /// <summary>Whether it asks for what <paramref name="held"/> asked for.</summary>
    public bool IsSameAs(WrittenPayload? held)
    {
        return held is { } known && Written is { } asked && known.IsSameAs(asked);
    }
}

/// <summary>What a notification is made with beside its payloads.</summary>
internal sealed record NotificationSharing
{
    /// <summary>Its manager's router.</summary>
    public required IRouterLike Router { get; init; }

    /// <summary>The window its subscription asks for, or none.</summary>
    public required int? Window { get; init; }

    /// <summary>Tells its manager it was dropped, with the failure that ended it.</summary>
    public required Action<Failure?> OnDropped { get; init; }

    /// <summary>Traces one notification heard: its failure to decode, or what it holds.</summary>
    public required Action<Exception?, INotificationReading?> Trace { get; init; }
}

/// <summary>
/// What the copies of one procedure's notification share, one for each set of codecs it was asked for
/// with: its copies, and its subscriptions, the one a callback joins and the one whose request went
/// last, guarded by one lock, since callbacks register from any thread.
/// </summary>
internal sealed class NotificationShared
{
    private readonly NotificationSharing _sharing;
    private readonly Lock _gate = new();
    // ! held weakly, by their handles, their callbacks and their subscription alone: a serializer written in
    // place is a copy at each ask. Read and written under the manager's lock, as the payloads are
    private readonly List<WeakReference<INotificationCopy>> _copies = [];
    // each set of payloads it was asked for with, kept: what is refused never waits on the collector
    private readonly List<NotificationPayloads> _payloads = [];
    private volatile INotificationHandle? _held;
    // * one that ends is replaced as it does, by one that waits for what it has under way
    private volatile Subscription _current;
    private volatile Subscription _asked;

    public NotificationShared(Procedure procedure, NotificationSharing sharing)
    {
        Procedure = procedure;
        _sharing = sharing;
        _current = _asked = new Subscription(this, Task.FromResult<Exception?>(null));
    }

    public Procedure Procedure { get; }

    public int? Window
    {
        get
        {
            return _sharing.Window;
        }
    }

    // * what its router holds: the first handle, so a notification asked for once is held as it is given
    public INotificationHandle Held
    {
        get
        {
            return _held ?? throw new UnreachableException("a notification is given its first handle as it is made");
        }

        set
        {
            _held = value;
        }
    }

    private IRouterLike Router
    {
        get
        {
            return _sharing.Router;
        }
    }

    // the one asked for now: under the gate, so one that is giving its place up is not given
    private Subscription Asked
    {
        get
        {
            lock (_gate)
            {
                return _asked;
            }
        }
    }

    // whether one of its asks was for `payloads`
    public bool IsOf(NotificationPayloads payloads)
    {
        return _payloads.Exists(payloads.AreSameAs);
    }

    // the copy `isAsked` takes, and none that nothing holds any more left in the list
    public T? CopyOf<T>(Func<T, bool> isAsked)
        where T : class, INotificationCopy
    {
        T? known = null;

        _copies.RemoveAll((reference) =>
        {
            if (!reference.TryGetTarget(out var held))
            {
                return true;
            }

            known ??= held is T copy && isAsked(copy) ? copy : null;

            return false;
        });

        return known;
    }

    public void Add(INotificationCopy copy, NotificationPayloads payloads)
    {
        _copies.Add(new WeakReference<INotificationCopy>(copy));

        if (!_payloads.Contains(payloads))
        {
            _payloads.Add(payloads);
        }
    }

    public Func<ReadOnlyMemory<byte>, Task<IReadOnlyList<Exception>>> Binding
    {
        get
        {
            return Asked.Trigger;
        }
    }

    public Task<INotificationRegistration> Register(INotificationCallback callback, NotificationAsk ask)
    {
        Subscription joined;
        Task<Exception?> underWay;
        TaskCompletionSource<Exception?>? asked = null;

        // ! decided as it is made, before any wait: the first to register asks for all, also while the
        // subscription before is being left, when the router still holds what it is about to let go of
        lock (_gate)
        {
            joined = _current;
            underWay = joined.UnderWay;

            // ! held no more, with nothing under way: its application let go of it by hand. Those registered
            // on that subscription asked for it, not for what another request asks for
            if (underWay.IsCompleted && joined.Callbacks.Count > 0 && !ask.IsSameAs(joined.Request) && !Router.HasNotification(Held))
            {
                End(joined);
                joined = _current;
            }

            if (underWay.IsCompleted ? !Router.HasNotification(Held) : joined.Copy is null)
            {
                asked = new TaskCompletionSource<Exception?>(TaskCreationOptions.RunContinuationsAsynchronously);
                joined.UnderWay = asked.Task;
                joined.Copy = callback.Copy;
                joined.Request = ask.Written;
                joined.HasAsked = false;
            }
            else if (ask.RefusalOf(joined.Request, Procedure) is { } refusal)
            {
                // ! before it listens: one refused hears nothing
                return Task.FromException<INotificationRegistration>(refusal);
            }

            // listening first, so a notification the registration lets through is not lost
            joined.Callbacks.Add(callback);
        }

        if (asked is null)
        {
            return Registering((joined, callback), underWay);
        }

        // ! its outcome made before it runs: a registration that joined it resumes once this one settled
        var settled = new TaskCompletionSource<INotificationRegistration>(TaskCreationOptions.RunContinuationsAsynchronously);

        _ = Asking();

        return settled.Task;

        async Task Asking()
        {
            // ! before any wait: its caller may change it after
            ask.Judge();
            await underWay;
            _asked = joined;

            var refused = await Subscribing(joined, ask.Subscribe);

            // ! in one hold of the gate: a caller told that it was refused can subscribe by hand at once. With
            // this one still in its place, its callback would be refused, or hear nothing and not be told
            lock (_gate)
            {
                settled.TrySetFromTask(Registering((joined, callback), Task.FromResult(refused)));
                Settle(joined, (asked, refused));
            }
        }
    }

    public Task<IReadOnlyList<Exception>> Trigger(ReadOnlyMemory<byte> payload)
    {
        return Router.HasNotification(Held)
            ? Asked.Trigger(payload)
            : throw new InvalidOperationException($"{Procedure.ProcedureName} should not have been triggered");
    }

    // the other end forgot the subscription: its registrations have nothing left to take away, and the
    // next asks anew. What its router took before is still its callbacks' to hear
    public void Drop(Failure? failure)
    {
        lock (_gate)
        {
            var ended = _current;

            End(ended);
            LetGoOf(ended);
        }

        _sharing.OnDropped(failure);
    }

    // a notification read once by each copy a callback listens by, then every callback called in the
    // order they registered, their tasks given back
    private List<Task> Hear(Subscription subscription, ReadOnlyMemory<byte> payload)
    {
        INotificationCopy earliest;
        // * none for a program of one copy, which allocates nothing. ! By key, in their order: a serializer
        // written in place is a copy for each callback, and a list searched for each grows with their square
        OrderedDictionary<INotificationCopy, CopyReading>? others = null;

        // ! as its last callback leaves, none listens and the copy that subscribed reads: another may
        // never have been listened on
        lock (_gate)
        {
            earliest = subscription.Callbacks is [var listening, ..] ? listening.Copy : subscription.Copy ?? Held.Copy;

            foreach (var callback in subscription.Callbacks)
            {
                if (!ReferenceEquals(callback.Copy, earliest))
                {
                    (others ??= []).TryAdd(callback.Copy, default);
                }
            }
        }

        var first = ReadBy(earliest, payload);
        var read = first.Read;

        for (var at = 0; at < others?.Count; at += 1)
        {
            var other = ReadBy(others.GetAt(at).Key, payload);

            others.SetAt(at, other);
            read ??= other.Read;
        }

        // a notification none reads fails here, the first's failure for the router to report
        if (read is null && first.Refused is { } refused)
        {
            ReportOthers();
            _sharing.Trace(refused, null);

            throw refused;
        }

        _sharing.Trace(null, read);

        if (first.Refused is { } reason)
        {
            Router.Report(reason, null);
        }

        ReportOthers();

        INotificationCallback[] callbacks;

        // ! once it is read and traced, never before: one taken away meanwhile hears nothing more. One
        // registered meanwhile hears it when its copy read it
        lock (_gate)
        {
            callbacks = [.. subscription.Callbacks];
        }

        var returned = new List<Task>();

        // one that throws before it returns has settled: it is reported now, and no task is kept
        foreach (var callback in callbacks)
        {
            if (ReadingOf(callback.Copy)?.Read is not { } own)
            {
                continue;
            }

            try
            {
                returned.Add(callback.Call(own));
            }
            catch (Exception thrown)
            {
                Router.Report(thrown, null);
            }
        }

        return returned;

        CopyReading? ReadingOf(INotificationCopy asked)
        {
            if (ReferenceEquals(first.Copy, asked))
            {
                return first;
            }

            return others is not null && others.TryGetValue(asked, out var other) ? other : null;
        }

        void ReportOthers()
        {
            for (var at = 0; at < others?.Count; at += 1)
            {
                if (others.GetAt(at).Value.Refused is { } unread)
                {
                    Router.Report(unread, null);
                }
            }
        }
    }

    private CopyReading ReadBy(INotificationCopy copy, ReadOnlyMemory<byte> payload)
    {
        try
        {
            return new CopyReading { Copy = copy, Read = copy.Read(payload) };
        }
        catch (Exception reason)
        {
            return new CopyReading
            {
                Copy = copy,
                Refused = new FailureException(
                    // ! a detail of the side's own words: its codec's reason, in spec 17.2's words; the
                    // rest in its inner exception
                    Failure.OfProtocol(ProtocolCode.PayloadUndecodable, reason.Message),
                    new FailureException.Raised(FailureOrigin.Local, Router.Side),
                    new FailureExceptionOptions { Cause = reason })
                {
                    ProcedureAddress = Procedure.Address,
                },
            };
        }
    }

    // a registration's outcome, once the subscription it joined is answered, or refused, and why
    private async Task<INotificationRegistration> Registering((Subscription Subscription, INotificationCallback Callback) joined, Task<Exception?> answered)
    {
        var refused = await answered;

        lock (_gate)
        {
            if (!IsOver(joined.Subscription))
            {
                return new Registration(this, joined);
            }

            // ! once its request went, what came between its answer and its end is its callbacks' to hear, though
            // their registrations fail. Before that, only what another subscription left can still come. With no
            // refusal, its own request was answered: told late, it can find `HasAsked` set back by a newer one
            if (refused is not null && !joined.Subscription.HasAsked)
            {
                joined.Subscription.Callbacks.Remove(joined.Callback);
            }
        }

        ExceptionDispatchInfo.Throw(refused ?? Dropped());

        throw refused;
    }

    // the one request that subscribes, held by the router before it is asked for, so a notification
    // sent right behind the answer is heard: why it was refused, if it was. It presents its client's
    // default credential, unless its registration gives none
    private async Task<Exception?> Subscribing(Subscription subscription, Func<Task<Func<Task>?>> subscribe)
    {
        try
        {
            await Router.RegisterNotification(Held);

            // ! a subscription made for callbacks dropped would reach none, and nothing would leave it
            ThrowIfOver(subscription);
            subscription.HasAsked = true;

            try
            {
                subscription.Unsubscribe = await subscribe();
            }
            catch (InvalidOperationException) when (!Router.HasNotification(Held))
            {
                // ! a router refuses as a programmer's error the call for a notification it holds no more:
                // one let go of as it was about to ask went with its connection
                throw Dropped();
            }

            ThrowIfOver(subscription);

            return null;
        }
        catch (Exception reason)
        {
            // ! a router may hold it when what follows fails, as a subscription can, or tell it dropped
            // once it was registered again: let go before this settles, for the next to register it
            if (Router.HasNotification(Held))
            {
                await Quietly(Router.UnregisterNotification(Held, true));
            }

            lock (_gate)
            {
                End(subscription);
            }

            return reason;
        }
    }

    private void ThrowIfOver(Subscription subscription)
    {
        if (IsOver(subscription))
        {
            throw Dropped();
        }
    }

    private DisconnectException Dropped()
    {
        return new DisconnectException($"{Procedure.ProcedureName} was dropped with its connection");
    }

    // whether it was left, dropped or refused
    private bool IsOver(Subscription subscription)
    {
        return !ReferenceEquals(_current, subscription);
    }

    // ! under the gate: none joins it from now on, and the next waits for what it has under way
    private void End(Subscription subscription)
    {
        if (!IsOver(subscription))
        {
            _current = new Subscription(this, subscription.UnderWay);
        }
    }

    // ! under the gate: one that is over keeps its place while it has something under way, a request that its
    // router may still bind or a leave. Then what is bound next, whoever asks for it, is for the one that
    // callbacks join, and nothing holds what the application gave this one
    private void LetGoOf(Subscription subscription)
    {
        if (subscription.UnderWay.IsCompleted)
        {
            _asked = _current;
        }
    }

    // what a subscription had under way is done, which the next one waits for
    private void Settle(Subscription subscription, (TaskCompletionSource<Exception?> UnderWay, Exception? Refused) done)
    {
        // ! in one hold of the gate: a drop between the two would leave this one its place
        lock (_gate)
        {
            done.UnderWay.SetResult(done.Refused);
            LetGoOf(subscription);
        }
    }

    // the last callback out stops the notification: at the other end first, when it can be told, so
    // none comes for it after, then in the router
    private async Task Leave((Subscription Subscription, INotificationCallback Callback) joined)
    {
        var (subscription, callback) = joined;
        var left = new TaskCompletionSource<Exception?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var isAcknowledged = false;

        lock (_gate)
        {
            // taken away already, dropped with its connection, or not the last
            if (!subscription.Callbacks.Remove(callback) || IsOver(subscription) || subscription.Callbacks.Count > 0)
            {
                return;
            }

            subscription.UnderWay = left.Task;
            End(subscription);
        }

        try
        {
            if (subscription.Unsubscribe is { } unsubscribe)
            {
                await unsubscribe();
                isAcknowledged = true;
            }
        }
        finally
        {
            await Quietly(Router.UnregisterNotification(Held, !isAcknowledged));
            Settle(subscription, (left, null));
        }
    }

    private static async Task Quietly(Task task)
    {
        try
        {
            await task;
        }
        catch (Exception)
        {
            // what it says is the caller's to hear by another way
        }
    }

    // what a copy read of a notification, or why it did not
    private readonly record struct CopyReading
    {
        public required INotificationCopy Copy { get; init; }

        public INotificationReading? Read { get; init; }

        public FailureException? Refused { get; init; }
    }

    // * one subscription, from the first registration that asks for it to its end: what comes for it, ends
    // it or leaves it is this one's, and no other's
    private sealed class Subscription(NotificationShared notification, Task<Exception?> underWay)
    {
        // in the order they registered, whichever copy reads for each
        public List<INotificationCallback> Callbacks { get; } = [];

        // the copy whose request subscribes; none until a callback asks
        public INotificationCopy? Copy { get; set; }

        // what the request that subscribes was written to; none where it is not known, as for one the
        // application had the router hold by hand
        public WrittenPayload? Request { get; set; }

        // what the next one waits for, and why it was refused if it was: its request, then its leave. It
        // never fails
        public Task<Exception?> UnderWay { get; set; } = underWay;

        // whether the request asked for last went
        public bool HasAsked { get; set; }

        public Func<Task>? Unsubscribe { get; set; }

        public async Task<IReadOnlyList<Exception>> Trigger(ReadOnlyMemory<byte> payload)
        {
            var faults = new List<Exception>();

            foreach (var settling in notification.Hear(this, payload))
            {
                try
                {
                    await settling;
                }
                catch (Exception reason)
                {
                    faults.Add(reason);
                }
            }

            return faults;
        }
    }

    private sealed class Registration(NotificationShared notification, (Subscription Subscription, INotificationCallback Callback) joined)
        : INotificationRegistration
    {
        public Task Unregister()
        {
            return notification.Leave(joined);
        }

        public async ValueTask DisposeAsync()
        {
            await Unregister();
        }
    }
}
