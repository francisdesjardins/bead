using System.Diagnostics;

namespace Bead;

/// <summary>
/// What a router keeps of a notification: which procedure it is, how to trigger it, and how to drop
/// it. A registration is one callback; a notification is one per procedure and per side; a
/// subscription is the call left open, named by its call id at both ends.
/// </summary>
public interface INotificationLike
{
    /// <summary>The procedure that notifies.</summary>
    Procedure Procedure { get; }

    /// <summary>
    /// The notifications its subscription lets come while their callbacks have not all settled:
    /// asked for, the subscription is paced. None, each comes as it is sent.
    /// </summary>
    int? Window { get; }

    /// <summary>
    /// Calls every callback with a notification, still encoded, and settles as every one did, with
    /// the faults of those that failed. One that throws before it returns is reported through the
    /// router then, and the ones after it are called. Throws for a notification that does not decode.
    /// </summary>
    Task<IReadOnlyList<Exception>> Trigger(ReadOnlyMemory<byte> payload);

    /// <summary>
    /// What the router calls once it dropped the notification: with its connection, or with the
    /// failure the other end ended it with. The callbacks hear what came before, and nothing after,
    /// and the next registration asks anew.
    /// </summary>
    void Drop(Failure? failure);
}

/// <summary>How the side that subscribes writes its request and reads its answer and its notifications.</summary>
/// <typeparam name="TRequest">What the subscribing request carries.</typeparam>
/// <typeparam name="TResponse">What its result carries.</typeparam>
/// <typeparam name="TNotification">What a notification carries.</typeparam>
public interface INotificationSerializerClient<TRequest, TResponse, TNotification> : IRequestSerializerClient<TRequest, TResponse>
{
    /// <summary>A notification's payload, decoded.</summary>
    TNotification DecodeNotification(ReadOnlyMemory<byte> notification);
}

/// <summary>
/// A notification's serializer made of the codecs of its three payloads. By it a manager knows the
/// protobuf messages they read by their full names, so two types generated from one message ask for
/// one notification. The payloads of a serializer written by hand are told by their types.
/// </summary>
/// <typeparam name="TRequest">What the subscribing request carries.</typeparam>
/// <typeparam name="TResponse">What its result carries.</typeparam>
/// <typeparam name="TNotification">What a notification carries.</typeparam>
internal sealed record NotificationCodecs<TRequest, TResponse, TNotification> : INotificationSerializerClient<TRequest, TResponse, TNotification>
{
    /// <summary>Its subscribing request's codec.</summary>
    public required IPayloadCodec<TRequest> Request { get; init; }

    /// <summary>Its result's codec.</summary>
    public required IPayloadCodec<TResponse> Result { get; init; }

    /// <summary>Its notifications' codec.</summary>
    public required IPayloadCodec<TNotification> Notification { get; init; }

    /// <summary>What judges its request before it is written, or none.</summary>
    public RequestJudge<TRequest>? Judge { get; init; }

    /// <inheritdoc/>
    public ReadOnlyMemory<byte> Encode(TRequest request)
    {
        Judge?.Judge(request);

        return Request.Encode(request);
    }

    /// <inheritdoc/>
    public TResponse Decode(ReadOnlyMemory<byte> response)
    {
        return Result.Decode(response);
    }

    /// <inheritdoc/>
    public TNotification DecodeNotification(ReadOnlyMemory<byte> notification)
    {
        return Notification.Decode(notification);
    }
}

/// <summary>What a notification needs: how its payloads are written, its window, and how it unsubscribes.</summary>
/// <typeparam name="TRequest">What the subscribing request carries.</typeparam>
/// <typeparam name="TResponse">What its result carries.</typeparam>
/// <typeparam name="TNotification">What a notification carries.</typeparam>
public sealed record NotificationDependencies<TRequest, TResponse, TNotification>
{
    /// <summary>How its payloads are written and read.</summary>
    public required INotificationSerializerClient<TRequest, TResponse, TNotification> Serializer { get; init; }

    /// <summary>
    /// Asks for the subscription paced: at most this many notifications come while their callbacks
    /// have not all settled, above 0. None, each comes as it is sent.
    /// </summary>
    public int? Window { get; init; }

    /// <summary>
    /// Tells the other end to stop notifying, given the call id of the subscription and the answer
    /// that made it. It is called where its own ask subscribed: the last callback taken away, of
    /// whichever ask, calls it. Without it, or when it fails, the router cancels the call that subscribed. A
    /// registration made meanwhile waits for it, so one it awaits itself never settles. Neither the
    /// registration's <see cref="RegistrationOptions.Timeout"/> nor its token ends that wait, nor does a
    /// new connection.
    /// </summary>
    public Func<uint, TResponse, Task>? Unsubscribe { get; init; }
}

