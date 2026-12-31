namespace Bead;

/// <summary>
/// A call whose connection closed before its answer came, or was not open as it started — closing,
/// closed or reconnecting — or whose side was disposed.
/// </summary>
public sealed class DisconnectException : Exception
{
    /// <summary>A disconnection, saying why.</summary>
    public DisconnectException(string message)
        : base(message)
    {
    }
}

/// <summary>
/// A registration of a notification that is subscribed, or being subscribed, and not by its request:
/// refused here, before anything is sent. The subscription goes on for those registered on it. Take
/// their callbacks away first, or register with <see cref="RegistrationOptions.JoinExisting"/> to hear
/// what that subscription hears.
/// </summary>
public sealed class DifferentRequestException : Exception
{
    /// <summary>A registration refused of the notification of <paramref name="procedure"/>.</summary>
    public DifferentRequestException(Procedure procedure)
        : base($"{procedure?.ProcedureName} is subscribed, or being subscribed, and not by this request: leave that subscription first, or join it as it is")
    {
        ArgumentNullException.ThrowIfNull(procedure);
        Procedure = procedure;
    }

    /// <summary>The notification's procedure.</summary>
    public Procedure Procedure { get; }
}

/// <summary>Where a procedure is: its service, and its own number in that service.</summary>
/// <param name="ServiceId">The service, from 1.</param>
/// <param name="ProcedureId">The procedure, from 1.</param>
public readonly record struct ProcedureAddress(ushort ServiceId, ushort ProcedureId);

/// <summary>Where a call is: the connection it is on, and its call id there.</summary>
/// <param name="CallId">The call id.</param>
/// <param name="ConnectionHandle">The connection.</param>
public readonly record struct CallAddress(uint CallId, string ConnectionHandle);

/// <summary>
/// A procedure's kind, how it is called: a request, a request that may also notify (spec 11.2), or a
/// command a server makes of a client (spec 16.11). Never an envelope's kind, which is
/// <c>REQUEST</c> for every call, nor a debug event's <see cref="DebugEvent.Type"/>, which is a
/// step's.
/// </summary>
public enum ProcedureKind
{
    /// <summary>A request a client makes of its server.</summary>
    Request,

    /// <summary>A request whose call may open a subscription to its notifications.</summary>
    Notifies,

    /// <summary>A request a server makes of a client.</summary>
    Command,
}

/// <summary>
/// One procedure of one service, which names what is made for it. A router refuses to declare one
/// out of its range, off its form, or against its kind, as it is declared (spec 16.10).
/// </summary>
public sealed record Procedure
{
    /// <summary>The service the procedure is in, from 1 to 65535; 0 is the protocol's (spec 16.3).</summary>
    public required ushort ServiceId { get; init; }

    /// <summary>The procedure's own number in its service, from 1 to 65535 (spec 16.2).</summary>
    public required ushort ProcedureId { get; init; }

    /// <summary>
    /// Its name, for a trace, the metrics and an error: a lower-case ASCII letter, then up to 62
    /// ASCII letters or digits (spec 16.4); two names equal but for the case of their ASCII letters
    /// are one (spec 16.6). It does not travel.
    /// </summary>
    public required string ProcedureName { get; init; }

    /// <summary>
    /// Which revision of its service the procedure is, from 1 to 2147483647 (spec 16.2); it does not
    /// travel. 0 is held for a procedure whose revision a side does not know, a relay's leg B, and
    /// is never declared (spec 16.9).
    /// </summary>
    public required int ServiceRevision { get; init; }

    /// <summary>
    /// The bytes a payload of the procedure holds at most, its request's and its result's: the
    /// router's own limit where that one is smaller, and the router's alone when none.
    /// </summary>
    public int? MaximumPayloadBytes { get; init; }

    /// <summary>
    /// Present when the procedure is on its way out: a requester raises the manager's
    /// <c>Deprecated</c> at each call, and its message says what to use instead, when it says.
    /// </summary>
    public ProcedureDeprecation? Deprecation { get; init; }

