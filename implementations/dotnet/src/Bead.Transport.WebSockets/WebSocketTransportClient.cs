using System.Globalization;
using System.Net;
using System.Net.Security;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;

namespace Bead.Transport.WebSockets;

/// <summary>How a WebSocket transport client holds its connection.</summary>
public sealed record WebSocketTransportClientOptions
{
    /// <summary>
    /// The largest message it reads, in bytes, the spec's <c>maximumMessageBytes</c>, the TypeScript
    /// side's too: the head of a frame that announces a length taking its message past it fails its
    /// connection with 1009, at its head (spec 15.3). An envelope's limit by default. A whole number
    /// from 64, spec 12.2's smallest envelope, or from its router's envelope limit under a
    /// <c>WebSocketClient</c>, to 1,073,741,823; any other is an <see cref="ArgumentException"/> as
    /// the client is built.
    /// </summary>
    public int? MaximumMessageBytes { get; init; }

    /// <summary>
    /// The frames a message takes at most, the spec's <c>maximumMessageFrames</c>: 16,384 by
    /// default, and never without end (spec 15.3). The head of the frame past them, an empty one
    /// counting, fails its connection with 1008, as the TypeScript side's <c>maxFragments</c> does.
    /// A whole number above 0; any other is an <see cref="ArgumentOutOfRangeException"/> as the
    /// client is built.
    /// </summary>
    public int MaximumMessageFrames { get; init; } = FrameMeter.MaximumMessageFrames;

    /// <summary>
    /// How long the connection may stay silent before it is pinged, and how long its pong may take:
    /// a server gone without a word ends in a close rather than never (spec 15.3). From 1 to 2³¹ − 1 milliseconds, rounded to the
    /// nearest whole one, or <see cref="Timeout.InfiniteTimeSpan"/> for none; the transport refuses
    /// any other, zero among them, with an <see cref="ArgumentOutOfRangeException"/> as it is built.
    /// The platform's, on the real clock.
    /// </summary>
    public TimeSpan Heartbeat { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>
    /// How long a close handshake may take: a server that never answers is dropped after it. From 1
    /// to 2³¹ − 1 milliseconds, rounded to the nearest whole one, or
    /// <see cref="Timeout.InfiniteTimeSpan"/> to wait without end; the transport refuses any other,
    /// zero among them, with an <see cref="ArgumentOutOfRangeException"/> as it is built. It bounds
    /// the platform's close, on its platform's clock.
    /// </summary>
    public TimeSpan CloseTimeout { get; init; } = TimeSpan.FromSeconds(5);

    /// <summary>
    /// What the stack built on it runs on, a connect's timeout and a reconnection's waits among
    /// them; the system's clock when none.
    /// </summary>
    public TimeProvider? Clock { get; init; }

    /// <summary>The platform's clock its own bounds of a platform run on: <c>TimeProvider.System</c> unless a test replaces it.</summary>
    internal TimeProvider? Platform { get; init; }

    /// <summary>
    /// What sends its opening handshakes, one of its own when none, which races the address families
    /// of a name (RFC 8305), connects a host on the loopback to the loopback itself, through no
    /// proxy, a localhost name asking no resolver (spec 13.4), and follows no redirect. One given
    /// keeps its own behaviour, its connect and its proxy among it, so a localhost name is judged by
    /// the name alone, wherever its resolver sends it; it is held by the client and never disposed by
    /// it, and follows no redirect: an <see cref="HttpClientHandler"/>
    /// or a <see cref="SocketsHttpHandler"/>, innermost of the <see cref="DelegatingHandler"/>s
    /// given, whose <c>AllowAutoRedirect</c> is true is refused as the client is built, an
    /// <see cref="ArgumentException"/>. The tests' way to open a socket from an address and a port
    /// of their own, as the TypeScript side's tests give their <c>WebSocket</c>, and the way to the
    /// platform's own TLS: one given keeps its own, and a <see cref="Tls"/> beside it is refused as
    /// the client is built.
    /// </summary>
    public HttpMessageHandler? Handler { get; init; }

    /// <summary>
    /// Its TLS (spec 15.39): the authorities it judges its server by, in place of the platform's
    /// roots, and the certificate it presents with its key where its server asks for one at the
    /// handshake. Held in the clear, and used on a connect over <c>wss</c> alone, through a handler
    /// of its own, disposed with the client. Refused as the client is built, an
    /// <see cref="ArgumentException"/>, beside a <see cref="Handler"/>, which keeps a TLS of its
    /// own, and as <see cref="TlsOptions"/> says. A handshake its server refuses fails the connect,
    /// the platform's error its cause, under TLS 1.3 even once its upgrade was written. None when
    /// none.
    /// </summary>
    public TlsOptions? Tls { get; init; }
}

/// <summary>
/// Where a client connects — <c>ws://host:port/pathname</c>, or <c>wss://</c> when secured — what
/// it offers there, and how long it waits.
/// </summary>
public sealed record WebSocketTransportClientConnectOptions
{
    /// <summary>The server's host.</summary>
    public required string Host { get; init; }

    /// <summary>
    /// The server's port, a whole number from 0 to 65,535; another is an
    /// <see cref="ArgumentOutOfRangeException"/> at its connect, before anything moves.
    /// </summary>
    public required int Port { get; init; }

    /// <summary>Whether the connection is over TLS.</summary>
    public bool Secured { get; init; }

    /// <summary>
    /// The path the server answers on, written as spec 15.40 writes it: the URL Standard's
    /// <c>pathname</c> setter, <c>|</c> as <c>%7C</c>; <c>/</c> by default. One whose written path
    /// holds <c>%00</c> is a <see cref="ConnectException"/> at its connect, before anything moves.
    /// </summary>
    public string Pathname { get; init; } = "/";

    /// <summary>The subprotocols offered in the handshake; none when not given.</summary>
    public IReadOnlyList<string>? Protocols { get; init; }

