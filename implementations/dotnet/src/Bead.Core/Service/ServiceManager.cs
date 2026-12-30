using System.Diagnostics.CodeAnalysis;
using System.Globalization;

namespace Bead;

/// <summary>
/// The part of a router a service manager calls: it registers the resolvers, answers through the
/// router, and names the side whose failures it raises and the clock the manager runs on.
/// </summary>
public interface IRouterLike
{
    /// <summary>Which side the router is.</summary>
    RouterSide Side { get; }

    /// <summary>What the router's timers run on: its transport's clock.</summary>
    TimeProvider Clock { get; }

    /// <summary>
    /// The bound of a failure's detail the router writes, in bytes: its limits' detail, within what
    /// one envelope of its limits holds (spec 7.4). A <see cref="ProtocolCode.PayloadInvalid"/>'s
    /// detail is written under it, so that it goes whole (18.6).
    /// </summary>
    int DetailBytes { get; }

    /// <summary>
    /// Registers a resolver; one out of its range, off its form or against its kind (spec 16.10), or a
    /// second one for its procedure, is an <see cref="ArgumentException"/>. Another thread may call
    /// the resolver before this returns, and what that call notifies to its subscribers is sent.
    /// </summary>
    void RegisterResolver(IRequestResolver resolver);

    /// <summary>
    /// Answers a request, while its call is open, by the very header its resolver was handed: an
    /// answer, whole or a transfer, to a request this side never dispatched, is an
    /// <see cref="ArgumentException"/>, and nothing goes out.
    /// </summary>
    Task Respond(RouterAnswer response, AnswerTarget target);

    /// <summary>
    /// The failure the router answered a request with in its resolver's place — a refusal of its own,
    /// or a server's as the subscription the request opens queued past its bounds (spec 11.10) — read
    /// once its resolver's answer settled, which then went nowhere; never a failure its resolver
    /// answered, and none while the request is its resolver's to answer.
    /// </summary>
    Failure? AnsweredOf(AnswerTarget target);

    /// <summary>
    /// Sends a request, and settles with its result. <see cref="RouterRequest.OnCallId"/> hears the
    /// call's id once the router drew it, before the request goes; a call refused before it draws
    /// one is never heard, and a router that never calls it leaves every step of its calls unnamed.
    /// It fails by the task it gives, never by a throw: the manager tells the call's tx step only
    /// once it returned, so a router that throws loses that step.
    /// </summary>
    Task<RouterResult> Request(ReadOnlyMemory<byte> payload, RouterRequest request);

    /// <summary>
    /// Declares a requester of <paramref name="procedure"/> to the router's registry, as the
    /// requester is made (spec/debugging.md 7.2), and gives the series each of its calls carries as
    /// <see cref="RouterRequest.Series"/>; one out of its range, off its form or against its kind
    /// (spec 16.10), first, or one the registry refuses, is an <see cref="ArgumentException"/>. A
    /// router given no registry gives none.
    /// </summary>
    ProcedureSeries? DeclareRequester(Procedure procedure);

    /// <summary>
    /// What went wrong around the router that no call waits on — a debug listener's error among it —
    /// told through its error event, in its turn, with <paramref name="connectionHandle"/> on a
    /// server's: none for what belongs to no connection's step, a notification sent or heard.
    /// </summary>
    void Report(Exception reason, string? connectionHandle);

    /// <summary>
    /// Notifies the connections subscribed to a procedure: a server's router does. A client's, which
    /// notifies nobody, throws an <see cref="InvalidOperationException"/>.
    /// </summary>
    Task Notify(ReadOnlyMemory<byte> payload, NotifyRequest request);

    /// <summary>
    /// A notification whose value did not write, given why in its payload's place: a server's router
    /// sends it to none of the subscriptions it was for, counts it failed for each, and reports why
    /// once (spec 17.2, item 6; spec/debugging.md 10.1). A client's, which notifies nobody, throws an
    /// <see cref="InvalidOperationException"/>.
    /// </summary>
    Task Notify(Exception unwritten, NotifyRequest request);

    /// <summary>
    /// Subscribes the connection a request came from to that request's procedure, and gives the call
    /// id of the subscription: a server's router does; a client's cannot.
    /// </summary>
    Task<uint> Subscribe(AnswerTarget target);

    /// <summary>Whether the router holds this notification — this one, not another of its procedure.</summary>
    bool HasNotification(INotificationLike notification);

    /// <summary>
    /// Holds a notification for its procedure: a client's router does, one out of its range or off
    /// its form (spec 16.10), first, an <see cref="ArgumentException"/>, and a second for the same
    /// procedure an <see cref="InvalidOperationException"/>; a server's, which subscribes nobody,
    /// cannot.
    /// </summary>
    Task RegisterNotification(INotificationLike notification);

    /// <summary>
    /// Holds a notification no more, and unbinds the call it is bound to: unless
    /// <paramref name="cancel"/> is false — its subscription taken away already, acknowledged — the
    /// peer is sent a cancel. The call id is reserved either way.
    /// </summary>
    Task UnregisterNotification(INotificationLike notification, bool cancel = true);
}

/// <summary>
/// How the side that asks writes a request and reads its answer. What does not decode throws, and
/// its call fails with <see cref="ProtocolCode.PayloadUndecodable"/>.
/// </summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResponse">What a result carries.</typeparam>
public interface IRequestSerializerClient<TRequest, TResponse>
{
    /// <summary>A request's payload, encoded.</summary>
    ReadOnlyMemory<byte> Encode(TRequest request);

    /// <summary>A result's payload, decoded.</summary>
    TResponse Decode(ReadOnlyMemory<byte> response);
}

/// <summary>What a requester of a procedure needs: how its payloads are written.</summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResponse">What a result carries.</typeparam>
public sealed record RequestDependencies<TRequest, TResponse>
{
    /// <summary>How its payloads are written and read.</summary>
    public required IRequestSerializerClient<TRequest, TResponse> Serializer { get; init; }
}

/// <summary>A request a client makes: given its payload, then its options, when any, it goes, and gives its result.</summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResponse">What a result carries.</typeparam>
public delegate Task<TResponse> Request<in TRequest, TResponse>(TRequest payload, RequestOptions? options = null);

/// <summary>
/// A command to one connection: given its payload, then its options, when any, it goes, and gives
/// its result.
/// </summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResponse">What a result carries.</typeparam>
public delegate Task<TResponse> Command<in TRequest, TResponse>(TRequest payload, CommandOptions? options = null);