    // ! named as its type: inside this record, ProcedureKind is this property, so a member written
    // here names the enum Bead.ProcedureKind
    /// <summary>
    /// Its kind, how it is called, which each router checks as it is declared, by the way it is
    /// declared (spec 16.11); none checks nothing. Never an envelope's kind, which is <c>REQUEST</c>
    /// for every call, nor a debug event's <see cref="DebugEvent.Type"/>, which is a step's.
    /// </summary>
    public ProcedureKind? ProcedureKind { get; init; }

    /// <summary>Where the procedure is.</summary>
    public ProcedureAddress Address
    {
        get
        {
            return new ProcedureAddress(ServiceId, ProcedureId);
        }
    }
}

/// <summary>
/// A request as its admission sees it: where it came from, and its header — never its payload. An
/// application's admission and a resolver are handed no bearer credential its call came with: a
/// <see cref="CredentialScheme.Jwt"/> in its header says its scheme alone (spec 13.1).
/// </summary>
/// <param name="ConnectionHandle">The connection it came from.</param>
/// <param name="Header">Its header.</param>
public readonly record struct AdmissionRequest(string ConnectionHandle, RequestHeader Header)
{
    /// <summary>The call's session, as its credential resolved it; none when the call runs in none.</summary>
    public CallSession? Session { get; init; }

    /// <summary>
    /// What its transport carried beside it, for a request presenting
    /// <see cref="CredentialScheme.Elsewhere"/> that names a destination, which its relay judges its
    /// leg B able to carry or not (spec 14.3, step 5); none for any other, a procedure's among them,
    /// and never for an application's admission (spec 13.1).
    /// </summary>
    internal string? TransportCredential { get; init; }
}

/// <summary>A request as the router hands it to a resolver: its payload still encoded.</summary>
public sealed record RequestResolverProps
{
    /// <summary>The connection it came from.</summary>
    public required string ConnectionHandle { get; init; }

    /// <summary>
    /// Its header, the very one the router dispatched: an answer finds its call by it. A
    /// procedure's says a <see cref="CredentialScheme.Jwt"/>'s scheme alone (spec 13.1).
    /// </summary>
    public required RequestHeader Header { get; init; }

    /// <summary>Set by a router that asked the resolver's admission already.</summary>
    public bool IsAdmitted { get; init; }

    /// <summary>Its payload, encoded.</summary>
    public required ReadOnlyMemory<byte> Payload { get; init; }

    /// <summary>The call's session, as its credential resolved it; none when the call runs in none.</summary>
    public CallSession? Session { get; init; }

    /// <summary>
    /// Cancelled when the call ends before its answer: its requester cancelled it, its connection
    /// closed, or its router was disposed. Its answer would go nowhere.
    /// </summary>
    public required CancellationToken Signal { get; init; }

    /// <summary>
    /// What its transport carried beside it, for a request presenting
    /// <see cref="CredentialScheme.Elsewhere"/> that names a destination, which its relay moves to
    /// leg B's transport as it came (spec 14.2); none for any other, a procedure's among them (spec
    /// 13.1).
    /// </summary>
    internal string? TransportCredential { get; init; }
}

/// <summary>
/// What answers a request the router hands it, once its payload is whole: a resolver, for one
/// procedure, or a relay's handler, for one destination.
/// </summary>
public interface IRequestHandler
{
    /// <summary>
    /// The bytes a payload it takes or answers holds at most: the router's own limit where that one
    /// is smaller, and the router's alone when none.
    /// </summary>
    int? MaximumPayloadBytes { get; }

    /// <summary>Answers a request, through the router's <c>Respond</c>.</summary>
    Task Handle(RequestResolverProps props);

    /// <summary>
    /// Whether a request may reach the handler, asked on its header before its payload is read:
    /// none admits it; a failure refuses it, and the router answers with it — but SESSION_REQUIRED
    /// to a call whose header presents a credential, which it answers ACCESS_DENIED, its detail
    /// kept (spec 9.2, step 6); one that throws refuses it as failed, and is reported.
    /// </summary>
    Failure? Admit(AdmissionRequest request);
}