/// <summary>One callback registered: what takes it away.</summary>
public interface INotificationRegistration : IAsyncDisposable
{
    /// <summary>
    /// Takes the callback away; the last one taken away stops the notification, at the other end
    /// first. Twice, or once the notification was dropped, it does nothing.
    /// </summary>
    Task Unregister();
}

/// <summary>
/// One procedure's notification, as a service manager makes it: callbacks register on it, one request
/// going out however many register at once.
/// </summary>
/// <typeparam name="TRequest">What the subscribing request carries.</typeparam>
/// <typeparam name="TNotification">What a notification carries.</typeparam>
public interface INotification<TRequest, TNotification> : INotificationLike
{
    /// <summary>
    /// Registers <paramref name="callback"/>, given the payload of the request that subscribes; the
    /// first registration subscribes, those meanwhile wait on it, and the payload of any but the
    /// first goes nowhere. A connection that closes before it
    /// subscribed, or drops it meanwhile, is a <see cref="DisconnectException"/>. Once its request went,
    /// <paramref name="callback"/> can still hear what came before its registration failed, whatever the
    /// failure. The request that subscribes presents no credential: its subscription is the connection's.
    /// </summary>
    Task<INotificationRegistration> Register(TRequest payload, Func<TNotification, Task> callback, RegistrationOptions? options = null);
}

/// <summary>
/// One copy of a procedure's notification, typed by the payloads it was asked for with: the serializer
/// of its first ask, by which it reads a notification and its handles write their request, and the
/// handles given of it, one for each ask whose rules or <c>Unsubscribe</c> differ. What is one whatever
/// its copies is <see cref="NotificationShared"/>'s.
/// </summary>
internal sealed class NotificationCopy<TRequest, TResponse, TNotification>(
    NotificationShared shared,
    INotificationSerializerClient<TRequest, TResponse, TNotification> serializer)
    : INotificationCopy
{
    // ! held weakly: an unsubscribe written in place is another at each ask, and handles held here
    // would grow with the asks. Read and written under the manager's lock
    private readonly List<WeakReference<Notification<TRequest, TResponse, TNotification>>> _handles = [];

    public NotificationShared Shared { get; } = shared;

    public NotificationPayloads Payloads { get; } = NotificationPayloads.Of(serializer);

    public INotificationReading Read(ReadOnlyMemory<byte> payload)
    {
        return new Reading(serializer.DecodeNotification(payload));
    }

    /// <summary>What writes a handle's request and reads its answer: this copy's serializer, judged by <paramref name="judge"/>.</summary>
    // ! one serializer for a request, its answer and the notifications: a server writes them in the form it
    // was asked in
    public INotificationSerializerClient<TRequest, TResponse, TNotification> JudgedBy(RequestJudge<TRequest>? judge)
    {
        return serializer switch
        {
            NotificationCodecs<TRequest, TResponse, TNotification> codecs => codecs with { Judge = judge },
            _ when judge is null => serializer,
            _ => new Judging(serializer, judge),
        };
    }

    /// <summary>What <paramref name="callback"/> listens by, registered on <paramref name="handle"/>: this copy, which reads for it.</summary>
    public INotificationCallback Listening(INotificationHandle handle, Func<TNotification, Task> callback)
    {
        return new Callback(this, callback) { Handle = handle };
    }

    /// <summary>The handle of <paramref name="asked"/>: the one an equal ask was given, or what <paramref name="make"/> makes.</summary>
    public Notification<TRequest, TResponse, TNotification> HandleOf(
        NotificationDependencies<TRequest, TResponse, TNotification> asked,
        Func<Notification<TRequest, TResponse, TNotification>> make)
    {
        Notification<TRequest, TResponse, TNotification>? known = null;

        _handles.RemoveAll((reference) =>
        {
            if (!reference.TryGetTarget(out var handle))
            {
                return true;
            }

            known ??= handle.IsOf(asked) ? handle : null;

            return false;
        });

        if (known is null)
        {
            known = make();
            _handles.Add(new WeakReference<Notification<TRequest, TResponse, TNotification>>(known));
        }

        return known;
    }

    // a serializer written by hand, its request judged by the rules of a side that has some
    private sealed class Judging(INotificationSerializerClient<TRequest, TResponse, TNotification> serializer, RequestJudge<TRequest> judge)
        : INotificationSerializerClient<TRequest, TResponse, TNotification>
    {
        public ReadOnlyMemory<byte> Encode(TRequest request)
        {
            judge.Judge(request);

            return serializer.Encode(request);
        }

        public TResponse Decode(ReadOnlyMemory<byte> response)
        {
            return serializer.Decode(response);
        }

        public TNotification DecodeNotification(ReadOnlyMemory<byte> notification)
        {
            return serializer.DecodeNotification(notification);
        }
    }

    private sealed class Reading(TNotification notification) : INotificationReading
    {
        public TNotification Value { get; } = notification;

        public object? Notification
        {
            get
            {
                return Value;
            }
        }
    }

    private sealed class Callback(INotificationCopy copy, Func<TNotification, Task> callback) : INotificationCallback
    {
        public INotificationCopy Copy { get; } = copy;

        public required INotificationHandle Handle { get; init; }

        public Task Call(INotificationReading read)
        {
            return read is Reading own
                ? callback(own.Value)
                : throw new UnreachableException("a callback is given what its own copy read");
        }
    }
}