    /// <summary>
    /// How long the connect may take before it throws a <see cref="TimeoutException"/>: 30 seconds
    /// unless told, from 1 to <see cref="Clocks.LongestTimer"/> milliseconds, rounded to the nearest
    /// whole one, or <see cref="System.Threading.Timeout.InfiniteTimeSpan"/>, which never times out;
    /// zero is refused.
    /// </summary>
    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>
    /// The credential its upgrade carries, written as given in its <c>Authorization</c> (spec 15.2),
    /// which its server hands beside every envelope of the connection, a call presenting
    /// <see cref="CredentialScheme.Elsewhere"/> standing for it; none when not given, and an empty one
    /// is none. Visible ASCII, spaces and tabs, none first or last (RFC 9110 §5.5), over <c>wss</c>
    /// or to a host on the loopback (spec 13.4): any other, or one given beside
    /// <see cref="CredentialProvider"/>, is an <see cref="ArgumentException"/> as the connect is
    /// asked, nothing changed. A reconnection writes it again: a credential that renews is given by
    /// <see cref="CredentialProvider"/>.
    /// </summary>
    public string? Credential { get; init; }

    /// <summary>
    /// What hands the credential its upgrade carries, as <see cref="Credential"/> is written, called
    /// at each attempt — the connect's, and each of a reconnection's — before its upgrade goes, with
    /// the call's token, as SignalR's <c>AccessTokenProvider</c> is: a renewed credential reaches
    /// the next connection. What it throws fails that attempt, its cause; a value that is no field
    /// value fails it with an <see cref="ArgumentException"/>, which a reconnection does not try
    /// again. Held to the rules of <see cref="Credential"/> as the connect is asked.
    /// One call is pending per provider identity. Attempts are sequential: another attempt using the
    /// same provider waits for its earlier call to settle, then calls anew; another provider asks at once.
    /// Its token is cancelled once the attempt ends, opened or not.
    /// Cancellation, timeout and disposal bound each wait; provider callbacks run outside its ending.
    /// The provider's own cancellation is its failure while the attempt's token stays live.
    /// </summary>
    public Func<CancellationToken, ValueTask<string>>? CredentialProvider { get; init; }

    /// <summary>
    /// What gives the connect up: one cancelled already refuses it before anything moves, one
    /// cancelled after ends it Closed, each an <see cref="OperationCanceledException"/>. Its own
    /// connect's alone: a reconnection replays the rest of these options, never this token.
    /// </summary>
    public CancellationToken CancellationToken { get; init; }

    // every member as the compiler writes it, but its credential and its provider, of which whether one is set
    private bool PrintMembers(StringBuilder builder)
    {
        // ! a credential reaches no log, no exception's message and no debugger
        builder.Append(CultureInfo.InvariantCulture, $"Host = {Host}, Port = {Port}, Secured = {Secured}, Pathname = {Pathname}, Protocols = {Protocols}, Timeout = {Timeout}, Credential = {(Credential is null ? "none" : "set")}, CredentialProvider = {(CredentialProvider is null ? "none" : "set")}, CancellationToken = {CancellationToken}");

        return true;
    }
}

/// <summary>
/// A transport client over one WebSocket connection: one envelope per binary message, what goes out
/// in order, one message at a time, and the connection pinged once silent for
/// <see cref="WebSocketTransportClientOptions.Heartbeat"/>. It goes from
/// <see cref="ReadyState.Uninitialized"/> through Connecting and Open to Closing and Closed, and
/// connects again once Closed — or reconnects, with the options of its last connect.
/// </summary>
public sealed class WebSocketTransportClient : IClientTransport
{
    // constants

    // what sends the opening handshake of every client given neither a handler, a TLS nor a test's
    // platform clock: a handler with no cookie, credential or certificate of its own, as a
    // ClientWebSocket builds it, which follows the platform's proxy for a host off the machine and
    // none for one on the loopback, and races a name's families, as RFC 8305 asks, where the
    // platform's tries each address in turn and waits out a family's refusal, two seconds on
    // Windows, connecting a localhost name to the loopback itself (spec 13.4). A client under its
    // own TLS, or on a test's platform clock, sends its handshakes through a handler of these
    // settings, and of its TLS and its clock.
    // ! It follows no redirect (spec 15.6): a 3xx answered to the upgrade fails the connect, its
    // status named, as a page's WebSocket fails; followed, it would carry the upgrade where its
    // credential and its security were never judged
    private static readonly HttpMessageInvoker Racing = new(new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        ConnectCallback = HappyEyeballs.ConnectCallback,
        PooledConnectionLifetime = TimeSpan.Zero,
        Proxy = LoopbackBypassProxy.Instance,
        UseCookies = false,
    });

    private readonly WebSocketTransportClientOptions _options;
    // * the platform's clock its own bounds of a platform run on, its close timeout and its race
    private readonly TimeProvider _platform;
    private readonly TimeProvider _clock;
    // what sends its handshakes through the handler it was given, which it never disposes
    private readonly HttpMessageInvoker? _handed;
    // what sends them under its own TLS or a test's platform clock, built as a connect needs it and
    // let go of at its dispose, with what that TLS holds, its key among it
    private HttpMessageInvoker? _own;
    private TlsCredentials? _ownTls;
    // what every move from one state to another decides by
    private readonly Lock _gate = new();
    private volatile ReadyState _readyState = ReadyState.Uninitialized;
    // the options of the last connect its guard let through, which a reconnection connects with
    private WebSocketTransportClientConnectOptions? _lastConnectOptions;
    // the target its last connect read from those options, which it is judged secure by
    private ConnectTarget? _lastConnectTarget;
    // the socket of a connect under way, taken before anything is awaited: a dispose aborts it
    private ClientWebSocket? _connecting;
    // what ends a connect when its client is disposed
    private CancellationTokenSource? _connectDisposed;
    // one call per provider identity; an earlier attempt's outcome serves none after it
    private readonly Dictionary<Func<CancellationToken, ValueTask<string>>, Task<string>> _credentialPending = new(ReferenceEqualityComparer.Instance);
    // the open connection; a connection this side dropped is none, and its end tells nothing
    private volatile WebSocketConnection? _connection;
    // the credential the upgrade of a connection carried, which it carries alone; none for one whose
    // upgrade carried none
    private (WebSocketConnection Connection, string Credential)? _carried;
    // the close handshake under way on the open connection, told whether a drop let it go, with the
    // close it asked for; whichever end comes first takes it, its own or a drop
    private (WebSocketConnection Connection, TaskCompletionSource<bool> Closed, bool IsClean)? _disconnecting;
    private Action? _reconnect;
    // * paused whole by its router, a pause outlasting its connection; under the lock (spec 15.12)
    private bool _isPaused;
    // how its events are told: what a listener throws is reported through Error
    private readonly ListenerGuard _listeners;
    // * its dispose, final: a connect or a reconnect after it refused (spec 15.15)
    private readonly TransportClientLife _life = new();