/// <summary>
/// The handler of a request that names a destination: a relay's, the one handler a request's bearer
/// credentials reach, which it checks and moves to leg B (spec 14.2, 14.3).
/// </summary>
internal interface IDestinationHandler : IRequestHandler
{
    /// <summary>
    /// Whether it forwards a credential unresolved — a relay's that does not verify (spec 14.3, step
    /// 1): a request presenting a <see cref="CredentialScheme.Jwt"/>, or an
    /// <see cref="CredentialScheme.Elsewhere"/> its transport carried, reaches its admission in
    /// none, every scheme the protocol names taken, and its session is not asked; one presenting none
    /// or <see cref="CredentialScheme.Opaque"/> resolves as any other. Only a relay's handler
    /// forwards: a procedure resolves its call's credential at its side (spec 9.2, step 6).
    /// </summary>
    bool ForwardsCredentials { get; }
}

/// <summary>
/// A procedure as a resolver answers it; its router answers PROCEDURE_FAILED for one whose task
/// fails before it answers.
/// </summary>
public interface IRequestResolver : IRequestHandler
{
    /// <summary>The procedure it answers.</summary>
    Procedure Procedure { get; }
}

/// <summary>An answer for the router to send: a payload, or a failure.</summary>
public sealed record RouterAnswer
{
    private RouterAnswer(ReadOnlyMemory<byte> payload, Failure? failure)
    {
        Payload = payload;
        Failure = failure;
    }

    /// <summary>The payload of a result.</summary>
    public ReadOnlyMemory<byte> Payload { get; }

    /// <summary>The failure, for a failure; none for a result.</summary>
    public Failure? Failure { get; }

    /// <summary>A result carrying <paramref name="payload"/>.</summary>
    public static RouterAnswer OfPayload(ReadOnlyMemory<byte> payload)
    {
        return new RouterAnswer(payload, null);
    }

    /// <summary>A failure.</summary>
    public static RouterAnswer OfFailure(Failure failure)
    {
        ArgumentNullException.ThrowIfNull(failure);

        return new RouterAnswer(ReadOnlyMemory<byte>.Empty, failure);
    }
}

/// <summary>A request an answer is for: its connection, and its header as it was dispatched.</summary>
/// <param name="ConnectionHandle">The connection the request came from.</param>
/// <param name="Header">Its header, the very one dispatched.</param>
public readonly record struct AnswerTarget(string ConnectionHandle, RequestHeader Header);

/// <summary>A result, as a request resolves with it: its header and its payload.</summary>
/// <param name="Header">The result's header.</param>
/// <param name="Payload">Its payload.</param>
public sealed record RouterResult(ResultHeader Header, ReadOnlyMemory<byte> Payload);

/// <summary>The options of a request, with the manager's defaults applied.</summary>
public sealed record ResolvedRequestOptions
{
    /// <summary>
    /// How long to wait for the answer, the call's or the manager's default, held as the defaults are
    /// applied: from 1 to <see cref="Clocks.LongestTimer"/> milliseconds, rounded to the nearest
    /// whole one, or <see cref="System.Threading.Timeout.InfiniteTimeSpan"/>, which waits on. Any
    /// other, zero among them, is an <see cref="ArgumentOutOfRangeException"/>, and the call draws
    /// nothing.
    /// </summary>
    public required TimeSpan Timeout { get; init; }

    /// <summary>What the request is for behind the peer; the peer itself when none.</summary>
    public uint? DestinationId { get; init; }

    /// <summary>
    /// What cancels the request: it throws an <see cref="OperationCanceledException"/>, and the peer,
    /// once the request went out, is sent a cancel.
    /// </summary>
    public CancellationToken CancellationToken { get; init; }

    /// <summary>
    /// The connection the request goes to, for a router with more than one: a server's names its
    /// client; a client's has one peer, and names none.
    /// </summary>
    public string? ConnectionHandle { get; init; }