/// <summary>
/// A command as a server's manager makes it. It is called by <see cref="To"/> alone, since it waits
/// for one connection's answer.
/// </summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResponse">What a result carries.</typeparam>
public sealed class CommandRequester<TRequest, TResponse>
{
    private readonly Func<string, Command<TRequest, TResponse>> _to;

    internal CommandRequester(Func<string, Command<TRequest, TResponse>> to)
    {
        _to = to;
    }

    /// <summary>
    /// The command to the connection <paramref name="connectionHandle"/> names. A call to one that is
    /// not open is a <see cref="DisconnectException"/>.
    /// </summary>
    public Command<TRequest, TResponse> To(string connectionHandle)
    {
        ArgumentNullException.ThrowIfNull(connectionHandle);

        return _to(connectionHandle);
    }
}

/// <summary>
/// Which connections a notification goes to: every one, or those named by their handles. A handle no
/// connection has names nobody.
/// </summary>
public sealed class Recipients
{
    private Recipients(IReadOnlyList<string>? only, string? except)
    {
        Only = only;
        Except = except;
    }

    /// <summary>Every connection.</summary>
    public static Recipients Every { get; } = new(null, null);

    /// <summary>The connections named, each once, in the order they were given; none for every one but <see cref="Except"/>.</summary>
    internal IReadOnlyList<string>? Only { get; }

    /// <summary>The connection left out, if any.</summary>
    internal string? Except { get; }

    /// <summary>The connection <paramref name="connectionHandle"/> names.</summary>
    public static Recipients To(string connectionHandle)
    {
        ArgumentNullException.ThrowIfNull(connectionHandle);

        return new([connectionHandle], null);
    }

    /// <summary>
    /// The connections of a list, once each. The list is read here: what it gains after is not
    /// notified. An empty one names nobody, and one that holds a null is an
    /// <see cref="ArgumentException"/>.
    /// </summary>
    public static Recipients ToEach(IEnumerable<string> connectionHandles)
    {
        ArgumentNullException.ThrowIfNull(connectionHandles);

        string[] only = [.. connectionHandles.Distinct(StringComparer.Ordinal)];

        // ! a caller whose nullable context is off can give a null in the list
        if (only.Contains(null))
        {
            throw new ArgumentException("a list of connections' handles holds a null", nameof(connectionHandles));
        }

        return new(only, null);
    }

    /// <summary>Every connection but the one <paramref name="connectionHandle"/> names.</summary>
    public static Recipients ToOthers(string connectionHandle)
    {
        ArgumentNullException.ThrowIfNull(connectionHandle);

        return new(null, connectionHandle);
    }
}

/// <summary>
/// How the side that answers a request reads it and writes the answer. A failure is the router's to
/// write. What does not decode throws a <see cref="FormatException"/>, its refusal, and its request
/// is answered with <see cref="ProtocolCode.PayloadUndecodable"/>; anything else its reader throws
/// is the side's own error: the request is answered with <see cref="ProtocolCode.ProcedureFailed"/>
/// and the error reported (spec 9.0, 17.2).
/// </summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResponse">What a result carries.</typeparam>
public interface IRequestSerializerServer<TRequest, TResponse>
{
    /// <summary>A request's payload, decoded.</summary>
    TRequest Decode(ReadOnlyMemory<byte> request);

    /// <summary>A result's payload, encoded.</summary>
    ReadOnlyMemory<byte> Encode(TResponse response);
}

/// <summary>
/// Whether a request may reach a resolver, on its header alone: only <c>true</c> admits it;
/// anything else refuses it, with <see cref="Refusal"/>, or with
/// <see cref="ProtocolCode.AccessDenied"/>. The router answers a refusal SESSION_REQUIRED of a
/// call that presented a credential ACCESS_DENIED, its detail kept: the credential may hold, and
/// its requester would withdraw it (spec 9.2, step 6). It is handed the request's connection, its
/// client's address, its header and its call's session alone, never a bearer credential its call
/// came with: what its transport carried stays with the side, and a
/// <see cref="CredentialScheme.Jwt"/> says its scheme alone (spec 13.1).
/// </summary>
public sealed class BeforeRequest
{
    private readonly Func<AdmissionRequest, bool> _admits;

    // the admissions one of several asks, in their order; none for one alone
    private readonly IReadOnlyList<BeforeRequest>? _rules;

    /// <summary>
    /// An admission; its refusal, when given, is <see cref="ProtocolCode.SessionRequired"/> or
    /// <see cref="ProtocolCode.AccessDenied"/>, or it is an <see cref="ArgumentException"/>.
    /// </summary>
    public BeforeRequest(Func<AdmissionRequest, bool> admits, Failure? refusal = null)
    {
        ArgumentNullException.ThrowIfNull(admits);

        if (refusal is not null && !IsAdmissionFailure(refusal))
        {
            throw new ArgumentException("an admission refuses with SESSION_REQUIRED or ACCESS_DENIED", nameof(refusal));
        }

        _admits = admits;
        Refusal = refusal;
    }

    private BeforeRequest(IReadOnlyList<BeforeRequest> rules)
    {
        _rules = rules;
        _admits = (request) =>
        {
            return rules.All((rule) =>
            {
                return rule.Admits(request);
            });
        };
    }

    /// <summary>What a refused request is answered with; ACCESS_DENIED when none.</summary>
    public Failure? Refusal { get; }

    /// <summary>The name of Bead's own admission it is, which its refusals are told by (spec 13.12); none for the application's.</summary>
    internal string? Name { get; init; }

    /// <summary>The name its procedure's contract gives the hook it is made of, which its refusals are told by; none for any other.</summary>
    internal string? Hook { get; init; }

    /// <summary>Whether <paramref name="failure"/> refuses admission: one of the two protocol failures that do.</summary>
    public static bool IsAdmissionFailure(Failure failure)
    {
        ArgumentNullException.ThrowIfNull(failure);

        return failure.Scope == FailureScope.Protocol
            && failure.Code is (ushort)ProtocolCode.SessionRequired or (ushort)ProtocolCode.AccessDenied;
    }

    /// <summary>Whether the request is admitted.</summary>
    public bool Admits(AdmissionRequest request)
    {
        return _admits(request);
    }