    /// <summary>
    /// A transport client, not yet connected, its heartbeat and close timeout held: one no timer
    /// holds is an <see cref="ArgumentOutOfRangeException"/>. A handler given that would follow a
    /// redirect is an <see cref="ArgumentException"/> naming <c>AllowAutoRedirect</c>; a
    /// <see cref="WebSocketTransportClientOptions.Tls"/> beside a handler, or one its rules refuse,
    /// an <see cref="ArgumentException"/> too (spec 15.39), as a message bound off its range is
    /// (spec 15.3).
    /// </summary>
    public WebSocketTransportClient(WebSocketTransportClientOptions? options = null)
    {
        var given = options ?? new WebSocketTransportClientOptions();

        HttpRedirects.AssertHandler(given.Handler, nameof(options));
        WebSocketConnection.AssertMessageBytes(given.MaximumMessageBytes ?? LimitDefaults.MaximumEnvelopeBytes, WebSocketConnection.MessageBytesFloor);
        ServerBounds.AssertCount((nameof(WebSocketTransportClientOptions.MaximumMessageFrames), given.MaximumMessageFrames));

        if (given.Handler is not null && Bead.Tls.IsGiven(given.Tls))
        {
            throw new ArgumentException("tls is refused beside a Handler, which keeps a TLS of its own", nameof(options));
        }

        _options = given with
        {
            Tls = Bead.Tls.Assert(given.Tls, nameof(options)),
            Heartbeat = WebSocketConnection.AssertHeartbeat(given.Heartbeat, nameof(WebSocketTransportClientOptions.Heartbeat)),
            CloseTimeout = WebSocketConnection.AssertCloseTimeout(given.CloseTimeout, nameof(WebSocketTransportClientOptions.CloseTimeout)),
        };
#pragma warning disable RS0030 // the platform's clock, read where the stack starts and held there
        _platform = _options.Platform ?? TimeProvider.System;
#pragma warning restore RS0030
        _clock = _options.Clock ?? _platform;
        _handed = _options.Handler is { } handler ? new HttpMessageInvoker(handler, disposeHandler: false) : null;
        _listeners = new ListenerGuard((reason, _) =>
        {
            ListenerGuard.TellError(Error, reason);
        });
    }

    /// <inheritdoc/>
    public event Action<TransportMessage>? Message;

    /// <summary>
    /// The connection closed: clean when this side's close was told so, as the TypeScript side's
    /// <c>disconnect</c> says it was told, never when the server or the network closed it; quick
    /// when this side's close was told so, dropping it without a handshake. A connection a
    /// reconnection replaces tells none. A disconnect a dispose cuts short tells its close once,
    /// as it asked, before the dispose settles. A drop tells none.
    /// </summary>
    public event Action<bool, bool>? Close;

    /// <summary>
    /// What this side failed its open connection for of its own, once, as it ends, before its
    /// unclean close (spec 15.1): a protocol error, the <see cref="WebSocketException"/> its socket
    /// threw, or one of its meter's, a frame head RFC 6455 forbids, 1002, a
    /// <see cref="WebSocketException"/> too; or a message past
    /// <see cref="WebSocketTransportClientOptions.MaximumMessageBytes"/>, an
    /// <see cref="InvalidDataException"/>, "the connection is closed with 1009: a message past its
    /// maximumMessageBytes, N bytes", or past
    /// <see cref="WebSocketTransportClientOptions.MaximumMessageFrames"/>, 1008, likewise; a listener that throws keeps the close told. A server gone
    /// without its closing handshake, the heartbeat's drop and this side's own abort past its close
    /// timeout tell their close alone. And what a listener of its messages, its close or its
    /// reconnection threw, the client going on as if it returned.
    /// </summary>
    public event Action<Exception>? Error;

    /// <summary>
    /// A reconnection starts: what was sent on the connection it replaces will not be answered
    /// there, and an open one it replaces tells no close, so this is the one sign of it. Each
    /// listener is told within its guard, its throw reported through <see cref="Error"/>, and the
    /// reconnection goes on. Reached through <see cref="IRouterClientTransport"/>:
    /// <see cref="Reconnect"/> names the method here.
    /// </summary>
    event Action? IRouterClientTransport.Reconnect
    {
        add
        {
            lock (_gate)
            {
                _reconnect += value;
            }
        }

        remove
        {
            lock (_gate)
            {
                _reconnect -= value;
            }
        }
    }

    /// <summary>
    /// Each connect that opened, as it opens: the tests' way to act right after one, as the
    /// TypeScript side's tests replace <c>connect</c>.
    /// </summary>
    internal event Action? Opened;

    /// <summary>
    /// The largest message its connections read: the option given, or a router's largest envelope
    /// by default, which a transport built alone takes, its router unknown to it.
    /// </summary>
    internal int MaximumMessageBytes
    {
        get
        {
            return _options.MaximumMessageBytes ?? LimitDefaults.MaximumEnvelopeBytes;
        }
    }

    /// <summary>
    /// The close timeout its connections are built with: the option given, rounded to the nearest
    /// whole millisecond, or <see cref="Timeout.InfiniteTimeSpan"/> to wait on the server without end.
    /// </summary>
    internal TimeSpan CloseTimeout
    {
        get
        {
            return _options.CloseTimeout;
        }
    }

    /// <summary>Where it is in its life: Uninitialized until its first connect.</summary>
    public ReadyState ReadyState
    {
        get
        {
            return _readyState;
        }
    }

    /// <summary>What the stack built on it runs on: the clock its options gave, the system's when none.</summary>
    public TimeProvider Clock
    {
        get
        {
            return _clock;
        }
    }

    /// <summary>
    /// Connects to the server; settles once the connection is open. Refused with an
    /// <see cref="ObjectDisposedException"/> once disposed, its state kept, before anything else
    /// (spec 15.15); then with an <see cref="ArgumentOutOfRangeException"/> for a timeout
    /// <see cref="WebSocketTransportClientConnectOptions.Timeout"/> does not take, zero among them,
    /// then for a port outside 0 to 65,535; with a <see cref="ConnectException"/> for a host the URL
    /// Standard's host parser fails on or .NET's <see cref="Uri"/> cannot hold, in words that name
    /// nothing of it (spec 13.4), then for a pathname whose written path holds <c>%00</c> (spec
    /// 15.40); then with an <see cref="ArgumentException"/> for a credential
    /// <see cref="WebSocketTransportClientConnectOptions.Credential"/> does not take, judged on the
    /// host it read; before any socket opens, each of which leaves the state, its security, and the
    /// target a reconnection replays, as they were; with an <see cref="InvalidOperationException"/> unless
    /// Uninitialized or Closed; and with an <see cref="OperationCanceledException"/>, nothing
    /// changed, when its token is cancelled already. Then it throws a <see cref="TimeoutException"/> past its timeout, an
    /// <see cref="OperationCanceledException"/> once its token is cancelled, and the
    /// <see cref="WebSocketException"/> its socket throws, a dispose under way included, ending
    /// Closed.
    /// </summary>
    public Task Connect(WebSocketTransportClientConnectOptions options)
    {
        // none refused where the connect refuses it, in its task
        return Connecting(options, (options?.CancellationToken ?? CancellationToken.None, false));
    }

