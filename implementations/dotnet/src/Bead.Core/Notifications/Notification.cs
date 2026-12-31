using System.Diagnostics;
using System.Runtime.ExceptionServices;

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

    /// <summary>Whether <paramref name="other"/> is of the same three codecs, whatever judges its request.</summary>
    public bool IsOf(NotificationCodecs<TRequest, TResponse, TNotification> other)
    {
        return PayloadCodecs.AreSame(Request, other.Request)
            && PayloadCodecs.AreSame(Result, other.Result)
            && PayloadCodecs.AreSame(Notification, other.Notification);
    }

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

/// <summary>A request that a trace tells as its caller gave it.</summary>
internal interface IGivenRequest
{
    /// <summary>What a trace tells of it.</summary>
    object? Traced { get; }
}

/// <summary>
/// A subscribing request as its registration was given it, whatever its caller does with it before its call
/// goes: the serializer of that call, which throws what its rules refused it with, or gives its bytes.
/// </summary>
/// <typeparam name="TRequest">What the subscribing request carries.</typeparam>
/// <typeparam name="TResponse">What its result carries.</typeparam>
internal sealed class WrittenRequest<TRequest, TResponse> : IRequestSerializerClient<TRequest, TResponse>, IGivenRequest
{
    private readonly IRequestSerializerClient<TRequest, TResponse> _serializer;
    // none for a serializer written by hand, which reads no request back
    private readonly IPayloadCodec<TRequest>? _codec;
    private readonly RequestJudge<TRequest>? _judge;
    private ExceptionDispatchInfo? _refused;

    private WrittenRequest(IRequestSerializerClient<TRequest, TResponse> serializer, (IPayloadCodec<TRequest>? Codec, RequestJudge<TRequest>? Judge) codecs)
    {
        _serializer = serializer;
        (_codec, _judge) = codecs;
    }

    /// <summary>The caller's own value, which it may have changed since.</summary>
    public required TRequest Given { get; init; }

    /// <summary>What it was written to; none where it did not write.</summary>
    public WrittenPayload? Written { get; private set; }

    /// <summary>Why it did not write, if it did not.</summary>
    public ExceptionDispatchInfo? Unwritten { get; private set; }

    /// <inheritdoc/>
    public object? Traced
    {
        get
        {
            // ! what goes, never what its caller has made of it since
            return Written is not { } written || IsUnchanged(written.Bytes) ? Given : ReadBack(written.Bytes);
        }
    }

    /// <summary><paramref name="payload"/> as <paramref name="serializer"/> writes it now.</summary>
    public static WrittenRequest<TRequest, TResponse> Of<TNotification>(INotificationSerializerClient<TRequest, TResponse, TNotification> serializer, TRequest payload)
    {
        var codecs = serializer as NotificationCodecs<TRequest, TResponse, TNotification>;
        var request = new WrittenRequest<TRequest, TResponse>(serializer, (codecs?.Request, codecs?.Judge)) { Given = payload };

        try
        {
            // ! a copy: a codec may give the caller's own bytes, as `raw` does, which it can write in after
            request.Written = new WrittenPayload(request.Write().ToArray(), codecs?.Request as IMessageCodec);
        }
        catch (Exception reason)
        {
            request.Unwritten = ExceptionDispatchInfo.Capture(reason);
        }

        return request;
    }

    /// <summary>Has its rules judge it now; what they refuse, its call fails with as it is made.</summary>
    public void Judge()
    {
        try
        {
            _judge?.Judge(Given);
        }
        catch (Exception reason)
        {
            _refused = ExceptionDispatchInfo.Capture(reason);
        }
    }

    /// <inheritdoc/>
    public ReadOnlyMemory<byte> Encode(TRequest request)
    {
        _refused?.Throw();
        Unwritten?.Throw();

        return Written?.Bytes ?? throw new UnreachableException("a request writes, or says why it does not");
    }

    /// <inheritdoc/>
    public TResponse Decode(ReadOnlyMemory<byte> response)
    {
        return _serializer.Decode(response);
    }

    // by its codec alone: its rules judge it once
    private ReadOnlyMemory<byte> Write()
    {
        return _codec is null ? _serializer.Encode(Given) : _codec.Encode(Given);
    }