    /// <summary>
    /// One admission of <paramref name="rules"/>, asked in their order: the first that refuses
    /// answers, with its own failure and its own detail, the first that throws throws, and none after
    /// it is asked (spec 9.2, step 6). No rule at all is an <see cref="ArgumentException"/>: it would
    /// admit every call.
    /// </summary>
    internal static BeforeRequest InOrder(IReadOnlyList<BeforeRequest> rules)
    {
        if (rules.Count == 0)
        {
            throw new ArgumentException("an admission of several rules asks one at least", nameof(rules));
        }

        return new BeforeRequest(rules);
    }

    /// <summary>
    /// What the admission makes of a request: none admits it; any other its refusal, or
    /// ACCESS_DENIED. The router answers a refusal SESSION_REQUIRED of a call whose header presents
    /// a credential ACCESS_DENIED, whatever the admission (spec 9.2, step 6). An admission that
    /// throws throws. One of <see cref="InOrder"/>'s gives the first refusal of its rules.
    /// </summary>
    internal Failure? RefusalOf(AdmissionRequest request)
    {
        if (_rules is not null)
        {
            foreach (var rule in _rules)
            {
                if (rule.RefusalOf(request) is { } refusal)
                {
                    return refusal;
                }
            }

            return null;
        }

        // ! the connection, the client's address, the header and the call's session alone, never a
        // bearer credential its call came with (spec 13.1): what its transport carried stays here,
        // and a JWT says its scheme alone. A procedure's header is made so at its reception already;
        // a relay's beforeRoute is handed the request its handler keeps whole, for leg B
        var handed = request with { Header = CallSession.HandedHeaderOf(request.Header), TransportCredential = null };

        if (Admits(handed))
        {
            return null;
        }

        // * marked as an admission's, which its router tells, by its name when it is Bead's own, or by
        // its hook's
        return AdmissionRefusals.Marked(
            Refusal ?? Failure.OfProtocol(ProtocolCode.AccessDenied),
            new AdmissionRefusals.Mark { Name = Name, Hook = Hook });
    }
}

/// <summary>
/// What a resolver of a procedure needs: how its payloads are written, who it admits, and the rules
/// a request is judged by.
/// </summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResponse">What a result carries.</typeparam>
public sealed record RequestResolverDependencies<TRequest, TResponse>
{
    /// <summary>How its payloads are read and written.</summary>
    public required IRequestSerializerServer<TRequest, TResponse> Serializer { get; init; }

    /// <summary>Who it admits, on a request's header; everyone when none.</summary>
    public BeforeRequest? BeforeRequest { get; init; }

    /// <summary>
    /// What judges a request once it decoded, before its callback (spec 18.2): one it refuses is
    /// answered <see cref="ProtocolCode.PayloadInvalid"/>, its violations in its detail, and its
    /// callback never sees it; one that throws, <see cref="ProtocolCode.ProcedureFailed"/>, and
    /// reported. None judges nothing.
    /// </summary>
    public RequestValidator<TRequest>? Validate { get; init; }

    /// <summary>Whether <see cref="Validate"/> stops at its first violation (18.5); it judges every rule when false.</summary>
    public bool FailFast { get; init; }
}

/// <summary>A request as a resolver's callback receives it: decoded.</summary>
/// <typeparam name="TPayload">What it carries.</typeparam>
public sealed record RequestProps<TPayload>
{
    /// <summary>The client's address of the request, as its admission read it; none, nothing is known of it.</summary>
    public ClientAddress? ClientAddress { get; init; }

    /// <summary>The connection it came from.</summary>
    public required string ConnectionHandle { get; init; }

    /// <summary>Its header.</summary>
    public required RequestHeader Header { get; init; }

    /// <summary>Its payload, decoded.</summary>
    public required TPayload Payload { get; init; }

    /// <summary>The call's session, as its credential resolved it; none when the call runs in none.</summary>
    public CallSession? Session { get; init; }

    /// <summary>
    /// Cancelled when the call ends before its answer — its requester cancelled it, its connection
    /// closed — so the callback may stop: its answer would go nowhere.
    /// </summary>
    public required CancellationToken Signal { get; init; }
}

/// <summary>How a callback answers its request, once: with a payload, or with a failure.</summary>
/// <typeparam name="TPayload">What a result carries.</typeparam>
public interface IResponse<TPayload>
{
    /// <summary>Answers with <paramref name="payload"/>.</summary>
    Task Answer(TPayload payload);

    /// <summary>
    /// Answers with a failure: the procedure's own, of the application, or a refusal of admission.
    /// Any other is an <see cref="ArgumentException"/>, and the request is answered as failed.
    /// </summary>
    Task Fail(Failure failure);
}

/// <summary>What answers the requests of one procedure, decoded.</summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResponse">What a result carries.</typeparam>
public delegate Task RequestResolverCallback<TRequest, TResponse>(RequestProps<TRequest> request, IResponse<TResponse> response);

/// <summary>Who holds a subscription: a connection, and the session its subscription is in (spec 11.3).</summary>
public readonly record struct Subscriber
{
    /// <summary>Its connection.</summary>
    public required string ConnectionHandle { get; init; }

    /// <summary>
    /// The session its subscription is in as the notification goes, a credential's or its
    /// connection's; none when it is in none. Its data is the session's (spec 13.10), which may differ
    /// from what the call that subscribed ran with, and none once the credential it came with ended.
    /// </summary>
    public CallSession? Session { get; init; }
}

/// <summary>What a notification goes to: its procedure, which connections and subscriptions, and its key.</summary>
public sealed record NotifyRequest
{
    /// <summary>The procedure that notifies.</summary>
    public required ProcedureAddress Procedure { get; init; }

    /// <summary>Which connections it goes to: every one by default.</summary>
    public Recipients Recipients { get; init; } = Recipients.Every;

    /// <summary>Whether a subscriber on those connections gets it; each does when none.</summary>
    public Func<Subscriber, bool>? Filter { get; init; }

    /// <summary>What it replaces, queued for a paced subscription: the one of the same key.</summary>
    public object? Key { get; init; }
}

/// <summary>What a notification takes: which subscribers it goes to, among the connections it is for, and what it is about.</summary>
public sealed record NotifyOptions
{
    /// <summary>
    /// Whether a subscriber gets it, by its connection and the session its subscription is in: those of
    /// one user, or of one role, say.
    /// </summary>
    public Func<Subscriber, bool>? Filter { get; init; }

    /// <summary>
    /// What it is about — the entity whose state it carries — for a paced subscription: queued past
    /// its credit, it replaces the one queued under the same key, in its place. The server's own: it
    /// never travels.
    /// </summary>
    public object? Key { get; init; }
}