    /// <summary>
    /// Whether a command unanswered in time closes the connection it went to: a server's manager
    /// closes it; none takes the manager's default.
    /// </summary>
    public bool? CloseOnTimeout { get; init; }

    /// <summary>
    /// The credential the call presents, as <see cref="RequestOptions.Credential"/> and
    /// <see cref="CommandOptions.Credential"/> say; none presents none.
    /// </summary>
    public Credential? Credential { get; init; }
}

/// <summary>
/// What every request takes, as its caller gives it, a command's among them, which takes it in
/// <see cref="CommandOptions"/>: what it leaves out is the manager's.
/// </summary>
public sealed record RequestOptions
{
    /// <summary>
    /// How long to wait for the answer; the manager's default, 5 s, when none. From 1 to
    /// <see cref="Clocks.LongestTimer"/> milliseconds, rounded to the nearest whole one, or
    /// <see cref="System.Threading.Timeout.InfiniteTimeSpan"/>, which waits on. Any other, zero among
    /// them, is an <see cref="ArgumentOutOfRangeException"/>, and the call draws nothing: a
    /// manager's call, before it is traced or told deprecated.
    /// </summary>
    public TimeSpan? Timeout { get; init; }

    /// <summary>What the request is for behind the peer; the peer itself when none.</summary>
    public uint? DestinationId { get; init; }

    /// <summary>What cancels the request.</summary>
    public CancellationToken CancellationToken { get; init; }

    /// <summary>
    /// The credential this call alone presents; none presents none, never one by default.
    /// <see cref="Credential.Opaque()"/> stands for the connection's session as its side knows it —
    /// a client's, the session it learned — and binds the call to it: a call made once that session
    /// ended, or was opened anew under a new token, is refused SESSION_REQUIRED rather than run in
    /// whatever session the connection holds. A side that knows no session fails such a call before
    /// it goes, with SESSION_REQUIRED, and draws nothing. A JWT with no token, an
    /// <see cref="Credential.Elsewhere()"/> with nothing for its transport to carry, and a scheme to
    /// come are an <see cref="ArgumentException"/>, before the call starts (spec 13.4).
    /// </summary>
    public Credential? Credential { get; init; }
}

/// <summary>
/// What a command takes, as the server that makes it gives it: a request's options, and its close
/// on timeout. What it leaves out is the manager's. Its connection is named by
/// <see cref="CommandRequester{TRequest, TResponse}.To"/>.
/// </summary>
public sealed record CommandOptions
{
    /// <summary>
    /// Whether the command unanswered in time closes the connection it went to: a server's manager
    /// closes it; none takes the manager's default.
    /// </summary>
    public bool? CloseOnTimeout { get; init; }

    /// <summary>How long to wait for the answer, as <see cref="RequestOptions.Timeout"/> says.</summary>
    public TimeSpan? Timeout { get; init; }

    /// <summary>What the command is for behind the client; the client itself when none.</summary>
    public uint? DestinationId { get; init; }

    /// <summary>What cancels the command.</summary>
    public CancellationToken CancellationToken { get; init; }

    /// <summary>
    /// The credential this command alone presents, as <see cref="RequestOptions.Credential"/> says;
    /// none presents none, never one by default.
    /// </summary>
    public Credential? Credential { get; init; }
}

/// <summary>
/// What a registration takes, the options of the request that subscribes: what it leaves out is the
/// manager's.
/// </summary>
public sealed record RegistrationOptions
{
    /// <summary>How long to wait for the answer, as <see cref="RequestOptions.Timeout"/> says.</summary>
    public TimeSpan? Timeout { get; init; }

    /// <summary>What the request is for behind the peer; the peer itself when none.</summary>
    public uint? DestinationId { get; init; }

    /// <summary>
    /// <see cref="Bead.Credential.None"/>, so that its call presents no default of the client's and runs
    /// in its connection's session, in none when the connection has none (spec 13.1); any other is an
    /// <see cref="ArgumentException"/>. Given nothing, its call presents the client's default.
    /// </summary>
    public Credential? Credential { get; init; }

