namespace Bead;

/// <summary>One copy of a notification as what it shares sees it, its types set aside.</summary>
internal interface INotificationCopy : INotificationLike
{
    /// <summary>The one its router holds for every copy: the first asked for.</summary>
    INotificationLike Held { get; }

    /// <summary>Its three payloads, by which another asked for is one of its copies or is refused.</summary>
    NotificationPayloads Payloads { get; }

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
/// What the copies of one procedure's notification share, one for each set of types it was asked for
/// with: its subscription, its callbacks in the order they registered, whichever copy reads for each,
/// and its state, each field answering one question — is the registration that subscribes in flight,
/// is its last callback leaving, what tells the other end, how many times it was dropped — guarded by
/// one lock, since callbacks register from any thread.
/// </summary>
internal sealed class NotificationShared(Procedure procedure, NotificationSharing sharing)
{
    private readonly NotificationSharing _sharing = sharing;
    private readonly Lock _gate = new();
    private readonly List<INotificationCallback> _callbacks = [];
    // the first there from its making, for its router to hold
    private volatile INotificationCopy[] _copies = [];
    private (Task Subscription, Task Registration)? _registering;
    private Task? _unregistering;
    private Func<Task>? _unsubscribe;
    // the copy whose request subscribed last
    private INotificationCopy? _subscriber;
    private int _generation;

    public Procedure Procedure { get; } = procedure;

    public int? Window
    {
        get
        {
            return _sharing.Window;
        }
    }

    // * what its router holds: the first copy, so a notification of one copy is held as it is given
    public INotificationCopy Held
    {
        get
        {
            return _copies[0];
        }
    }

    private IRouterLike Router
    {
        get
        {
            return _sharing.Router;
        }
    }

    // whether one of its copies reads and writes `payloads`
    public bool IsOf(NotificationPayloads payloads)
    {
        return Array.Exists(_copies, (copy) =>
        {
            return copy.Payloads.AreSameAs(payloads);
        });
    }

    public T? CopyOf<T>()
        where T : class, INotificationCopy
    {
        return _copies.OfType<T>().FirstOrDefault();
    }

    public T Add<T>(T copy)
        where T : class, INotificationCopy
    {
        _copies = [.. _copies, copy];

        return copy;
    }

    // `subscribe` sends the callback's own request where it is the first, and gives what unsubscribes
    public Task<INotificationRegistration> Register(INotificationCallback callback, Func<Task<Func<Task>?>> subscribe)
    {
        // ! its outcome made before it runs, the very task its caller holds: a registration waiting
        // on this one resumes once this one has settled, not as its subscription does
        var settled = new TaskCompletionSource<INotificationRegistration>(TaskCreationOptions.RunContinuationsAsynchronously);

        _ = Settle(Registering(callback, (subscribe, settled.Task)), settled);

        return settled.Task;
    }