/// <summary>A procedure's resolver that notifies its subscribers.</summary>
public interface INotificationResolver : IRequestResolver
{
}

/// <summary>A procedure's resolver that notifies its subscribers what it notifies.</summary>
/// <typeparam name="TNotification">What a notification carries.</typeparam>
public interface INotificationResolver<TNotification> : INotificationResolver
{
    /// <summary>
    /// Notifies each connection subscribed, as <paramref name="options"/> filter them; settles once
    /// each was sent or queued. What keeps one from going out is the router's to report.
    /// </summary>
    Task Notify(TNotification notification, NotifyOptions? options = null);

    /// <summary>What notifies the subscriptions of the connection <paramref name="connectionHandle"/> names, in every session it holds.</summary>
    [SuppressMessage(
        "Naming",
        "CA1716:Identifiers should not match keywords",
        Justification = "To is the helper that names a connection on every side, to in TypeScript and in Rust: one word, one meaning (0003)")]
    Notifier<TNotification> To(string connectionHandle);

    /// <summary>What notifies those of each connection of a list, as <see cref="Recipients.ToEach"/> reads it.</summary>
    Notifier<TNotification> ToEach(IEnumerable<string> connectionHandles);

    /// <summary>What notifies those of every connection but the one <paramref name="connectionHandle"/> names.</summary>
    Notifier<TNotification> ToOthers(string connectionHandle);
}

/// <summary>What a service's server reads of a manager's resolver that notifies: its notifier, by whom it goes to.</summary>
/// <typeparam name="TNotification">What a notification carries.</typeparam>
internal interface IRecipientsNotifier<TNotification>
{
    /// <summary>What notifies the subscriptions of <paramref name="recipients"/>.</summary>
    Notifier<TNotification> NotifierTo(Recipients recipients);
}

/// <summary>How the side that answers a notification's requests writes its notifications too.</summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResponse">What a result carries.</typeparam>
/// <typeparam name="TNotification">What a notification carries.</typeparam>
public interface INotificationSerializerServer<TRequest, TResponse, TNotification> : IRequestSerializerServer<TRequest, TResponse>
{
    /// <summary>A notification's payload, encoded.</summary>
    ReadOnlyMemory<byte> EncodeNotification(TNotification notification);
}

/// <summary>
/// What a resolver of a notification needs: how its payloads are written, who it admits, and the
/// rules a request is judged by.
/// </summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResponse">What a result carries.</typeparam>
/// <typeparam name="TNotification">What a notification carries.</typeparam>
public sealed record NotificationResolverDependencies<TRequest, TResponse, TNotification>
{
    /// <summary>How its payloads are read and written.</summary>
    public required INotificationSerializerServer<TRequest, TResponse, TNotification> Serializer { get; init; }

    /// <summary>Who it admits, on a request's header; everyone when none.</summary>
    public BeforeRequest? BeforeRequest { get; init; }

    /// <summary>As <see cref="RequestResolverDependencies{TRequest, TResponse}.Validate"/> says.</summary>
    public RequestValidator<TRequest>? Validate { get; init; }

    /// <summary>As <see cref="RequestResolverDependencies{TRequest, TResponse}.FailFast"/> says.</summary>
    public bool FailFast { get; init; }
}

/// <summary>How a notification's callback answers: as any callback does, and it may subscribe first.</summary>
/// <typeparam name="TPayload">What a result carries.</typeparam>
public interface INotificationResponse<TPayload> : IResponse<TPayload>
{
    /// <summary>
    /// Subscribes the requester to the procedure now, and gives the call id of the subscription: the
    /// request's own when it is the connection's first subscription to the procedure, and otherwise
    /// the one it holds already. A failure answer undoes it. After the answer, or for a request that
    /// opens no subscription, it is an <see cref="InvalidOperationException"/>; a connection closed,
    /// a <see cref="DisconnectException"/>; a call cancelled or answered, an
    /// <see cref="OperationCanceledException"/>. A Task, since it asks the router, on its scheduler.
    /// </summary>
    Task<uint> RegisterNotification();
}

/// <summary>What answers the requests of a notification's procedure, decoded; it may subscribe first.</summary>
/// <typeparam name="TRequest">What a request carries.</typeparam>
/// <typeparam name="TResponse">What a result carries.</typeparam>
public delegate Task NotificationResolverCallback<TRequest, TResponse>(RequestProps<TRequest> request, INotificationResponse<TResponse> response);

/// <summary>What a call is: a request, a notification, or a command — a request the server makes of a client.</summary>
public enum DebugType
{
    /// <summary>A request the server makes of a client.</summary>
    Command,

    /// <summary>A notification, sent or heard.</summary>
    Notification,

    /// <summary>A request, made or answered.</summary>
    Request,
}

/// <summary>What one step of a call tells whoever hears a manager's <c>Debug</c>.</summary>
public sealed record DebugEvent
{
    /// <summary>
    /// The call id its call's envelopes carry: a call made's, once its router drew it; a request
    /// received's, its header's. None for a call refused before its id was drawn, and none for a
    /// notification, sent or heard. A request's id on its span, as OpenTelemetry's
    /// <c>jsonrpc.request.id</c> carries it; it names its call on its connection while the call is
    /// open, and its router may draw it again once the call ended.
    /// </summary>
    public uint? CallId { get; init; }

    /// <summary>
    /// The connection its call is on, as its envelopes name it:
    /// <see cref="RouterClient.ServerConnectionHandle"/> on a client. None where
    /// <see cref="CallId"/> is none.
    /// </summary>
    public string? ConnectionHandle { get; init; }

    /// <summary>Whether it went out or came in.</summary>
    public required DebugDirection Direction { get; init; }

    /// <summary>
    /// How long the call took once it answered, in whole milliseconds of its router clock's
    /// monotonic reading, a fraction dropped; none before, and for a notification. A span's duration,
    /// as <see cref="System.Diagnostics.Activity.Duration"/> and an OpenTelemetry span carry it.
    /// </summary>
    public TimeSpan? Duration { get; init; }

    /// <summary>
    /// The call's options, its defaults applied, its credential left out; none for a step that has
    /// none.
    /// </summary>
    public ResolvedRequestOptions? Options { get; init; }

    /// <summary>The procedure's number in its service.</summary>
    public required ushort ProcedureId { get; init; }