    /// <summary>What cancels the request.</summary>
    public CancellationToken CancellationToken { get; init; }

    /// <summary>
    /// Joins the subscription there is, or the one under way, whatever request asked for it, and hears
    /// what that one asked for, in the form its codec had the server write. Without it, a registration
    /// whose request differs is refused with a <see cref="DifferentRequestException"/>, also while a first
    /// one that its <see cref="CancellationToken"/> cancelled settles. With no subscription, it asks for one
    /// by its own request.
    /// </summary>
    public bool JoinExisting { get; init; }
}

/// <summary>That a procedure is on its way out, and what to use instead, when it says.</summary>
public sealed record ProcedureDeprecation
{
    /// <summary>What to use instead, or why; none when it says nothing.</summary>
    public string? Message { get; init; }
}

/// <summary>A request a router sends for a service manager: its procedure, and its options.</summary>
/// <param name="Procedure">The procedure it calls.</param>
/// <param name="Options">Its options, the manager's defaults applied.</param>
public sealed record RouterRequest(Procedure Procedure, ResolvedRequestOptions Options)
{
    /// <summary>
    /// The notification the call subscribes, which the router holds for the procedure: the request
    /// opens a subscription, and what comes under its call id triggers it. A client's router alone
    /// subscribes.
    /// </summary>
    public INotificationLike? Subscribes { get; init; }

    /// <summary>
    /// What hears the call id before the request goes out: once the router drew it, on its
    /// scheduler; a call refused before it draws one is never heard.
    /// </summary>
    public Action<uint>? OnCallId { get; init; }

    /// <summary>
    /// Hears the request handed to the transport, then — should the transport refuse it — that it
    /// did not go out.
    /// </summary>
    public Action<bool>? OnSent { get; init; }

    /// <summary>
    /// The series of its requester, which its router's <c>DeclareRequester</c> gave as the requester
    /// was made: the call counts into them, at its router's gates. None counts under <c>_OTHER</c>.
    /// </summary>
    public ProcedureSeries? Series { get; init; }

    /// <summary>
    /// What its requester refused it with before handing it on: a value its rules refuse,
    /// <see cref="ProtocolCode.PayloadInvalid"/> (spec 18.2). Once the call starts it fails with it,
    /// counted and started and ended in its turn, drawing no call id and sending nothing
    /// (spec/debugging.md 9.6).
    /// </summary>
    public Failure? Refusal { get; init; }

}

/// <summary>A request a router's core sends: where, for which procedure, and how.</summary>
internal sealed record CoreRequest
{
    /// <summary>The connection the request goes to.</summary>
    public required string ConnectionHandle { get; init; }

    /// <summary>The procedure it calls.</summary>
    public required Procedure Procedure { get; init; }

    /// <summary>Its options.</summary>
    public required ResolvedRequestOptions Options { get; init; }

    /// <summary>Whether the request opens a subscription.</summary>
    public bool OpensSubscription { get; init; }

    /// <summary>Whether the subscription it opens goes at its client's pace.</summary>
    public bool Paced { get; init; }

    /// <summary>What hears the call id before the request goes out.</summary>
    public Action<uint>? OnCallId { get; init; }

    /// <summary>
    /// What hears <c>true</c> as the request is handed to the transport, and <c>false</c> should
    /// the transport refuse it.
    /// </summary>
    public Action<bool>? OnSent { get; init; }

    /// <summary>The series it counts into, its requester's; none counts under <c>_OTHER</c>.</summary>
    public ProcedureSeries? Series { get; init; }

    /// <summary>
    /// What its router refused it with before handing it on: once the call starts it fails with it,
    /// counted, nothing sent — a client's default credential withdrawn (spec 13.4).
    /// </summary>
    internal Failure? Refusal { get; init; }

    /// <summary>
    /// What it waits for before it goes, in a place of its own, a task its calls may share. None, and it
    /// goes in this turn (spec 13.14).
    /// </summary>
    internal Func<Task>? Ready { get; init; }