    private bool IsUnchanged(ReadOnlyMemory<byte> bytes)
    {
        try
        {
            return Write().Span.SequenceEqual(bytes.Span);
        }
        catch (Exception)
        {
            return false;
        }
    }

    // ! a codec that does not read what it writes: a trace never fails its call
    private object? ReadBack(ReadOnlyMemory<byte> bytes)
    {
        try
        {
            return _codec is null ? bytes : _codec.Decode(bytes);
        }
        catch (Exception)
        {
            return bytes;
        }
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
    /// first registration subscribes, and those of the same request join it, whatever their other options.
    /// Two requests are the same when they are written to the same bytes, protobuf's maps in any order. One
    /// whose request differs is refused with a <see cref="DifferentRequestException"/>, unless it gives
    /// <see cref="RegistrationOptions.JoinExisting"/>: take the callbacks of the first away before you ask
    /// for something else. A connection that closes before it
    /// subscribed, or drops it meanwhile, is a <see cref="DisconnectException"/>. Once its request went,
    /// <paramref name="callback"/> can still hear what came before its registration failed, whatever the
    /// failure. The request that subscribes presents the client's default credential, unless it gives none.
    /// </summary>
    Task<INotificationRegistration> Register(TRequest payload, Func<TNotification, Task> callback, RegistrationOptions? options = null);
}

/// <summary>
/// One copy of a procedure's notification: the serializer it was first asked for with, by which it reads
/// a notification, and the handles given of it, one for each ask whose rules or <c>Unsubscribe</c>
/// differ. What is one whatever its copies is <see cref="NotificationShared"/>'s.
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

    /// <summary>
    /// Whether <paramref name="asked"/> is this copy's serializer: the same codecs where a service client
    /// asks, and the same object where an application wrote it.
    /// </summary>
    public bool IsOf(INotificationSerializerClient<TRequest, TResponse, TNotification> asked)
    {
        return ReferenceEquals(serializer, asked)
            || (serializer is NotificationCodecs<TRequest, TResponse, TNotification> known
                && asked is NotificationCodecs<TRequest, TResponse, TNotification> codecs
                && known.IsOf(codecs));
    }

    public INotificationReading Read(ReadOnlyMemory<byte> payload)
    {
        return new Reading(serializer.DecodeNotification(payload));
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
/// The handle of one ask for a notification: its subscribing request, written and judged as that ask
/// has it, and what leaves the subscription it asked for. Its copy reads the notifications.
/// </summary>
internal sealed class Notification<TRequest, TResponse, TNotification>(
    NotificationCopy<TRequest, TResponse, TNotification> copy,
    (NotificationDependencies<TRequest, TResponse, TNotification> Dependencies, Func<WrittenRequest<TRequest, TResponse>, RegistrationOptions?, Task<(uint CallId, TResponse Response)>> Subscribe) made)
    : INotification<TRequest, TNotification>, INotificationHandle
{
    private readonly NotificationShared _shared = copy.Shared;
    private readonly NotificationDependencies<TRequest, TResponse, TNotification> _dependencies = made.Dependencies;
    private readonly Func<WrittenRequest<TRequest, TResponse>, RegistrationOptions?, Task<(uint CallId, TResponse Response)>> _subscribe = made.Subscribe;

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

    public INotificationCopy Copy
    {
        get
        {
            return copy;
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

        // ! written once, as it is given, outside of the gate: its codec is the application's, and what is
        // compared is what goes, whatever its caller does with it meanwhile
        var written = WrittenRequest<TRequest, TResponse>.Of(_dependencies.Serializer, payload);

        return _shared.Register(copy.Listening(this, callback), new NotificationAsk
        {
            JoinsExisting = options?.JoinExisting == true,
            Judge = written.Judge,
            Subscribe = () =>
            {
                return Subscribing(written, options);
            },
            Unwritten = written.Unwritten,
            Written = written.Written,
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
    private async Task<Func<Task>?> Subscribing(WrittenRequest<TRequest, TResponse> request, RegistrationOptions? options)
    {
        var (callId, response) = await _subscribe(request, options);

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