    /// <summary>The procedure's name.</summary>
    public required string ProcedureName { get; init; }

    /// <summary>What came in, decoded; a failure, for a call that failed.</summary>
    public object? Rx { get; init; }

    /// <summary>The procedure's service.</summary>
    public required ushort ServiceId { get; init; }

    /// <summary>The revision of the procedure's service.</summary>
    public required int ServiceRevision { get; init; }

    /// <summary>
    /// When the call started, on its router clock's wall reading; a notification, one step, starts
    /// as it is sent or heard. A span's start, as <see cref="System.Diagnostics.Activity.StartTimeUtc"/>
    /// and an OpenTelemetry span's start time carry it.
    /// </summary>
    public required DateTimeOffset StartedAt { get; init; }

    /// <summary>What went out, decoded.</summary>
    public object? Tx { get; init; }

    /// <summary>What the call is.</summary>
    public required DebugType Type { get; init; }
}

/// <summary>What a call's options leave out, for a manager to fill.</summary>
public sealed record RequestDefaults
{
    /// <summary>
    /// How long a call waits for its answer; 5 s when none. Held as a call's, as the manager is
    /// built: rounded to the nearest whole millisecond, infinite to wait on, and an
    /// <see cref="ArgumentOutOfRangeException"/> for any other not from 1 to
    /// <see cref="Clocks.LongestTimer"/>, zero among them.
    /// </summary>
    public TimeSpan? Timeout { get; init; }

    /// <summary>Whether a command unanswered in time closes the connection it went to; none closes nothing.</summary>
    public bool? CloseOnTimeout { get; init; }
}

/// <summary>How a service manager is built.</summary>
public sealed record ServiceManagerOptions
{
    /// <summary>
    /// Closes a connection that let a command go unanswered, when the command's
    /// <see cref="CommandOptions.CloseOnTimeout"/>, or the manager's default, says so. A server gives
    /// it; a client has no connection to name.
    /// </summary>
    public Action<string>? CloseConnection { get; init; }

    /// <summary>What a call's options leave out.</summary>
    public RequestDefaults? Defaults { get; init; }

    /// <summary>
    /// What a trace's instants are read from: its router's clock when none; another is an
    /// <see cref="ArgumentException"/>.
    /// </summary>
    public TimeProvider? Clock { get; init; }
}

/// <summary>
/// The requesters and resolvers of the services on one router: what a requester calls, and what
/// answers it on the other side. The untyped manager serves either side's router: a request or a
/// notification made on a client's router, a command on a server's; a command answered on a
/// client's, a request or a notification on a server's; each refused on the other's as it is made,
/// its side first, then spec 16.10's reasons. A client and a server give it by the interface of
/// their side, <see cref="IServiceManagerClient"/> and <see cref="IServiceManagerServer"/>, without
/// the other side's makers.
/// </summary>
public sealed partial class ServiceManager : IServiceManagerClient, IServiceManagerServer
{
    // how long a request waits for its answer when its options and the manager's say nothing
    private static readonly TimeSpan TimeoutDefault = TimeSpan.FromSeconds(5);

    private readonly IRouterLike _router;
    private readonly ListenerGuard _listeners;
    private readonly ServiceRequester _requester;
    private readonly ServiceTrace _trace;
    private readonly ServiceResolver _resolver;

    // the notifications this manager made, one per procedure, kept for its life: asked for again,
    // the same one is given, or its copy of the codecs asked for
    private readonly Dictionary<ProcedureAddress, NotificationShared> _notifications = [];

    /// <summary>
    /// A manager of the services on <paramref name="router"/>, with its options, on its router's
    /// clock: one given that differs is an <see cref="ArgumentException"/>, and a default timeout
    /// not held an <see cref="ArgumentOutOfRangeException"/>.
    /// </summary>
    public ServiceManager(IRouterLike router, ServiceManagerOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(router);

        _router = router;
        _listeners = new ListenerGuard(router.Report);

        // held as the manager is built, rather than refused at each call it would time
        var defaults = options?.Defaults;
        var timeout = Clocks.AssertHeld(("a call's default timeout", nameof(RequestDefaults.Timeout)), defaults?.Timeout ?? TimeoutDefault);
        var clock = Clocks.Of((options?.Clock, router.Clock), ("a service manager", "its router"));
        _trace = new ServiceTrace(
            new ServiceTrace.Observer
            {
                Emit = Emit,
                IsDebugging = () =>
                {
                    return IsDebugging;
                },
            },
            new ServiceTrace.Options
            {
                Clock = clock,
                Side = () =>
                {
                    return router.Side;
                },
            });
        _resolver = new ServiceResolver(router, _trace);
        _requester = new ServiceRequester(router, new ServiceRequester.Options
        {
            Timeout = timeout,
            CloseOnTimeout = defaults?.CloseOnTimeout,
            CloseConnection = options?.CloseConnection,
            Trace = _trace,
            Deprecated = (procedure) =>
            {
                _listeners.TellAbout(Deprecated, (procedure, null));
            },
        });
    }

    /// <summary>
    /// A notification dropped: its procedure, and the failure the other end ended it with, if any.
    /// Register each notification again as its own drop is told: one whose drop is still to be told is
    /// dropped again. Its callbacks may still hear, after it is told, what came before the drop. A listener
    /// that throws is reported through the router's <c>Error</c>, and changes nothing.
    /// </summary>
    public event Action<Procedure, Failure?>? Dropped;

    /// <summary>
    /// One step of a call — a request made or answered, a command, a notification sent or heard —
    /// and the exception it failed with, or none; on a tx step, why its tx did not go out: a
    /// notification that could not go, told at its start; an answer, told once its router settled
    /// it, with what its router refused it with or the failure its router answered in its
    /// resolver's place; or none, from a resolver that failed before it answered. An answer's step
    /// is told once, whatever its outcome, and a call cancelled, gone with its connection or whose
    /// router was disposed tells no failure. Nothing is built, and no clock read, while nobody hears
    /// it. A listener that throws is reported through the router, with the call's connection on a
    /// server's, and changes nothing of the call.
    /// </summary>
    public event Action<Exception?, DebugEvent>? Debug;

    /// <summary>
    /// A deprecated procedure was called; its deprecation says what to use instead, when it says.
    /// Told once the call is handed to its router, so what a listener calls goes behind it. A listener
    /// that calls a deprecated procedure is told of that call too, without end: let it make none, or
    /// stop itself. A listener that throws is reported through the router's <c>Error</c>, and the call
    /// goes on.
    /// </summary>
    public event Action<Procedure>? Deprecated;