    /// <summary>The credential it presents once <see cref="Ready"/> is, read in the turn it goes in.</summary>
    internal Func<Credential?>? Presented { get; init; }

    /// <summary>Its token, followed since the call; none for one its router did not follow.</summary>
    internal CallSignals.CallSignal? Signal { get; init; }
}

/// <summary>What a router did: sent or took a request, a response, or a notification.</summary>
public enum RouterActivity
{
    /// <summary>A request sent.</summary>
    Request,

    /// <summary>A response taken.</summary>
    Response,

    /// <summary>A notification sent or taken.</summary>
    Notification,
}

/// <summary>Which way an envelope went.</summary>
public enum DebugDirection
{
    /// <summary>In.</summary>
    Rx,

    /// <summary>Out.</summary>
    Tx,
}

/// <summary>
/// An envelope fit to be traced: its connection — <c>server</c> on a client — and its header, which
/// carries its credential's scheme in place of its credential.
/// </summary>
/// <param name="ConnectionHandle">The connection it went on.</param>
/// <param name="Header">
/// Its header, its credential's scheme alone in place of its credential: a token, a JWT's or a
/// session's, and what a transport carried, are never traced.
/// </param>
public readonly record struct TracedEnvelope(string ConnectionHandle, IEnvelopeHeader Header);

/// <summary>An answer about to be written, and the handler its request was routed to.</summary>
/// <param name="Target">The request it answers.</param>
/// <param name="IsFailure">Whether it is a failure.</param>
/// <param name="Resolver">The handler its request was routed to, if any.</param>
internal readonly record struct AnswerInfo(AnswerTarget Target, bool IsFailure, IRequestHandler? Resolver)
{
    /// <summary>What the request it answers presented for its credential's session; none in its connection's session, or in none.</summary>
    public Presented? Presented { get; init; }

    /// <summary>Whether the connection's session its call runs in ended since.</summary>
    public bool IsSessionEnded { get; init; }
}

/// <summary>
/// What sets one side of a router apart, for its core: its side, how it sends, and what it hears of
/// what the core does. A member a side has nothing to say with keeps its default.
/// </summary>
internal interface IRouterCorePort
{
    /// <summary>Which side the router is: its failures say so, and it draws call ids of its parity.</summary>
    RouterSide Side { get; }

    /// <summary>Whether the side takes notifications; one that does not reports them.</summary>
    bool TakesNotifications
    {
        get
        {
            return false;
        }
    }

    /// <summary>Whether the side sends notifications; one that does not reports their credits.</summary>
    bool SendsNotifications
    {
        get
        {
            return false;
        }
    }

    /// <summary>What the router did: sent a request, or took the response to one.</summary>
    void Activity(RouterActivity activity, string connectionHandle)
    {
    }

    /// <summary>
    /// Whether the side holds <paramref name="callId"/> beyond what the core waits on — a
    /// subscription: the core draws none of these, and refuses a request on one.
    /// </summary>
    bool IsCallIdInUse(uint callId, string connectionHandle)
    {
        return false;
    }

    /// <summary>
    /// The handler of a request that names a destination, its header given, its destination among
    /// it; none refuses it.
    /// </summary>
    IDestinationHandler? HandlerOfDestination(RequestHeader header)
    {
        return null;
    }

    /// <summary>Whether a connection carries both ways; every one does by default.</summary>
    bool IsTwoWay(string connectionHandle)
    {
        return true;
    }

    /// <summary>
    /// Whether a connection's transport takes a procedure (spec 9.11), asked of each request that
    /// names no destination: a resolver of one it does not take is none (spec 9.2, step 5). Every
    /// one is taken by default.
    /// </summary>
    bool TakesProcedure(string connectionHandle, ProcedureAddress address)
    {
        return true;
    }