    public async Task<IReadOnlyList<Exception>> Trigger(ReadOnlyMemory<byte> payload)
    {
        if (!Router.HasNotification(Held))
        {
            throw new InvalidOperationException($"{Procedure.ProcedureName} should not have been triggered");
        }

        var faults = new List<Exception>();

        foreach (var settling in Hear(payload))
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

    public void Drop(Failure? failure)
    {
        // the other end forgot the subscription: the callbacks hear nothing more, their
        // registrations have nothing left to take away, and the next asks anew
        lock (_gate)
        {
            _generation += 1;
            _unsubscribe = null;
            _callbacks.Clear();
        }

        _sharing.OnDropped(failure);
    }

    // a notification read once by each copy a callback listens by, then every callback called in the
    // order they registered, their tasks given back
    private List<Task> Hear(ReadOnlyMemory<byte> payload)
    {
        INotificationCopy earliest;
        // * empty for a program of one copy, and an empty array allocates nothing
        INotificationCopy[] rest = [];

        // ! as the last callback leaves, none listens and the copy that subscribed reads: another may
        // never have been listened on
        lock (_gate)
        {
            earliest = _callbacks is [var listening, ..] ? listening.Copy : _subscriber ?? Held;

            foreach (var callback in _callbacks)
            {
                if (!ReferenceEquals(callback.Copy, earliest) && !rest.Contains(callback.Copy))
                {
                    rest = [.. rest, callback.Copy];
                }
            }
        }

        var first = ReadBy(earliest, payload);
        CopyReading[] others = [];
        var read = first.Read;

        foreach (var copy in rest)
        {
            var other = ReadBy(copy, payload);

            others = [.. others, other];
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

        // ! once it is read and traced, never before: one taken away meanwhile, or dropped with its
        // connection, hears nothing more. One registered meanwhile hears it when its copy read it
        lock (_gate)
        {
            callbacks = [.. _callbacks];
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

            foreach (var other in others)
            {
                if (ReferenceEquals(other.Copy, asked))
                {
                    return other;
                }
            }

            return null;
        }

        void ReportOthers()
        {
            foreach (var other in others)
            {
                if (other.Refused is { } unread)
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

    private async Task<INotificationRegistration> Registering(INotificationCallback callback, (Func<Task<Func<Task>?>> Subscribe, Task Settled) registration)
    {
        var (subscribe, settled) = registration;
        int own;

        // listening first, so a notification the registration lets through is not lost
        lock (_gate)
        {
            own = _generation;
            _callbacks.Add(callback);
        }

        try
        {
            Task? unregistering;

            lock (_gate)
            {
                unregistering = _unregistering;
            }

            // what leaving says is the leaver's to hear: a registration only waits for it
            if (unregistering is not null)
            {
                await Quietly(unregistering);
            }

            TaskCompletionSource? subscribing = null;
            (Task Subscription, Task Registration)? registering;

            // decided and marked at once, so two registering together send one request; a
            // registration in flight, until it has settled, is waited on even when the router
            // already holds it
            lock (_gate)
            {
                if (_registering is not { Registration.IsCompleted: false } && !Router.HasNotification(Held))
                {
                    subscribing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    _registering = (subscribing.Task, settled);
                    _subscriber = callback.Copy;
                }

                registering = _registering is { Registration.IsCompleted: false } inFlight ? inFlight : null;
            }

            if (subscribing is not null)
            {
                await Settle(Subscribing(subscribe), subscribing);
            }
            else if (registering is { } first)
            {
                // the first settles before those that waited on it, whichever way it settles
                await Quietly(first.Registration);
            }

            // what the subscription said is every waiter's to hear, not what the first heard after it
            if (registering is { } subscribed)
            {
                await subscribed.Subscription;
            }

            // dropped with its connection meanwhile: nothing is left to listen to
            lock (_gate)
            {
                if (own != _generation)
                {
                    throw new DisconnectException($"{Procedure.ProcedureName} was dropped with its connection");
                }
            }
        }
        catch
        {
            lock (_gate)
            {
                _callbacks.Remove(callback);
            }

            throw;
        }

        return new Registration(this, (callback, own));
    }

    // the one request that subscribes, held by the router before it is asked for, so a notification
    // sent right behind the answer is heard. It presents no credential: its subscription is the
    // connection's, whichever registration asks it
    private async Task Subscribing(Func<Task<Func<Task>?>> subscribe)
    {
        try
        {
            await Router.RegisterNotification(Held);

            var unsubscribe = await subscribe();

            // ! none set too, over what a subscription dropped as it was answered may have left
            lock (_gate)
            {
                _unsubscribe = unsubscribe;
            }
        }
        catch
        {
            // a router may hold it when what follows fails, as a subscription can
            if (Router.HasNotification(Held))
            {
                await Quietly(Router.UnregisterNotification(Held, true));
            }

            throw;
        }
    }

    // a gate opened as its work settles, whichever way: the work's failure is the gate's
    private static async Task Settle(Task work, TaskCompletionSource gate)
    {
        try
        {
            await work;
            gate.TrySetResult();
        }
        catch (Exception reason)
        {
            gate.TrySetException(reason);
        }
    }

    // the same, the gate settling as its work did: with its result, its failure or its cancellation
    private static async Task Settle<T>(Task<T> work, TaskCompletionSource<T> gate)
    {
        await Quietly(work);
        gate.TrySetFromTask(work);
    }

    // the last callback out stops the notification: at the other end first, when it can be told, so
    // none comes for it after, then in the router
    private async Task Leave()
    {
        Func<Task>? unsubscribe;
        var isAcknowledged = false;

        lock (_gate)
        {
            unsubscribe = _unsubscribe;
            _unsubscribe = null;
        }

        try
        {
            if (unsubscribe is not null)
            {
                await unsubscribe();
                isAcknowledged = true;
            }
        }
        finally
        {
            await Quietly(Router.UnregisterNotification(Held, !isAcknowledged));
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

    // one callback registered, of one generation
    private sealed class Registration(NotificationShared notification, (INotificationCallback Callback, int Generation) own)
        : INotificationRegistration
    {
        private bool _isRegistered = true;

        public async Task Unregister()
        {
            TaskCompletionSource? leaving = null;

            lock (notification._gate)
            {
                // taken away already, or dropped with its connection
                if (!_isRegistered || own.Generation != notification._generation)
                {
                    return;
                }

                _isRegistered = false;
                notification._callbacks.Remove(own.Callback);

                // the last out of every copy marks the notification leaving, for a registration
                // meanwhile to wait on
                if (notification._callbacks.Count == 0)
                {
                    leaving = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    notification._unregistering = leaving.Task;
                }
            }

            if (leaving is not null)
            {
                await Settle(notification.Leave(), leaving);
                await leaving.Task;
            }
        }

        public async ValueTask DisposeAsync()
        {
            await Unregister();
        }
    }
}