    /// <summary>Whether anyone hears <see cref="Debug"/>: nothing is traced, and nothing built for it, while nobody does.</summary>
    public bool IsDebugging
    {
        get
        {
            return Debug is not null;
        }
    }

    // the bound a detail its requesters write goes under: its router's
    internal int DetailBytes
    {
        get
        {
            return _router.DetailBytes;
        }
    }

    // the side its requesters raise their failures on: its router's
    internal RouterSide Side
    {
        get
        {
            return _router.Side;
        }
    }

    ServiceManager IServiceManagerClient.Manager
    {
        get
        {
            return this;
        }
    }

    ServiceManager IServiceManagerServer.Manager
    {
        get
        {
            return this;
        }
    }

    /// <summary>
    /// The notification of <paramref name="procedure"/>, which callbacks register on, a client's
    /// router's alone: the first registration subscribes, by a request that opens a subscription —
    /// paced, with a window — and the last one taken away unsubscribes. The same procedure asked for
    /// again, at the same window or at none twice, gives a handle of the same notification, typed by
    /// the types it is asked for with: the same one for the same serializer, the same rules and an equal
    /// <c>Unsubscribe</c>. A serializer written in place is another at each ask: keep it outside of what
    /// asks more than once, and make it a class, since a struct is boxed into another each time it is
    /// given. Each one writes its own request, where its ask subscribes, and reads for its
    /// own callbacks. A notification it does not read is reported by the router, and they do not hear it.
    /// Two types generated from one protobuf message are one payload, told by the
    /// message's full name when a service client asks by its descriptors, whose codecs name it: their
    /// callbacks share one subscription, and each hears what its own copy reads. A serializer given
    /// here hides its codecs, so its payloads are told by their types. The first registration of any
    /// copy subscribes for them all, by the rules of its ask, and the last one taken away leaves by the
    /// <c>Unsubscribe</c> of that ask; the payloads given to the others go nowhere. Asked for
    /// differently, of other payloads or at another window, it is an
    /// <see cref="InvalidOperationException"/>, after the side and spec 16.10's reasons. Asked for on
    /// a server's router, which notifies, it is an
    /// <see cref="InvalidOperationException"/>; on a client's, one out of its range, off its form or
    /// against its kind, as a requester on a client's router, is an <see cref="ArgumentException"/>,
    /// as it is made.
    /// </summary>
    public INotification<TRequest, TNotification> GetNotification<TRequest, TResponse, TNotification>(
        Procedure procedure,
        NotificationDependencies<TRequest, TResponse, TNotification> dependencies)
    {
        ArgumentNullException.ThrowIfNull(procedure);
        ArgumentNullException.ThrowIfNull(dependencies);

        // * the side first, then spec 16.10's reasons, before the manager's own: its subscribing
        // request is a requester of a client's router
        _requester.CheckMade(procedure, (RouterSide.Client, "only a client hears notifications; a server notifies them"));

        lock (_notifications)
        {
            // the router holds one notification per procedure, so a second one would never be triggered
            if (_notifications.TryGetValue(procedure.Address, out var known))
            {
                if (known.Procedure != procedure)
                {
                    throw new InvalidOperationException(
                        string.Create(CultureInfo.InvariantCulture, $"{procedure.ServiceId}/{procedure.ProcedureId} is already a notification, asked for otherwise"));
                }

                // ! a window is the subscription's, unpaced and paced two of them: a second caller's
                // kept in silence would pace it at the first's
                if (known.Window != dependencies.Window)
                {
                    throw new InvalidOperationException(
                        string.Create(CultureInfo.InvariantCulture, $"{procedure.ServiceId}/{procedure.ProcedureId} is already a notification with {WindowOf(known.Window)}, not {WindowOf(dependencies.Window)}"));
                }

                // its three payloads, its answer's among them, which its interface does not name
                if (!known.IsOf(NotificationPayloads.Of(dependencies.Serializer)))
                {
                    throw new InvalidOperationException(
                        string.Create(CultureInfo.InvariantCulture, $"{procedure.ServiceId}/{procedure.ProcedureId} is already a notification of other payloads"));
                }

                return HandleOf(known, dependencies);
            }

            if (dependencies.Window is < 1)
            {
                throw new ArgumentException(string.Create(CultureInfo.InvariantCulture, $"a window is a whole number above 0, not {dependencies.Window}"), nameof(dependencies));
            }

            var shared = new NotificationShared(procedure, new NotificationSharing
            {
                Router = _router,
                Window = dependencies.Window,
                OnDropped = (failure) =>
                {
                    _listeners.TellAbout(Dropped, new() { First = procedure, Last = failure });
                },
                Trace = (error, read) =>
                {
                    // * one check a notification heard while nobody listens
                    if (IsDebugging)
                    {
                        _trace.Trace(procedure, new DebugStep(DebugDirection.Rx, DebugType.Notification) { Error = error, Rx = read?.Notification, Started = _trace.NotifiedNow() });
                    }
                },
            });
            var made = HandleOf(shared, dependencies);

            shared.Held = made;
            _notifications[procedure.Address] = shared;

            return made;
        }
    }

    // the handle of an ask, of the copy of its codecs
    private Notification<TRequest, TResponse, TNotification> HandleOf<TRequest, TResponse, TNotification>(
        NotificationShared shared,
        NotificationDependencies<TRequest, TResponse, TNotification> dependencies)
    {
        var copy = shared.CopyOf<NotificationCopy<TRequest, TResponse, TNotification>>((known) =>
        {
            return known.IsOf(dependencies.Serializer);
        });

        if (copy is null)
        {
            copy = new NotificationCopy<TRequest, TResponse, TNotification>(shared, dependencies.Serializer);
            shared.Add(copy, NotificationPayloads.Of(dependencies.Serializer));
        }

        return copy.HandleOf(dependencies, () =>
        {
            return MadeOf(copy, dependencies);
        });
    }