/// <summary>
/// The handle of one ask for a notification: its subscribing request, judged by the rules of that ask,
/// and what leaves the subscription it asked for. Its copy writes the request, and reads its answer and
/// the notifications.
/// </summary>
internal sealed class Notification<TRequest, TResponse, TNotification>(
    NotificationCopy<TRequest, TResponse, TNotification> copy,
    (NotificationDependencies<TRequest, TResponse, TNotification> Dependencies, Func<TRequest, RegistrationOptions?, Task<(uint CallId, TResponse Response)>> Subscribe) made)
    : INotification<TRequest, TNotification>, INotificationHandle
{
    private readonly NotificationShared _shared = copy.Shared;
    private readonly NotificationDependencies<TRequest, TResponse, TNotification> _dependencies = made.Dependencies;
    private readonly Func<TRequest, RegistrationOptions?, Task<(uint CallId, TResponse Response)>> _subscribe = made.Subscribe;

    public Procedure Procedure
    {
        get
        {
            return _shared.Procedure;
        }
    }

    public int? Window
    {
        get
        {
            return _shared.Window;
        }
    }

    public INotificationLike Held
    {
        get
        {
            return _shared.Held;
        }
    }

    public Func<ReadOnlyMemory<byte>, Task<IReadOnlyList<Exception>>> Binding
    {
        get
        {
            return _shared.Binding;
        }
    }

    /// <summary>Whether <paramref name="asked"/>, of the same copy, has the rules and the <c>Unsubscribe</c> it was given for.</summary>
    public bool IsOf(NotificationDependencies<TRequest, TResponse, TNotification> asked)
    {
        return RulesOf(_dependencies) == RulesOf(asked) && _dependencies.Unsubscribe == asked.Unsubscribe;
    }

    /// <summary>What judges the request of <paramref name="asked"/>, when a side with rules asks; a serializer written by hand states none.</summary>
    public static RequestJudge<TRequest>? RulesOf(NotificationDependencies<TRequest, TResponse, TNotification> asked)
    {
        return (asked.Serializer as NotificationCodecs<TRequest, TResponse, TNotification>)?.Judge;
    }

    public Task<INotificationRegistration> Register(TRequest payload, Func<TNotification, Task> callback, RegistrationOptions? options = null)
    {
        if (options?.Credential is { Scheme: not CredentialScheme.None })
        {
            throw new ArgumentException("a registration gives no credential, or none in writing", nameof(options));
        }

        ArgumentNullException.ThrowIfNull(callback);

        return _shared.Register(copy.Listening(this, callback), () =>
        {
            return Subscribing(payload, options);
        });
    }

    public Task<IReadOnlyList<Exception>> Trigger(ReadOnlyMemory<byte> payload)
    {
        return _shared.Trigger(payload);
    }

    public void Drop(Failure? failure)
    {
        _shared.Drop(failure);
    }

    // its subscribing request, and what tells the other end it is left, if anything does
    private async Task<Func<Task>?> Subscribing(TRequest payload, RegistrationOptions? options)
    {
        var (callId, response) = await _subscribe(payload, options);

        if (_dependencies.Unsubscribe is not { } unsubscribe)
        {
            return null;
        }

        // * its answer is read by what unsubscribes it alone, this ask's, whichever leaves last
        return () =>
        {
            return unsubscribe(callId, response);
        };
    }
}