    /// <summary>
    /// Whether it carries <paramref name="credential"/> beside an envelope (spec 15.2): only the
    /// bytes the upgrade of its open connection carried, compared in constant time, time telling at
    /// most their length; none before its first connect, nor once its connection is gone. A call
    /// presenting <see cref="CredentialScheme.Elsewhere"/> with any other fails before it goes.
    /// </summary>
    public bool Carries(string credential)
    {
        ArgumentNullException.ThrowIfNull(credential);

        (WebSocketConnection Connection, string Credential)? carried;
        WebSocketConnection? connection;

        lock (_gate)
        {
            carried = _carried;
            connection = _connection;
        }

        // ! a visible field alone: ASCII's encoder writes any other character as '?', which would
        // equal a '?' carried
        if (carried is not { } held || held.Connection != connection || !HostsAndOrigins.IsVisibleField(credential))
        {
            return false;
        }

        return CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(held.Credential), Encoding.ASCII.GetBytes(credential));
    }

    /// <summary>
    /// Whether it is secure, judged from the options of its last connect, never from what its host
    /// resolves to (spec 13.4): <c>wss</c>, or a host on the loopback. None before its first connect.
    /// </summary>
    public bool IsSecure
    {
        get
        {
            lock (_gate)
            {
                return _lastConnectOptions is { } given && _lastConnectTarget is { } target && (given.Secured || target.IsLoopback);
            }
        }
    }

    /// <summary>
    /// Pauses it whole (spec 15.12): its socket read no more, a message partway read to its end and
    /// held, one at most, so TCP's window paces its server (RFC 9293 §3.8.6); a pause outlasts its
    /// connection, until a resume, and one this side closes reads on to its peer's Close.
    /// </summary>
    public void Pause()
    {
        WebSocketConnection? connection;

        // ! its own lock, never held as it delivers, then the connection's
        lock (_gate)
        {
            _isPaused = true;
            connection = _connection;
        }

        connection?.Pause();
    }

    /// <summary>
    /// Resumes it: what it held delivered, then each message as it comes, from its read's own step.
    /// </summary>
    public void Resume()
    {
        WebSocketConnection? connection;

        lock (_gate)
        {
            _isPaused = false;
            connection = _connection;
        }

        connection?.Resume();
    }

    /// <summary>
    /// Hands the bytes of <paramref name="message"/> to the connection, as binary; refused unless
    /// Open, before its open with a <see cref="ReadyStateException"/>, once its state is a close's
    /// with a <see cref="DisconnectException"/> (debugging 9.7), as the TypeScript side's is. Its
    /// credential is not sent beside it: the connection carries its upgrade's alone, as its router
    /// fails before it goes a call presenting another.
    /// </summary>
    public Task Send(TransportMessage message)
    {
        WebSocketConnection? connection;
        ReadyState readyState;

        lock (_gate)
        {
            connection = _connection;
            readyState = _readyState;
        }

        return readyState == ReadyState.Open && connection is not null
            ? connection.Send(message.Bytes)
            : Task.FromException(NotOpen.Of(readyState));
    }

    /// <summary>
    /// Closes the connection and raises its close, which says it was clean as
    /// <see cref="TransportClientDisconnectOptions.IsClean"/> does: with 1000, settling once the server
    /// answered or its close timeout passed; or, <see cref="TransportClientDisconnectOptions.IsQuick"/>,
    /// at once, the socket dropped, its close going out going away, 1001, unwaited. Refused with a
    /// <see cref="ReadyStateException"/> unless Open, as the TypeScript side's ReadyStateError. What
    /// its socket throws as it is dropped past the close timeout is raised as its error, and its
    /// close is unclean (spec 15.1). A dispose meanwhile drops the socket and raises this close
    /// itself, once, before it settles. It ends Closed.
    /// </summary>
    public async Task CloseConnection(TransportClientDisconnectOptions? options = null)
    {
        var isClean = options?.IsClean ?? true;
        var isQuick = options?.IsQuick ?? false;
        var closed = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        WebSocketConnection connection;

        lock (_gate)
        {
            if (_readyState != ReadyState.Open || _connection is null)
            {
                throw new ReadyStateException(_readyState, ReadyState.Open);
            }

            _readyState = ReadyState.Closing;
            connection = _connection;

            // a connection dropped tells nothing of its end: this close tells it
            if (isQuick)
            {
                _connection = null;
            }
            else
            {
                _disconnecting = (connection, closed, isClean);
            }
        }

        var isDropped = false;

        if (isQuick)
        {
            Release(connection);
        }
        else
        {
            // its end settles it, which the close timeout bounds, unless a dispose settles it first
            _ = connection.Close(WebSocketCloseStatus.NormalClosure);
            isDropped = await closed.Task;
        }

        lock (_gate)
        {
            _readyState = ReadyState.Closed;
        }

        // a drop let the socket go meanwhile, without a handshake: it tells no close, and a dispose
        // tells it
        if (isDropped)
        {
            return;
        }

        // * what its socket threw as it was dropped, its server never answering within its close
        // timeout, is the connection's error, and its close is unclean (spec 15.1)
        if (connection.AbortFailure is { } failure)
        {
            ListenerGuard.TellError(Error, failure);
            _listeners.Tell(Close, (false, isQuick));

            return;
        }

        _listeners.Tell(Close, (isClean, isQuick));
    }

    /// <summary>
    /// Connects again with the options of the last connect its guard let through, replacing an open
    /// connection without a close, and raises <see cref="IRouterClientTransport.Reconnect"/> as it
    /// starts. The first attempt goes at once, each next one after its
    /// <see cref="TransportClientReconnectOptions.Delay"/>. Attempts that run out end Closed without a
    /// close, with a <see cref="ReconnectException"/>; a cancel stops them with an
    /// <see cref="OperationCanceledException"/>, ending Closed, and one after a success disconnects,
    /// which raises a close. A reconnection under way, never connected, connecting or closing is an
    /// <see cref="InvalidOperationException"/>, and so is a delay that throws, ending Closed; a fixed
    /// delay out of bounds is an <see cref="ArgumentOutOfRangeException"/> as it is called, after
    /// those and before the token; a misuse, such a delay or a token cancelled already leaves the
    /// state as it was. What its tap throws passes through. Refused with an
    /// <see cref="ObjectDisposedException"/> once disposed, before anything else, no reconnect
    /// raised; its dispose cancels it, as its token does (spec 15.15).
    /// </summary>
    public Task Reconnect(TransportClientReconnectOptions? options = null)
    {
        return _life.Reconnect(options, Reconnecting);
    }

    /// <summary>
    /// Closes an open connection cleanly as <see cref="CloseConnection"/> does, its close raised;
    /// otherwise drops the socket — a connect under way fails, a close still waiting on its server is
    /// cut short, its close raised once, as it asked, before the dispose settles — and lets go of its
    /// own TLS. It is final (spec 15.15): a reconnection under way is cancelled first, as its token
    /// does, ending Closed with an <see cref="OperationCanceledException"/>; a connect or a reconnect
    /// after it is refused with an <see cref="ObjectDisposedException"/>; a later dispose settles
    /// with the first. It ends Closed once it settles, whatever its state before it, one never
    /// connected among them.
    /// </summary>
    public ValueTask DisposeAsync()
    {
        return new ValueTask(_life.Dispose(Disposing));
    }

    // a reconnection, its token joined to its dispose
    private async Task Reconnecting(TransportClientReconnectOptions reconnect)
    {
        var token = reconnect.CancellationToken;
        WebSocketTransportClientConnectOptions target;
        WebSocketConnection? replaced;
        Action? starting;

        lock (_gate)
        {
            if (_readyState == ReadyState.Reconnecting)
            {
                throw new InvalidOperationException("the transport client is already reconnecting");
            }

            if (_lastConnectOptions is null)
            {
                throw new InvalidOperationException("the transport client was never connected");
            }

            if (_readyState is ReadyState.Connecting or ReadyState.Closing)
            {
                throw new InvalidOperationException($"the transport client cannot reconnect while {NameOf(_readyState)}");
            }

            // * a fixed delay held as it is called, after the state's guards and before its token,
            // so a refused one moves nothing (spec 1.4)
            TransportReconnection.Held(reconnect);

            // before the drop below, so a token cancelled already leaves an open connection alone
            if (token.IsCancellationRequested)
            {
                throw new OperationCanceledException(TransportReconnection.Cancelled, token);
            }

            // taken out as the state turns to reconnecting, so its end, however soon, tells nothing
            target = _lastConnectOptions;
            replaced = _connection;
            _connection = null;
            _readyState = ReadyState.Reconnecting;
            starting = _reconnect;
        }

        try
        {
            // each listener within its guard, its throw reported through Error; the connection
            // replaced goes whatever a listener of Error does
            try
            {
                _listeners.Tell(starting);
            }
            finally
            {
                if (replaced is not null)
                {
                    Release(replaced);
                }
            }

            await TransportReconnection.Attempting(
                (token) =>
                {
                    return Connecting(target, (token, true));
                },
                (reconnect, _clock));

            // the last attempt opened as the token was cancelled: what it opened goes with it
            if (token.IsCancellationRequested)
            {
                try
                {
                    await CloseConnection();
                }
                catch (ReadyStateException)
                {
                    // closed meanwhile: there is nothing left to close
                }

                throw new OperationCanceledException(TransportReconnection.Cancelled, token);
            }
        }
        catch
        {
            lock (_gate)
            {
                _readyState = ReadyState.Closed;
            }

            throw;
        }
    }

    // its dispose's own part, its reconnection cancelled: an open connection closed cleanly, then
    // the socket dropped and its own TLS let go of, the close of a disconnect it cut short told
    private async Task Disposing()
    {
        try
        {
            var wasOpen = _readyState == ReadyState.Open;

            if (wasOpen)
            {
                try
                {
                    await CloseConnection();
                }
                catch (ReadyStateException)
                {
                    // closed or replaced meanwhile: what is left is dropped below
                }
            }

            var dropped = Dropping();

            HttpMessageInvoker? own;
            TlsCredentials? tls;

            lock (_gate)
            {
                // ! closed before the close of a disconnect cut short is told below
                _readyState = ReadyState.Closed;

                // * its own TLS let go of, for good: no connect builds it anew
                own = _own;
                tls = _ownTls;
                _own = null;
                _ownTls = null;
            }

            try
            {
                own?.Dispose();
                tls?.Dispose();
            }
            finally
            {
                // * a disconnect still waiting on its server, cut short: its close told once, as it
                // asked, before the disconnect settles and before the dispose does
                if (dropped is { } disconnecting)
                {
                    _listeners.Tell(Close, (disconnecting.IsClean, false));
                    disconnecting.Closed.TrySetResult(true);
                }
            }
        }
        finally
        {
            lock (_gate)
            {
                _readyState = ReadyState.Closed;
            }
        }
    }

    // what sends a handshake: the handler given, its own under its TLS or a test's platform clock,
    // or what every client shares
    // ! ClientWebSocket's ClientCertificates and RemoteCertificateValidationCallback are never set:
    // each throws beside an invoker
    private HttpMessageInvoker InvokerOf()
    {
        if (_handed is not null)
        {
            return _handed;
        }

        // * what every client shares races on the platform's clock, never on a test's
        if (_options.Tls is null && _options.Platform is null)
        {
            return Racing;
        }

        lock (_gate)
        {
            if (_own is null)
            {
                // ! none built anew once disposed: nothing would let go of it
                if (_life.IsDisposed)
                {
                    throw TransportClientLife.Disposed();
                }

                _ownTls = _options.Tls is { } given ? Bead.Tls.CredentialsOf(given) : null;
                _own = new HttpMessageInvoker(new SocketsHttpHandler
                {
                    AllowAutoRedirect = false,
                    ConnectCallback = HappyEyeballs.ConnectCallbackOn(_platform),
                    PooledConnectionLifetime = TimeSpan.Zero,
                    Proxy = LoopbackBypassProxy.Instance,
                    SslOptions = _ownTls?.SslOptions() ?? new SslClientAuthenticationOptions(),
                    UseCookies = false,
                });
            }

            return _own;
        }
    }

    // the path a connect asks, as its pathname writes it (spec 15.40): one that holds %00 is a
    // ConnectException, before anything moves
    private static string PathOf(WebSocketTransportClientConnectOptions options)
    {
        return UrlPath.PathnameOf(options.Pathname) ?? throw new ConnectException(UrlPath.PathnameRefusalOf(options.Pathname));
    }

    // ws://host:port/pathname, or wss://, its host and its port the target it read and its path the
    // one its pathname writes
    private static Uri UriOf(WebSocketTransportClientConnectOptions options, (ConnectTarget Target, string Path) read)
    {
        // ! sent as written: a Uri that canonicalizes would decode %41 and rewrite %zz and dot segments
        return new Uri(string.Create(CultureInfo.InvariantCulture, $"{(options.Secured ? "wss" : "ws")}://{read.Target.Host}:{read.Target.Port}{read.Path}"), new UriCreationOptions { DangerousDisablePathAndQueryCanonicalization = true });
    }

    // what a refused upgrade is named by: its status, then its mark where it has one
    private static string RefusalOf(ClientWebSocket socket)
    {
        var mark = (socket.HttpResponseHeaders ?? new Dictionary<string, IEnumerable<string>>())
            .Where((field) =>
            {
                return string.Equals(field.Key, HostsAndOrigins.RefusalHeader, StringComparison.OrdinalIgnoreCase);
            })
            .SelectMany((field) =>
            {
                return field.Value;
            })
            .FirstOrDefault();

        return mark is null ? string.Create(CultureInfo.InvariantCulture, $"{(int)socket.HttpStatusCode}") : string.Create(CultureInfo.InvariantCulture, $"{(int)socket.HttpStatusCode} {mark}");
    }

    // whether its upgrade's answer carries a Sec-WebSocket-Extensions field
    private static bool NamesAnExtension(ClientWebSocket socket)
    {
        return (socket.HttpResponseHeaders ?? new Dictionary<string, IEnumerable<string>>())
            .Any((field) =>
            {
                return string.Equals(field.Key, "Sec-WebSocket-Extensions", StringComparison.OrdinalIgnoreCase);
            });
    }

    // whether its upgrade's answer names its subprotocol as the client takes it (spec 15.2): in
    // exactly one field line, equal to an offer byte for byte (RFC 6455 §4.1, §11.3.4); offered
    // none, in no field line at all, an empty one included
    private static bool TakesItsSubprotocol(ClientWebSocket socket, IReadOnlyList<string>? offered)
    {
        var lines = (socket.HttpResponseHeaders ?? new Dictionary<string, IEnumerable<string>>())
            .Where((field) =>
            {
                return string.Equals(field.Key, "Sec-WebSocket-Protocol", StringComparison.OrdinalIgnoreCase);
            })
            .SelectMany((field) =>
            {
                return field.Value;
            })
            .ToList();

        if (offered is not { Count: > 0 })
        {
            return lines.Count == 0;
        }

        return lines.Count == 1 && offered.Contains(lines[0], StringComparer.Ordinal);
    }

    // a state as a message words it: "open", "closing"…
    private static string NameOf(ReadyState readyState)
    {
        return readyState.ToString().ToLowerInvariant();
    }

    // the credential a connect is given, refused before anything moves: one beside a provider, one a
    // field cannot carry as it is, and one its upgrade would carry off the machine in the clear, judged
    // on the target it read (spec 13.4), the upgrade being where it would cross
    private static void AssertCredential(WebSocketTransportClientConnectOptions options, ConnectTarget target)
    {
        if (options.Credential is not null && options.CredentialProvider is not null)
        {
            throw new ArgumentException("a connect takes a credential or a credential provider, not both", nameof(options));
        }

        if (options.Credential is { } credential)
        {
            AssertFieldValue(credential);
        }

        if ((options.Credential is not null || options.CredentialProvider is not null) && !(options.Secured || target.IsLoopback))
        {
            throw new ArgumentException(
                "a credential never crosses off the machine in the clear: connect over wss, or to a host on the loopback",
                nameof(options));
        }
    }

    // a credential its upgrade's Authorization can carry as it is (RFC 9110 §5.5): one with a space
    // or a tab first or last the server would read trimmed, another than the one a call presents
    private static void AssertFieldValue(string credential)
    {
        if (!HostsAndOrigins.IsVisibleField(credential))
        {
            throw new ArgumentException("a credential holds visible ASCII, spaces and tabs alone, none first or last", nameof(credential));
        }
    }

    // the credential an attempt's upgrade carries: the one given, or one pending provider call's
    // outcome within this attempt's bound; its failure as cause, none for an empty credential
    private async ValueTask<string?> CredentialOf(WebSocketTransportClientConnectOptions options, (CancellationToken Wait, CancellationToken Provider) tokens)
    {
        var credential = options.Credential;

        if (options.CredentialProvider is { } provider)
        {
            while (true)
            {
                tokens.Wait.ThrowIfCancellationRequested();
                Task<string> pending;
                TaskCompletionSource<string>? source = null;
                lock (_gate)
                {
                    if (_credentialPending.TryGetValue(provider, out var waiting) && !waiting.IsCompleted)
                    {
                        pending = waiting;
                    }
                    else
                    {
                        source = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
                        pending = source.Task;
                        _credentialPending[provider] = pending;
                        _ = pending.ContinueWith((completed) =>
                        {
                            _ = completed.Exception;
                            lock (_gate)
                            {
                                if (_credentialPending.TryGetValue(provider, out var held) && held == completed)
                                {
                                    _credentialPending.Remove(provider);
                                }
                            }
                        }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
                    }
                }

                // an abandoned call settles before another starts; its outcome serves nothing
                if (source is null)
                {
                    try
                    {
                        await pending.WaitAsync(tokens.Wait).ConfigureAwait(false);
                    }
                    catch (Exception) when (!tokens.Wait.IsCancellationRequested)
                    {
                        // its failure belongs to the attempt that gave it up
                    }
                    continue;
                }

                // the pending call is published before user code runs, outside the client's lock
                _ = Providing(source);

                async Task Providing(TaskCompletionSource<string> answer)
                {
                    try
                    {
                        // * asked outside its application's call that starts the connect, never within
                        // it (spec 15.2)
                        await Task.Yield();
                        answer.TrySetResult(await provider(tokens.Provider).ConfigureAwait(false));
                    }
                    catch (Exception reason)
                    {
                        answer.TrySetException(reason);
                    }
                }

                try
                {
                    credential = await pending.WaitAsync(tokens.Wait).ConfigureAwait(false);
                    tokens.Wait.ThrowIfCancellationRequested();
                }
                catch (Exception reason) when (!tokens.Wait.IsCancellationRequested)
                {
                    throw new WebSocketException(WebSocketError.Faulted, "the credential provider failed", reason);
                }
                break;
            }
        }

        if (credential is null)
        {
            return null;
        }

        AssertFieldValue(credential);

        return credential.Length == 0 ? null : credential;
    }

    // closes a connection this side let go of, without waiting on it: its close goes out going
    // away, 1001, where a browser's close() sends none, which this socket cannot; the server says it
    // was not clean either way, and the close timeout drops one that never answers
    private static void Release(WebSocketConnection connection)
    {
        _ = connection.Close(WebSocketCloseStatus.EndpointUnavailable);
    }

    // a connect, or a reconnection's attempt, which its guard alone tells apart: an attempt passes
    // only while the client reconnects, and leaves the state to its reconnection when it fails
    private async Task Connecting(WebSocketTransportClientConnectOptions given, (CancellationToken Token, bool IsAttempt) call)
    {
        // * refused once disposed, before anything moves, ahead of what else it refuses (spec 15.15)
        if (!call.IsAttempt)
        {
            _life.ThrowIfDisposed();
        }

        ArgumentNullException.ThrowIfNull(given);

        // * refused in spec 15.15's order, before anything moves: its timeout, its port and its host,
        // read once, its path, then its credential, judged on the target read
        var held = Clocks.AssertHeld(("a connect's timeout", nameof(WebSocketTransportClientConnectOptions.Timeout)), given.Timeout);
        var target = ConnectTarget.Of(given.Host, given.Port);
        var path = PathOf(given);

        AssertCredential(given, target);

        // held before anything moves or is kept, so a reconnection connects again with it held
        var options = given with
        {
            Timeout = held,

            // ! its own connect's, which its call carries: a reconnection replays the rest, never
            // a token a connect gave
            CancellationToken = CancellationToken.None,
        };
        var uri = UriOf(options, (target, path));
        var (token, isAttempt) = call;
        ClientWebSocket socket;
        CancellationTokenSource disposed;

        lock (_gate)
        {
            // ! a dispose since its first guard: what it would open, nothing would let go of
            if (!isAttempt && _life.IsDisposed)
            {
                throw TransportClientLife.Disposed();
            }

            if (isAttempt ? _readyState != ReadyState.Reconnecting : _readyState is not (ReadyState.Uninitialized or ReadyState.Closed))
            {
                throw new InvalidOperationException($"the transport client is already {NameOf(_readyState)}");
            }

            _lastConnectOptions = options;
            _lastConnectTarget = target;

            // honoured before anything moves, so one cancelled already leaves the state as it was
            token.ThrowIfCancellationRequested();

            if (!isAttempt)
            {
                _readyState = ReadyState.Connecting;
            }

            socket = _connecting = new ClientWebSocket();
            disposed = _connectDisposed = new CancellationTokenSource();
        }

        WebSocketConnection connection;
        var attempt = new CancellationTokenSource();

        // * its connection's read gate, which its upgrade's stream is read through (spec 15.12), and
        // its meter, which judges each frame at its head (spec 15.3): no budget, no rate
        var gate = new ReadGate
        {
            Meter = new FrameMeter(new FrameMeter.MeterOptions
            {
                MaximumMessageBytes = MaximumMessageBytes,
                MaximumMessageFrames = _options.MaximumMessageFrames,
                IsServer = false,
            }),
        };

        try
        {
            socket.Options.KeepAliveInterval = _options.Heartbeat;
            socket.Options.KeepAliveTimeout = _options.Heartbeat;

            // a refused upgrade's status and fields, read before the socket goes
            socket.Options.CollectHttpResponseDetails = true;

            foreach (var protocol in options.Protocols ?? [])
            {
                socket.Options.AddSubProtocol(protocol);
            }

            using var timeout = options.Timeout > TimeSpan.Zero ? new CancellationTokenSource(options.Timeout, _clock) : null;
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, timeout?.Token ?? CancellationToken.None, disposed.Token);

            // the provider's token, cancelled once its attempt is over, an open one's included
            string? credential;

            try
            {
                // * the source is asked once at a time, within this attempt's own cancellation bound
                credential = await CredentialOf(options, (linked.Token, attempt.Token));

                if (credential is not null)
                {
                    socket.Options.SetRequestHeader("Authorization", credential);
                }

                linked.Token.ThrowIfCancellationRequested();
                using var upgrading = gate.Upgrading(InvokerOf());
                var opening = socket.ConnectAsync(uri, upgrading, linked.Token);
                _ = opening.ContinueWith((completed) => { _ = completed.Exception; }, CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
                await opening.WaitAsync(linked.Token);
            }
            catch (OperationCanceledException reason) when (timeout is { IsCancellationRequested: true } && !token.IsCancellationRequested)
            {
                throw new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"timed out after {options.Timeout.TotalMilliseconds}ms"), reason);
            }
            catch (Exception reason) when (disposed.IsCancellationRequested)
            {
                // ! CancelAsync runs linked callbacks apart: an aborted socket can fail first
                token.ThrowIfCancellationRequested();
                if (timeout is { IsCancellationRequested: true })
                {
                    throw new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"timed out after {options.Timeout.TotalMilliseconds}ms"), reason);
                }

                throw new WebSocketException(WebSocketError.InvalidState, "the transport client was disposed as it connected", reason);
            }
            catch (WebSocketException reason) when (socket.HttpStatusCode is not (0 or HttpStatusCode.SwitchingProtocols))
            {
                // named by its status, and by its mark where it is a refusal of the transport's own
                // (spec 15.6), as the platform's message, "The server returned status code…", never
                // names the mark
                throw new WebSocketException(reason.WebSocketErrorCode, $"the server refused the upgrade: {RefusalOf(socket)}", reason);
            }
            catch (WebSocketException reason) when (_handed is null && target.IsLocalhostName && reason.InnerException is HttpRequestException { HttpRequestError: HttpRequestError.ConnectionError } cause)
            {
                // * a localhost name's connect that failed says where it went, as its cause says it
                // (spec 13.4): the platform's own message names no cause
                throw new WebSocketException(reason.WebSocketErrorCode, $"{reason.Message}: {cause.Message}", reason);
            }

            // ! ClientWebSocket opens on a 101 that names an extension it never offered: the client
            // fails the connection (RFC 6455 §4.1), offering none
            if (NamesAnExtension(socket))
            {
                throw new WebSocketException(WebSocketError.HeaderError, "the server's upgrade names an extension never offered (RFC 6455 §4.1)");
            }

            // ! ClientWebSocket opens on a 101 that names none of the subprotocols it offered, matches
            // one in any case, reads one of two lines, and opens on an empty one when it offered
            // none: the client reads the 101's own lines and fails the connection (spec 15.2)
            if (!TakesItsSubprotocol(socket, options.Protocols))
            {
                throw new WebSocketException(WebSocketError.HeaderError, options.Protocols is { Count: > 0 }
                    ? "the server's upgrade names none of the subprotocols offered in one field line (spec 15.2)"
                    : "the server's upgrade names a subprotocol, none offered (spec 15.2)");
            }

            lock (_gate)
            {
                // a dispose as it opened took its socket: there is nothing to keep
                if (_connecting != socket)
                {
                    throw new WebSocketException(WebSocketError.InvalidState, "the transport client was disposed as it connected");
                }

                _connecting = null;
                _connectDisposed = null;
                _connection = connection = new WebSocketConnection(socket, new WebSocketConnection.Bounds
                {
                    MaximumMessageBytes = MaximumMessageBytes,
                    CloseTimeout = CloseTimeout,
                    Platform = _platform,
                    Gate = gate,
                });

                // a pause outlasts the connection it was made on
                if (_isPaused)
                {
                    connection.Pause();
                }

                _carried = credential is null ? null : (connection, credential);
                _readyState = ReadyState.Open;
            }
        }
        catch
        {
            socket.Dispose();

            lock (_gate)
            {
                if (_connecting == socket)
                {
                    _connecting = null;
                }

                if (!isAttempt)
                {
                    _readyState = ReadyState.Closed;
                }
            }

            throw;
        }
        finally
        {
            lock (_gate)
            {
                if (_connectDisposed == disposed) { _connectDisposed = null; }
            }
            EndAttempt(attempt);
            disposed.Dispose();
        }

        _ = Follow(connection);
        Opened?.Invoke();
    }

    // drops the socket without waiting on a handshake, and tells nothing of it: a connect under way
    // fails, a close under way settles; an open client ends Closed
    internal void Drop()
    {
        Dropping()?.Closed.TrySetResult(true);
    }

    // the drop itself, which gives back the close under way it took, for its caller to settle
    private (WebSocketConnection Connection, TaskCompletionSource<bool> Closed, bool IsClean)? Dropping()
    {
        ClientWebSocket? connecting;
        WebSocketConnection? connection;
        (WebSocketConnection Connection, TaskCompletionSource<bool> Closed, bool IsClean)? disconnecting;
        CancellationTokenSource? disposed;

        lock (_gate)
        {
            connecting = _connecting;
            disposed = _connectDisposed;
            connection = _connection;
            disconnecting = _disconnecting;
            _connecting = null;
            _connection = null;
            _disconnecting = null;

            if (_readyState == ReadyState.Open)
            {
                _readyState = ReadyState.Closed;
            }
        }

        // an abort, not a dispose: only an abort ends the handshake under way
        if (disposed is not null)
        {
            try { _ = disposed.CancelAsync().ContinueWith((completed) => { _ = completed.Exception; }, TaskScheduler.Default); }
            catch (ObjectDisposedException) { /* the connect's own ending releases its source */ }
        }
        // ! a drop always completes: a socket still connecting is held by no connection, so what its
        // abort throws has no error to carry it
        try
        {
            connecting?.Abort();
        }
        catch (Exception)
        {
            // the dispose goes on
        }

        if (connection is not null)
        {
            Release(connection);
        }

        return disconnecting;
    }

    // the attempt ends and its callbacks are scheduled by CancelAsync: neither their throw nor
    // their completion holds the connect; the callback task owns its source until it settles
    private static void EndAttempt(CancellationTokenSource attempt)
    {
        _ = attempt.CancelAsync().ContinueWith((completed) =>
        {
            _ = completed.Exception;
            attempt.Dispose();
        }, TaskScheduler.Default);
    }

    // reads the connection until it ends, then tells its end: to the close under way, which tells
    // it, or as a close of the server's or the network's, with the one error this side failed it
    // for of its own first, when it did; a connection dropped tells nothing
    private async Task Follow(WebSocketConnection connection)
    {
        Exception? failure = null;

        try
        {
            await connection.Read((message) =>
            {
                // nothing more is heard once a close began, nor from a connection dropped
                if (_connection == connection && _readyState != ReadyState.Closing)
                {
                    _listeners.Tell(Message, message);
                }
            });
        }
        catch (Exception reason) when (reason is WebSocketException or OperationCanceledException or IOException)
        {
            // ! a protocol error alone, which .NET 10 raises as Faulted: a server gone without its
            // closing handshake, its TCP connection ended or reset, is ConnectionClosedPrematurely; its
            // heartbeat's drop an OperationCanceledException around the KeepAliveTimeout's; and once
            // this side ended it of its own, failed by a verdict or aborted past its close timeout, what
            // its socket meets says nothing more (spec 15.1)
            if (!connection.IsEndedHere && reason is WebSocketException { WebSocketErrorCode: WebSocketError.Faulted })
            {
                failure = reason;
            }
        }

        connection.Socket.Dispose();

        TaskCompletionSource<bool>? disconnecting = null;

        lock (_gate)
        {
            if (_connection != connection)
            {
                return;
            }

            _connection = null;

            if (_disconnecting is { } closing && closing.Connection == connection)
            {
                disconnecting = closing.Closed;
                _disconnecting = null;
            }
            else
            {
                _readyState = ReadyState.Closed;
            }
        }

        if (disconnecting is not null)
        {
            disconnecting.TrySetResult(false);

            return;
        }

        // * its end: its one error, a message past its bound named by it and its value, then its
        // close, told even when a listener of Error throws, what it threw dropped (spec 15.1)
        failure ??= connection.FailureOf("the connection") ?? connection.AbortFailure;

        if (failure is not null)
        {
            ListenerGuard.TellError(Error, failure);
        }

        _listeners.Tell(Close, (false, false));
    }
}