    // a handle's subscribing request is a requester of the procedure, declared as it is made
    private Notification<TRequest, TResponse, TNotification> MadeOf<TRequest, TResponse, TNotification>(
        NotificationCopy<TRequest, TResponse, TNotification> copy,
        NotificationDependencies<TRequest, TResponse, TNotification> dependencies)
    {
        var shared = copy.Shared;
        var procedure = shared.Procedure;
        var series = _router.DeclareRequester(procedure);
        // ! its own ask's: the codecs its copy reads the notifications by, with the rules of this ask. A server
        // writes both in the form it was asked in
        var serializer = dependencies.Serializer;

        return new Notification<TRequest, TResponse, TNotification>(copy, (dependencies, Subscribe));

        async Task<(uint CallId, TResponse Response)> Subscribe(TRequest payload, RegistrationOptions? registration)
        {
            // resolved as a request's, from the registration's own: no connection
            var options = _requester.OptionsOf(registration is { } asked
                ? new RequestOptions { CancellationToken = asked.CancellationToken, Credential = asked.Credential, DestinationId = asked.DestinationId, Timeout = asked.Timeout }
                : null);

            return await _requester.CallOf(payload, (procedure, serializer, options, (DebugType.Request, shared.Held, series)));
        }
    }

    /// <summary>
    /// A requester of <paramref name="procedure"/>, a client's router's alone: given a payload, then
    /// options, it calls the procedure and gives its result, decoded. A failure answered, or one of
    /// the router's, throws a <see cref="FailureException"/>; a result that does not decode, one of
    /// <see cref="ProtocolCode.PayloadUndecodable"/>. Made on a server's router, which makes
    /// commands, it is an <see cref="InvalidOperationException"/>; on a client's, one out of its
    /// range, off its form or against its kind (spec 16.10) is an <see cref="ArgumentException"/>, as
    /// it is made.
    /// </summary>
    public Request<TRequest, TResponse> GetRequest<TRequest, TResponse>(
        Procedure procedure,
        RequestDependencies<TRequest, TResponse> dependencies)
    {
        ArgumentNullException.ThrowIfNull(procedure);
        ArgumentNullException.ThrowIfNull(dependencies);
        _requester.CheckMade(procedure, (RouterSide.Client, "a server's router makes commands: GetCommand"));

        return _requester.RequesterOf(procedure, dependencies);
    }

    /// <summary>
    /// A requester of a command, a server's router's alone: what a server asks its client, its
    /// connection named by <see cref="CommandRequester{TRequest, TResponse}.To"/>, which gives a call
    /// as <see cref="GetRequest{TRequest, TResponse}"/> does. A command unanswered in time closes its
    /// connection when its options, or the manager's defaults, say so. Made on a client's router,
    /// which makes requests, it is an <see cref="InvalidOperationException"/>; on a server's, one out
    /// of its range, off its form or against its kind (spec 16.10) is an
    /// <see cref="ArgumentException"/>, as it is made.
    /// </summary>
    public CommandRequester<TRequest, TResponse> GetCommand<TRequest, TResponse>(
        Procedure procedure,
        RequestDependencies<TRequest, TResponse> dependencies)
    {
        ArgumentNullException.ThrowIfNull(procedure);
        ArgumentNullException.ThrowIfNull(dependencies);
        _requester.CheckMade(procedure, (RouterSide.Server, "a client's router makes requests: GetRequest"));

        return _requester.CommanderOf(procedure, dependencies);
    }

    /// <summary>
    /// The resolver of a command, which a client offers its server, a client's router's alone: a
    /// resolver as <see cref="GetRequestResolver{TRequest, TResponse}"/> gives one. Made on a
    /// server's router, which answers requests, it is an <see cref="InvalidOperationException"/>; on
    /// a client's, one out of its range, off its form or against its kind (spec 16.10) is an
    /// <see cref="ArgumentException"/>, as it is made.
    /// </summary>
    public Func<RequestResolverCallback<TRequest, TResponse>, IRequestResolver> GetCommandResolver<TRequest, TResponse>(
        Procedure procedure,
        RequestResolverDependencies<TRequest, TResponse> dependencies)
    {
        ArgumentNullException.ThrowIfNull(procedure);
        ArgumentNullException.ThrowIfNull(dependencies);
        _resolver.CheckMade(procedure, (false, RouterSide.Client, "a server's router answers requests: GetRequestResolver"));

        return ResolverOf(procedure, (dependencies, DebugType.Command));
    }

    /// <summary>
    /// The resolver of <paramref name="procedure"/>, a server's router's alone: given its callback,
    /// it is registered on the router. Made on a client's router, which answers commands, it is an
    /// <see cref="InvalidOperationException"/>; on a server's, one out of its range, off its form or
    /// against its kind (spec 16.10) is an <see cref="ArgumentException"/>, as it is made. A request
    /// is answered once — by its callback, by a refusal of its admission, with
    /// PAYLOAD_UNDECODABLE when its codec refuses it, with PAYLOAD_INVALID when its rules refuse it,
    /// or with PROCEDURE_FAILED when its codec throws other than its refusal, a
    /// <see cref="FormatException"/>, or its rules or its callback throw before it answered, and why
    /// goes on to the router.
    /// </summary>
    public Func<RequestResolverCallback<TRequest, TResponse>, IRequestResolver> GetRequestResolver<TRequest, TResponse>(
        Procedure procedure,
        RequestResolverDependencies<TRequest, TResponse> dependencies)
    {
        ArgumentNullException.ThrowIfNull(procedure);
        ArgumentNullException.ThrowIfNull(dependencies);
        _resolver.CheckMade(procedure, (false, RouterSide.Server, "a client's router answers commands: GetCommandResolver"));

        return ResolverOf(procedure, (dependencies, DebugType.Request));
    }

    /// <summary>
    /// The resolver of a notification's <paramref name="procedure"/>, a server's router's alone: a
    /// resolver as <see cref="GetRequestResolver{TRequest, TResponse}"/> gives one, whose callback
    /// may subscribe its requester first, and which notifies its subscribers. A successful answer to
    /// a request that opens a subscription subscribes its requester all the same. Made on a client's
    /// router, which hears notifications, it is an <see cref="InvalidOperationException"/>; on a
    /// server's, one out of its range, off its form or against its kind (spec 16.10) is an
    /// <see cref="ArgumentException"/>, as it is made.
    /// </summary>
    public Func<NotificationResolverCallback<TRequest, TResponse>, INotificationResolver<TNotification>> GetNotificationResolver<TRequest, TResponse, TNotification>(
        Procedure procedure,
        NotificationResolverDependencies<TRequest, TResponse, TNotification> dependencies)
    {
        var made = NotificationResolverOf(procedure, dependencies);

        return (callback) =>
        {
            var resolver = made(callback);

            Register(resolver);

            return resolver;
        };
    }