    /// <summary>
    /// Whether a connection's transport carries <paramref name="credential"/> beside an envelope the
    /// side sends on it (spec 15.1): a call presenting <see cref="CredentialScheme.Elsewhere"/> over
    /// one that cannot carry its credential fails before it goes. None carries one by default.
    /// </summary>
    bool Carries(string credential, string connectionHandle)
    {
        return false;
    }

    /// <summary>
    /// Whether a connection's transport is secure — under TLS, on the loopback, or never leaving the
    /// machine (spec 13.4): a call presenting <see cref="CredentialScheme.Jwt"/> or
    /// <see cref="CredentialScheme.Elsewhere"/> over one that is not fails before it goes. None is by
    /// default.
    /// </summary>
    bool IsSecure(string connectionHandle)
    {
        return false;
    }

    /// <summary>
    /// An answer about to be written; what it returns undoes what it did, should the answer not go
    /// out.
    /// </summary>
    Action? BeforeAnswer(AnswerInfo answer)
    {
        return null;
    }

    /// <summary>
    /// Settles once the events a connection's session has still to tell are few again; none when no
    /// more than <paramref name="most"/> wait, or for a side that holds no session.
    /// </summary>
    Task? EventsToldOf(string connectionHandle, int most)
    {
        return null;
    }

    /// <summary>
    /// The result of a call whose connection's session ended before it, handed to its transport: what
    /// it subscribed ends right behind it (spec 13.6).
    /// </summary>
    void OnAnsweredPastSession(AnswerTarget target)
    {
    }

    /// <summary>
    /// Closes a connection its peer had this side refuse past the calls it answers and those its
    /// resolvers outlive, twice <see cref="RouterLimits.MaximumAnsweringCalls"/> requests in a row
    /// (spec 9.2, step 3), in a later turn than the refusal that made the run: a server closes that
    /// connection, a client its own. What it throws or faults with is reported. By default it closes
    /// nothing, and the connection stays open.
    /// </summary>
    Task Close(string connectionHandle)
    {
        return Task.CompletedTask;
    }

    /// <summary>A cancel from a connection, once the call it cancels is forgotten.</summary>
    void OnCancel(uint callId, string connectionHandle)
    {
    }

    /// <summary>A notification from a connection, for a side that takes them.</summary>
    void OnNotification(NotificationHeader header, (string ConnectionHandle, ReadOnlyMemory<byte> Payload) notification)
    {
    }

    /// <summary>A credit that counts notifications, for a side that sends them.</summary>
    void OnSubscriptionCredit(CreditHeader header, string connectionHandle)
    {
    }

    /// <summary>Every result and every failure received, before it is paired with its request.</summary>
    void OnAnswerReceived(IEnvelopeHeader header, string connectionHandle)
    {
    }

    /// <summary>A failure that answers no call waiting; <c>true</c> when the side took it.</summary>
    bool OnUnpairedFailure(Envelope envelope, string connectionHandle)
    {
        return false;
    }

    /// <summary>What went wrong that no call waits on, with its connection; none for what belongs to no connection's step.</summary>
    void Report(Exception reason, string? connectionHandle);

    /// <summary>
    /// Hands <paramref name="message"/> over to the transport, for a connection — an envelope's bytes,
    /// and the credential its transport carries beside them, a call's presenting
    /// <see cref="CredentialScheme.Elsewhere"/>: at once, without blocking; the task settles once the
    /// transport sent them, or could not.
    /// </summary>
    Task Send(TransportMessage message, string connectionHandle);

    /// <summary>The session of a connection, which its next answer announces when it changed.</summary>
    SessionToken? SessionTokenOf(string connectionHandle)
    {
        return null;
    }

    /// <summary>
    /// The credential schemes the side takes, in the order of their numbers: a request presenting
    /// another is refused CREDENTIAL_UNSUPPORTED, its detail naming these. None is always taken, and
    /// <see cref="CredentialScheme.Opaque"/> by every side.
    /// </summary>
    IReadOnlyList<CredentialScheme> CredentialSchemes
    {
        get
        {
            return [CredentialScheme.Opaque];
        }
    }

    /// <summary>
    /// The token of a connection's session as the side knows it — a server's, the one its answers
    /// announce; a client's, the one it learned — which a call of the side's own presenting
    /// <see cref="Credential.Opaque()"/> presents, and which the side's own resolution holds a
    /// request presenting none or <see cref="CredentialScheme.Opaque"/> to.
    /// </summary>
    SessionToken? KnownSessionTokenOf(string connectionHandle)
    {
        return SessionTokenOf(connectionHandle);
    }

    /// <summary>
    /// The call's session a request's credential resolves to, asked once per request of a scheme the
    /// side takes, between holding its call id and its admission, with the call's signal, which a
    /// cancel or its connection closing cancels (spec 9.2, step 6). None, for a request presenting
    /// none, runs it in none; for one presenting a credential, says that credential does not hold,
    /// and it is refused SESSION_REQUIRED. One that throws or faults fails it, PROCEDURE_FAILED, and
    /// is reported. It may wait, never for a request presenting none or
    /// <see cref="CredentialScheme.Opaque"/>, which resolves in the turn it came. By default, those
    /// resolve against <see cref="KnownSessionTokenOf"/>, to a session without data.
    /// </summary>
    ValueTask<CallSession?> SessionOf(SessionRequest request, CancellationToken signal)
    {
        ArgumentNullException.ThrowIfNull(request);

        return ValueTask.FromResult(CallSession.ConnectionSessionOf(
            request.Header.Credential,
            (KnownSessionTokenOf(request.ConnectionHandle), null)));
    }

    /// <summary>
    /// What <see cref="SessionOf"/> resolves to, and why a credential that does not hold does not
    /// (spec 13.12): by default, <c>session</c>, as an OPAQUE does not hold.
    /// </summary>
    ValueTask<CredentialResolution> ResolutionOf(SessionRequest request, CancellationToken signal)
    {
        return ResolutionOfSession(SessionOf(request, signal));
    }

    /// <summary>
    /// A session a side's own resolution resolves to, as <see cref="ResolutionOf"/> gives it: a
    /// credential that does not hold, by <c>session</c>; settled in the turn it settled, so one that
    /// settled at once has.
    /// </summary>
    static async ValueTask<CredentialResolution> ResolutionOfSession(ValueTask<CallSession?> resolving)
    {
        return new CredentialResolution(await resolving, CredentialResolution.SessionReason);
    }

    /// <summary>
    /// Whether anyone hears <see cref="TellAccessRefused"/>: a refusal's record is built only while
    /// one does (spec 13.12). Nobody does by default, as on a client's router, which tells none.
    /// </summary>
    bool TellsAccessRefusals
    {
        get
        {
            return false;
        }
    }

    /// <summary>An access refused, as its refusal is answered, while <see cref="TellsAccessRefusals"/>.</summary>
    void TellAccessRefused(AccessRefusal refusal)
    {
    }

    /// <summary>
    /// What a request presented for a credential's session, resolved while its call is still its own,
    /// never once it ended: the side brings it to the session it keeps for that identifier on the
    /// connection, which takes the later of the two ends and its data from one of them (spec 13.10),
    /// and gives the session the call runs in. As it came by default.
    /// </summary>
    CallSession OnResolved(Presented presented, string connectionHandle)
    {
        return presented.Session;
    }

    /// <summary>
    /// Whether anyone hears <see cref="Trace"/>: an envelope is redacted and traced only while one
    /// does, so it costs one check while nobody does. Nobody does by default.
    /// </summary>
    bool IsTracing
    {
        get
        {
            return false;
        }
    }

    /// <summary>
    /// Whether a connection is open, as a request of the side's own asks it once the request
    /// started: one that is not fails as one that closes does. Every one is by default.
    /// </summary>
    bool IsOpen(string connectionHandle)
    {
        return true;
    }

    /// <summary>Each envelope, out or in, its credential's scheme alone in place of its credential, while <see cref="IsTracing"/>.</summary>
    void Trace(DebugDirection direction, TracedEnvelope envelope)
    {
    }
}