    /// <summary>
    /// The resolver <see cref="GetNotificationResolver{TRequest, TResponse, TNotification}"/> makes, not
    /// registered yet: <see cref="Register"/> does it.
    /// </summary>
    internal Func<NotificationResolverCallback<TRequest, TResponse>, INotificationResolver<TNotification>> NotificationResolverOf<TRequest, TResponse, TNotification>(
        Procedure procedure,
        NotificationResolverDependencies<TRequest, TResponse, TNotification> dependencies)
    {
        ArgumentNullException.ThrowIfNull(procedure);
        ArgumentNullException.ThrowIfNull(dependencies);
        _resolver.CheckMade(procedure, (true, RouterSide.Server, "only a server notifies; a client hears notifications"));

        return (callback) =>
        {
            ArgumentNullException.ThrowIfNull(callback);

            return new NotificationResolver<TRequest, TResponse, TNotification>(
                this,
                (_resolver.Create(new ResolverMade<TRequest, TResponse>
                {
                    Procedure = procedure,
                    Serializer = dependencies.Serializer,
                    BeforeRequest = dependencies.BeforeRequest,
                    Judging = (dependencies.Validate, dependencies.FailFast),
                    Callback = (request, response) =>
                    {
                        return callback(request, response);
                    },
                    Type = DebugType.Request,
                }),
                dependencies.Serializer));
        };
    }

    /// <summary>Registers a resolver it made on its router, which may refuse it.</summary>
    internal void Register(IRequestResolver resolver)
    {
        _router.RegisterResolver(resolver);
    }

    /// <summary>
    /// Its router when it is Bead's own, which keeps the resolvers and the requesters of a service
    /// together, all or none; none for one written by hand, which registers one at a time and keeps
    /// those before the one it refuses.
    /// </summary>
    internal RouterServer? OwnRouter
    {
        get
        {
            return _router as RouterServer;
        }
    }

    // tells Debug's listeners one step of a call, what one throws reported with the call's connection
    private void Emit(DebugEvent debugEvent, (Exception? Error, string? ConnectionHandle) step)
    {
        _listeners.TellAbout(Debug, new() { First = step.Error, Last = debugEvent, ConnectionHandle = step.ConnectionHandle });
    }

    // a resolver of a request or a command, its maker's checks passed: given its callback, it is
    // registered on the router
    private Func<RequestResolverCallback<TRequest, TResponse>, IRequestResolver> ResolverOf<TRequest, TResponse>(
        Procedure procedure,
        (RequestResolverDependencies<TRequest, TResponse> Dependencies, DebugType Type) made)
    {
        return (callback) =>
        {
            ArgumentNullException.ThrowIfNull(callback);

            var resolver = _resolver.Create(new ResolverMade<TRequest, TResponse>
            {
                Procedure = procedure,
                Serializer = made.Dependencies.Serializer,
                BeforeRequest = made.Dependencies.BeforeRequest,
                Judging = (made.Dependencies.Validate, made.Dependencies.FailFast),
                Callback = (request, response) =>
                {
                    return callback(request, response);
                },
                Type = made.Type,
            });

            _router.RegisterResolver(resolver);

            return resolver;
        };
    }

    // a window, in a refusal's sentence
    private static string WindowOf(int? window)
    {
        return window is { } given ? string.Create(CultureInfo.InvariantCulture, $"window {given}") : "no window";
    }

    // the resolver of a notification: the resolver of its procedure, and what it notifies
    private sealed class NotificationResolver<TRequest, TResponse, TNotification>(
        ServiceManager manager,
        (IRequestResolver Resolver, INotificationSerializerServer<TRequest, TResponse, TNotification> Serializer) made)
        : INotificationResolver<TNotification>, IRecipientsNotifier<TNotification>
    {
        public Procedure Procedure
        {
            get
            {
                return made.Resolver.Procedure;
            }
        }

        public int? MaximumPayloadBytes
        {
            get
            {
                return made.Resolver.MaximumPayloadBytes;
            }
        }

        public Failure? Admit(AdmissionRequest request)
        {
            return made.Resolver.Admit(request);
        }

        public Task Handle(RequestResolverProps props)
        {
            return made.Resolver.Handle(props);
        }

        public Task Notify(TNotification notification, NotifyOptions? options = null)
        {
            return NotifyTo(notification, (Recipients.Every, options));
        }

        public Notifier<TNotification> To(string connectionHandle)
        {
            return NotifierTo(Recipients.To(connectionHandle));
        }

        public Notifier<TNotification> ToEach(IEnumerable<string> connectionHandles)
        {
            return NotifierTo(Recipients.ToEach(connectionHandles));
        }

        public Notifier<TNotification> ToOthers(string connectionHandle)
        {
            return NotifierTo(Recipients.ToOthers(connectionHandle));
        }

        public Notifier<TNotification> NotifierTo(Recipients recipients)
        {
            return (notification, options) =>
            {
                return NotifyTo(notification, (recipients, options));
            };
        }

        private async Task NotifyTo(TNotification notification, (Recipients Recipients, NotifyOptions? Options) sending)
        {
            var (recipients, options) = sending;

            // * one check a notification sent while nobody listens: no clock read, no step
            var step = manager.IsDebugging
                ? new DebugStep(DebugDirection.Tx, DebugType.Notification) { Started = manager._trace.NotifiedNow(), Tx = notification }
                : null;

            if (step is not null)
            {
                manager._trace.Trace(Procedure, step);
            }

            var request = new NotifyRequest { Filter = options?.Filter, Key = options?.Key, Procedure = Procedure.Address, Recipients = recipients };

            // * a value that does not write goes to none of its subscriptions: handed to the router in
            // its payload's place, which counts it failed for each and reports it (spec 17.2, item 6)
            ReadOnlyMemory<byte> encoded = default;
            Exception? failure = null;

            try
            {
                encoded = made.Serializer.EncodeNotification(notification);
            }
            catch (Exception reason)
            {
                failure = reason;
            }

            // what keeps it from going out is the router's to report, and the trace's to tell, at the
            // start it was sent with: notifying never fails its caller
            try
            {
                await (failure is null ? manager._router.Notify(encoded, request) : manager._router.Notify(failure, request));
            }
            catch (Exception reason)
            {
                failure = reason;
            }

            if (failure is not null && step is not null)
            {
                manager._trace.Trace(Procedure, step with { Error = failure });
            }
        }
    }
}
