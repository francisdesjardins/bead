using System.Buffers.Binary;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;

namespace Bead.Transport.Http;

/// <summary>How an HTTP transport client holds its connection, and listens.</summary>
public sealed record HttpTransportClientOptions
{
    /// <summary>
    /// What its exchanges go through; a handler of its own when none, which follows no redirect and
    /// races the address families of a name (RFC 8305), as Node's and a browser's do, and connects
    /// a host on the loopback to the loopback itself, through no proxy, a localhost name asking no
    /// resolver (spec 13.4). One given keeps its own behaviour, its connect and its proxy among it,
    /// so a localhost name is judged by the name alone, wherever its resolver sends it, and follows
    /// no redirect: an <see cref="HttpClientHandler"/> or a
    /// <see cref="SocketsHttpHandler"/>, innermost of the <see cref="DelegatingHandler"/>s given,
    /// whose <c>AllowAutoRedirect</c> is true is refused as the client is built; an answer from
    /// another URL than the one asked fails the connect, and loses the connection of a send or a
    /// listen. The tests' way, as the TypeScript side's give it a <c>fetch</c>, and the way to the
    /// platform's own TLS: one given keeps its own, and a <see cref="Tls"/> beside it is refused as
    /// the client is built.
    /// </summary>
    public HttpMessageHandler? Handler { get; init; }

    /// <summary>
    /// Its TLS (spec 15.39): the authorities it judges its server by, in place of the platform's
    /// roots, and the certificate it presents with its key where its server asks for one at the
    /// handshake. Held in the clear, and used on a connect over <c>https</c> alone. Refused as the
    /// client is built, an <see cref="ArgumentException"/>, beside a <see cref="Handler"/>, which
    /// keeps a TLS of its own, and as <see cref="TlsOptions"/> says. A handshake its server refuses
    /// fails the connect, the platform's error its cause, under TLS 1.3 even once its <c>POST</c> was
    /// written, and never as a connection drawn and then lost. Its exchanges ask HTTP/1.1, none
    /// HTTP/2, over which its handler would present the certificate at the handshake alike. None
    /// when none.
    /// </summary>
    public TlsOptions? Tls { get; init; }

    /// <summary>
    /// How long it goes on listening again, its listens lost, before it counts its connection lost: 5
    /// minutes by default, a server's own inactivity timeout; infinite for ever. From 1 to
    /// <see cref="Clocks.LongestTimer"/> milliseconds otherwise, rounded to the nearest whole one;
    /// zero is refused.
    /// </summary>
    public TimeSpan InactivityTimeout { get; init; } = TimeSpan.FromMinutes(5);

    /// <summary>
    /// How long it sends again an envelope that is no request, refused <c>busy</c>, from its first
    /// send, before its exchange is lost, and its connection with it (spec 15.6, 15.7): 5 minutes by
    /// default, a server's own exchange timeout (spec 15.12.8); infinite for ever. From 1 to
    /// <see cref="Clocks.LongestTimer"/> milliseconds otherwise, rounded to the nearest whole one;
    /// zero is refused.
    /// </summary>
    public TimeSpan ExchangeTimeout { get; init; } = TimeSpan.FromMinutes(5);

    /// <summary>Whether it listens for what the server sends of its own, once the server says it back at connect.</summary>
    public bool IsListening { get; init; } = true;

    /// <summary>
    /// The largest answer, and the largest envelope a batch brings, it reads: an envelope's limit by
    /// default. A whole number above 0; any other is an <see cref="ArgumentOutOfRangeException"/> as
    /// the client is built.
    /// </summary>
    public int? MaximumBodyBytes { get; init; }

    /// <summary>
    /// How long it waits before it listens again after a listen that brought nothing: none, zero, by
    /// default, which listens again at once; from 1 to <see cref="Clocks.LongestTimer"/> milliseconds
    /// otherwise, rounded to the nearest whole one. Infinite is refused.
    /// </summary>
    public TimeSpan Pause { get; init; } = TimeSpan.Zero;

    /// <summary>
    /// How long each listen asks the server to wait: 25 seconds by default, under a server's 30 and
    /// an intermediary's 60; zero asks it to answer at once, which polls. From 1 to
    /// <see cref="Clocks.LongestTimer"/> milliseconds otherwise, rounded to the nearest whole one;
    /// infinite is refused.
    /// </summary>
    public TimeSpan Wait { get; init; } = TimeSpan.FromSeconds(25);

    /// <summary>
    /// What the stack built on it runs on, its timeouts and waits among them; the system's clock when
    /// none. A disconnect's wait on the server bounds the platform's exchange, on its platform's
    /// clock.
    /// </summary>
    public TimeProvider? Clock { get; init; }

    /// <summary>The platform's clock its own bounds of a platform run on: <c>TimeProvider.System</c> unless a test replaces it.</summary>
    internal TimeProvider? Platform { get; init; }
}

/// <summary>Where a client connects — <c>http://host:port/pathname</c>, or <c>https://</c> when secured — and how long it waits.</summary>
public sealed record HttpTransportClientConnectOptions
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
    /// <c>pathname</c> setter, <c>|</c> as <c>%7C</c>; <c>/bead</c> by default. One whose written
    /// path holds <c>%00</c> is a <see cref="ConnectException"/> at its connect, before anything
    /// moves.
    /// </summary>
    public string Pathname { get; init; } = HttpTransport.Pathname;

    /// <summary>
    /// How long the connect may take before it throws a <see cref="TimeoutException"/>: 30 seconds
    /// unless told, from 1 to <see cref="Clocks.LongestTimer"/> milliseconds, rounded to the nearest
    /// whole one, or <see cref="System.Threading.Timeout.InfiniteTimeSpan"/>, which never times out;
    /// zero is refused.
    /// </summary>
    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>
    /// What gives the connect up: one cancelled already refuses it before anything moves, one
    /// cancelled after ends it Closed, each an <see cref="OperationCanceledException"/>. Its own
    /// connect's alone: a reconnection replays the rest of these options, never this token.
    /// </summary>
    public CancellationToken CancellationToken { get; init; }
}

/// <summary>
/// A transport client over HTTP, on a connection the server draws for it: <see cref="Connect"/>
/// posts no envelope and takes the token the server answers 201 with, each send posts one envelope
/// with that token, and <see cref="CloseConnection"/> deletes the connection. A send settles on the
/// head of its answer, so a caller knows whether the server had its envelope: a 2xx settles — the
/// answer comes as a message when it does; a refusal the server marks fails, nothing having been
/// tried, and the one that says the connection is gone closes it, once that failure is heard;
/// anything else leaves the outcome unknown: it settles, and closes the connection, as a socket
/// that drops does. It follows no redirect (spec 15.6): one answered to its connect fails it, its
/// status named, and one answered to a send or a listen is judged as any status nothing marks, its
/// <c>bead-refusal</c> unread. Each send carries its credential, when it has one, in the
/// <c>Authorization</c> field of its <c>POST</c>, as it is given; one that is no field's value —
/// anything but visible ASCII, spaces and tabs — is refused before it goes. An answer, and what a
/// listen brings back, carry none.
/// </summary>
/// <remarks>
/// What the server sends of its own, a client that listens — the default, once the server says it
/// back at connect — hears by a listen: a <c>GET</c> the server holds up to its wait, which brings
/// back a batch, each envelope heard as it comes whole. A listen lost is listened again from where
/// it was, at once, then later and later, drawn apart, until one reaches the server — or until its
/// inactivity timeout has passed, which loses the connection. It goes from
/// <see cref="ReadyState.Uninitialized"/> through Connecting and Open to Closing and Closed, and
/// connects again once Closed — or reconnects, with the options of its last connect.
/// <para>
/// An envelope that is no request, refused <c>busy</c> — 429, or 503 — is sent again once its
/// <c>Retry-After</c> passed, its seconds or its date, a second when it says none (RFC 9110
/// §10.2.3): nothing of it was tried, and exchanges keep no order (spec 15.6). Still refused past
/// <see cref="HttpTransportClientOptions.ExchangeTimeout"/> from its first send, it fails, and its
/// connection is lost with it (spec 15.7). A request refused <c>busy</c> fails its send at once.
/// Paused by its router, it asks no listen, and holds in order what an answer or a batch it already
/// read still brings, handing it on once resumed, then listening again (spec 15.12).
/// </para>
/// </remarks>
public sealed class HttpTransportClient : IClientTransport
{
    private const int LengthBytes = 4;

    // how long a disconnect waits on the server before it lets the connection go all the same: on
    // its platform's clock, since it bounds the platform's exchange against a server that does not
    // answer, never what Bead times
    private static readonly TimeSpan DisconnectTimeout = TimeSpan.FromSeconds(5);

    // how long it waits before listening again after its listens were lost: nothing after the first,
    // then a second, twice as long each time, up to 30 — each drawn between half of it and all of it
    private static readonly TimeSpan FirstRetry = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan LastRetry = TimeSpan.FromSeconds(30);

    // how long a refusal busy without a Retry-After that reads is waited out: the server's own
    private static readonly TimeSpan RetryAfterDefault = TimeSpan.FromSeconds(1);

    private readonly HttpTransportClientOptions _options;
    // * the platform's clock its own bounds of a platform run on: its disconnect's DELETE and its race
    private readonly TimeProvider _platform;
    private readonly TimeProvider _clock;
    private readonly int _maximumBodyBytes;

    // what every move from one state to another decides by
    private readonly Lock _gate = new();
    private volatile ReadyState _readyState = ReadyState.Uninitialized;
    private HttpClient? _http;

    // what the TLS of its own handler holds, its key among it, let go of with its HTTP client
    private TlsCredentials? _httpTls;

    // the options of the last connect its guard let through, which a reconnection connects with
    private HttpTransportClientConnectOptions? _lastConnectOptions;

    // the target its last connect read from those options, which it is judged secure by
    private ConnectTarget? _lastConnectTarget;

    // what aborts a connect under way: a dispose does
    private CancellationTokenSource? _connecting;

    // the connection the server drew; one this side let go of is none, and its end tells nothing
    private Drawn? _drawn;

    // the disconnect still waiting on its server's answer to its DELETE, told whether a drop let it
    // go, with the close it asked for; whichever end comes first takes it, its own or a drop
    private (Drawn Connection, TaskCompletionSource<bool> Dropped, bool IsClean)? _disconnecting;

    // the DELETEs in flight through its HTTP client, and that client and its TLS once a dispose let
    // go of them: the last DELETE to end lets go of them in turn, so a dispose aborts none
    private int _deletes;
    private (HttpClient? Http, TlsCredentials? Tls)? _retired;
    private Action? _reconnect;

    // how its events are told: what a listener throws is reported through Error
    private readonly ListenerGuard _listeners;
    // * its dispose, final: a connect or a reconnect after it refused (spec 15.15)
    private readonly TransportClientLife _life = new();

    // * what an answer or a batch brought once its router paused it, in order, the rest of a batch
    // already read among it; no listen is asked while it holds anything, or is paused, a pause
    // outlasting its connection (spec 15.12)
    private readonly TransportHold<(Drawn Connection, TransportMessage Message)> _hold = new();

    /// <summary>
    /// A transport client, not yet connected, its durations held. An inactivity timeout neither
    /// infinite nor from 1 to <see cref="Clocks.LongestTimer"/> milliseconds, a wait or a pause
    /// neither zero nor in that range, or a <see cref="HttpTransportClientOptions.MaximumBodyBytes"/>
    /// under 1, is an <see cref="ArgumentOutOfRangeException"/>; a handler given that would follow a
    /// redirect, an <see cref="ArgumentException"/> naming
    /// <c>AllowAutoRedirect</c>; a <see cref="HttpTransportClientOptions.Tls"/> beside a handler, or
    /// one its rules refuse, an <see cref="ArgumentException"/> too (spec 15.39).
    /// </summary>
    public HttpTransportClient(HttpTransportClientOptions? options = null)
    {
        var given = options ?? new HttpTransportClientOptions();

        HttpRedirects.AssertHandler(given.Handler, nameof(options));

        if (given.Handler is not null && Bead.Tls.IsGiven(given.Tls))
        {
            throw new ArgumentException("tls is refused beside a Handler, which keeps a TLS of its own", nameof(options));
        }

        // zero is at once for a delay: a listen again at once, and a listen the server answers at
        // once, which polls
        _options = given with
        {
            Tls = Bead.Tls.Assert(given.Tls, nameof(options)),
            InactivityTimeout = Clocks.AssertHeld((nameof(HttpTransportClientOptions.InactivityTimeout), nameof(HttpTransportClientOptions.InactivityTimeout)), given.InactivityTimeout),
            ExchangeTimeout = Clocks.AssertHeld((nameof(HttpTransportClientOptions.ExchangeTimeout), nameof(HttpTransportClientOptions.ExchangeTimeout)), given.ExchangeTimeout),
            MaximumBodyBytes = _maximumBodyBytes = (int)ServerBounds.AssertCount((nameof(HttpTransportClientOptions.MaximumBodyBytes), given.MaximumBodyBytes ?? LimitDefaults.MaximumEnvelopeBytes)),
            Pause = Clocks.AssertHeldDelay((nameof(HttpTransportClientOptions.Pause), nameof(HttpTransportClientOptions.Pause)), given.Pause),
            Wait = Clocks.AssertHeldDelay((nameof(HttpTransportClientOptions.Wait), nameof(HttpTransportClientOptions.Wait)), given.Wait),
        };
#pragma warning disable RS0030 // the platform's clock, read where the stack starts and held there
        _platform = _options.Platform ?? TimeProvider.System;
#pragma warning restore RS0030
        _clock = _options.Clock ?? _platform;
        _listeners = new ListenerGuard((reason, _) =>
        {
            ListenerGuard.TellError(Error, reason);
        });
    }

    /// <inheritdoc/>
    public event Action<TransportMessage>? Message;

    /// <summary>
    /// The connection closed: clean when this side's close was told so, never when the server or the
    /// network ended it; quick when this side's close was told so, dropping it at once. A connection
    /// a reconnection replaces tells none. A disconnect a dispose cuts short tells its close once,
    /// as it asked, before the dispose settles. A drop tells none.
    /// </summary>
    public event Action<bool, bool>? Close;

    /// <summary>
    /// What this side closed its connection for of its own, once, before its close (spec 15.1), an
    /// <see cref="InvalidDataException"/>: an envelope past
    /// <see cref="HttpTransportClientOptions.MaximumBodyBytes"/>, an answer's or a batch's, "the
    /// connection is closed: an envelope past its maximumBodyBytes, N bytes"; a batch that does not
    /// read, "the connection is closed: a batch that does not read, …", saying what of it does not;
    /// an executor's own failure is an InvalidOperationException, "the HTTP executor failed: …",
    /// with its cause as InnerException;
    /// a listener that throws keeps the close told. A server gone, a refusal of its own, a redirect,
    /// a timeout, an answer of another type and a network that failed tell their close alone. And
    /// what a listener of its messages, its close or its reconnection threw: the client went on as
    /// if it returned.
    /// </summary>
    public event Action<Exception>? Error;

    /// <summary>
    /// A reconnection starts: what was sent on the connection it replaces will not be answered there.
    /// Each listener is told within its guard, its throw reported through <see cref="Error"/>, and the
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

    /// <summary>Whether the server took its listen at connect: what it sends of its own reaches this client.</summary>
    public bool IsListening
    {
        get
        {
            return _drawn?.IsListening ?? false;
        }
    }

    /// <summary>
    /// Connects: the server draws a connection, and its token is kept here, never shown. Refused with
    /// an <see cref="ObjectDisposedException"/> once disposed, its state kept, before anything else
    /// (spec 15.15); then with an <see cref="ArgumentOutOfRangeException"/> for a timeout
    /// <see cref="HttpTransportClientConnectOptions.Timeout"/> does not take, zero among them, then
    /// for a port outside 0 to 65,535; with a <see cref="ConnectException"/> for a host the URL
    /// Standard's host parser fails on or reads outside a host name, in words that name nothing of it
    /// (spec 13.4), then for a pathname whose written path holds <c>%00</c> (spec
    /// 15.40), before any socket opens, each of which leaves the state, its security, and the target
    /// a reconnection replays, as they were; with an <see cref="InvalidOperationException"/> unless
    /// Uninitialized or Closed; and with an <see cref="OperationCanceledException"/>, nothing
    /// changed, when its token is cancelled already.
    /// Then it throws a <see cref="TimeoutException"/> past its timeout, an
    /// <see cref="OperationCanceledException"/> once its token is cancelled, and an
    /// <see cref="HttpRequestException"/> when the server draws none, ending Closed.
    /// </summary>
    public Task Connect(HttpTransportClientConnectOptions options)
    {
        // none refused where the connect refuses it, in its task
        return Connecting(options, (options?.CancellationToken ?? CancellationToken.None, false));
    }

    /// <summary>
    /// It carries any credential a field can hold beside an envelope, in the <c>Authorization</c> of
    /// each <c>POST</c> (spec 15.5): visible ASCII, spaces and tabs, none first or last.
    /// </summary>
    public bool Carries(string credential)
    {
        ArgumentNullException.ThrowIfNull(credential);

        return HostsAndOrigins.IsVisibleField(credential);
    }

    /// <summary>
    /// Whether it is secure, judged from the options of its last connect, never from what its host
    /// resolves to (spec 13.4): <c>https</c>, or a host on the loopback. None before its first connect.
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
    /// Pauses it whole (spec 15.12): it asks no listen, and holds in order what an answer or a batch
    /// it already read still brings; the server's outbox holds the rest, its bound pacing this side
    /// (spec 15.9). A pause outlasts its connection, until a resume.
    /// </summary>
    public void Pause()
    {
        // ! its hold's own lock alone, never one held as it tells
        _hold.Pause();
    }

    /// <summary>
    /// Resumes it: what it held handed on, in order, from a step of its own, never within this
    /// call; its listen asked again once nothing is held.
    /// </summary>
    public void Resume()
    {
        if (_hold.Resume())
        {
            ThreadPool.QueueUserWorkItem(
                (client) =>
                {
                    client.HandHeld();
                },
                this,
                preferLocal: false);
        }
    }

    /// <summary>
    /// Posts one envelope, with its credential in the <c>Authorization</c> field when it has one,
    /// settling on the head of its answer; refused unless Open, before its open with a
    /// <see cref="ReadyStateException"/>, once its state is a close's with a
    /// <see cref="DisconnectException"/> (debugging 9.7), and with an <see cref="ArgumentException"/>, its connection kept, for a credential no
    /// field carries. A refusal the server marks is an <see cref="IOException"/>: nothing of it was
    /// tried.
    /// </summary>
    public Task Send(TransportMessage message)
    {
        Drawn? connection;
        ReadyState readyState;

        lock (_gate)
        {
            connection = _drawn;
            readyState = _readyState;
        }

        if (readyState != ReadyState.Open || connection is null)
        {
            return Task.FromException(NotOpen.Of(readyState));
        }

        // refused before it goes, the connection kept: a field could not carry it as it is (RFC 9110
        // §5.5), and one with a space or a tab first or last the server would read trimmed
        if (message.Credential is { } credential && !HostsAndOrigins.IsVisibleField(credential))
        {
            return Task.FromException(new ArgumentException("a credential holds visible ASCII, spaces and tabs alone, none first or last", nameof(message)));
        }

        return Posting((connection, message));
    }

    /// <summary>
    /// Deletes the connection — the server ends it first, so what waits there learns it, then what
    /// waits here goes — and raises its close, which says it was clean as
    /// <see cref="TransportClientDisconnectOptions.IsClean"/> does; quick, it lets the connection go
    /// at once, the server told unwaited. A dispose meanwhile cuts it short and raises its close
    /// itself, once, before it settles. Refused with a <see cref="ReadyStateException"/> unless Open.
    /// </summary>
    public async Task CloseConnection(TransportClientDisconnectOptions? options = null)
    {
        var isClean = options?.IsClean ?? true;
        var isQuick = options?.IsQuick ?? false;
        var dropped = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        Drawn connection;

        // what its DELETE goes through; none where it is quick, which waits on none
        HttpClient? http = null;

        lock (_gate)
        {
            if (_readyState != ReadyState.Open || _drawn is null)
            {
                throw new ReadyStateException(_readyState, ReadyState.Open);
            }

            _readyState = ReadyState.Closing;
            connection = _drawn;
            _drawn = null;

            // * its record set as it turns closing, so a dispose from now on finds it
            if (!isQuick)
            {
                http = HttpOf();
                _deletes++;
                _disconnecting = (connection, dropped, isClean);
            }
        }

        // ! nothing awaited between closing and its close: a dispose made right after it finds the
        // client closed, its close told
        if (http is null)
        {
            try
            {
                CancelExchanges(connection);
            }
            finally
            {
                Release(connection);

                lock (_gate)
                {
                    _readyState = ReadyState.Closed;
                }

                _listeners.Tell(Close, (isClean, true));
            }

            return;
        }

        var deleting = Deleting(connection, http);
        var failure = await Task.WhenAny(deleting, dropped.Task) == deleting ? await deleting : null;

        try
        {
            CancelExchanges(connection);
        }
        finally
        {
            bool isDropped;

            lock (_gate)
            {
                isDropped = _disconnecting?.Dropped != dropped;

                if (!isDropped)
                {
                    _disconnecting = null;
                }

                _readyState = ReadyState.Closed;
            }

            // a drop let it go meanwhile: it tells no close, and a dispose tells it
            if (!isDropped)
            {
                if (failure is not null)
                {
                    ListenerGuard.TellError(Error, failure);
                }

                _listeners.Tell(Close, (isClean, false));
            }
        }
    }

    /// <summary>
    /// Connects again with the options of the last connect its guard let through, replacing an open
    /// connection without a close, and raises <see cref="IRouterClientTransport.Reconnect"/> as it
    /// starts — as the WebSocket transport client does, attempt for attempt. Refused with an
    /// <see cref="ObjectDisposedException"/> once disposed, before anything else, no reconnect
    /// raised; its dispose cancels it, as its token does (spec 15.15).
    /// </summary>
    public Task Reconnect(TransportClientReconnectOptions? options = null)
    {
        return _life.Reconnect(options, Reconnecting);
    }

    /// <summary>
    /// Closes an open connection cleanly as <see cref="CloseConnection"/> does, its close raised;
    /// otherwise lets go of what it holds — a connect under way fails — and of its HTTP client. It
    /// is final (spec 15.15): a reconnection under way is cancelled first, as its token does,
    /// ending Closed with an <see cref="OperationCanceledException"/>; a connect or a reconnect
    /// after it is refused with an <see cref="ObjectDisposedException"/>; a later dispose settles
    /// with the first. A disconnect it finds still waiting on its server it cuts short, raising that
    /// close once, as the disconnect asked, before it settles. It ends Closed once it settles,
    /// whatever its state before it, one never connected among them.
    /// </summary>
    public ValueTask DisposeAsync()
    {
        return new ValueTask(_life.Dispose(Disposing));
    }

    // a reconnection, its token joined to its dispose
    private async Task Reconnecting(TransportClientReconnectOptions reconnect)
    {
        var token = reconnect.CancellationToken;
        HttpTransportClientConnectOptions target;
        Drawn? replaced;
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
            replaced = _drawn;
            _drawn = null;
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
                    await replaced.Exchanges.CancelAsync();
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
    // what it holds let go of, its HTTP client among it, the close of a disconnect it cut short told
    private async Task Disposing()
    {
        try
        {
            if (_readyState == ReadyState.Open)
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

            // * a disconnect still waiting on its server, cut short: its close told once, as it
            // asked, before the disconnect settles and before the dispose does
            if (await LettingGo(true) is { } dropped)
            {
                try
                {
                    CancelExchanges(dropped.Connection);
                }
                finally
                {
                    lock (_gate)
                    {
                        _readyState = ReadyState.Closed;
                    }

                    _listeners.Tell(Close, (dropped.IsClean, false));
                    dropped.Dropped.TrySetResult(true);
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

    // lets go of what it holds without a close, and tells nothing of it: a connect under way fails,
    // a disconnect still waiting on its server settles, an open client ends Closed
    internal async Task Drop()
    {
        if (await LettingGo(false) is { } dropped)
        {
            try
            {
                CancelExchanges(dropped.Connection);
            }
            finally
            {
                dropped.Dropped.TrySetResult(true);
            }
        }
    }

    // what a drop lets go of, and its HTTP client with it when it is final, taken in one lock: a
    // connection it lets go of after that goes through a client of its own. It gives back the
    // disconnect it took still waiting on its server, for its caller to settle
    private async Task<(Drawn Connection, TaskCompletionSource<bool> Dropped, bool IsClean)?> LettingGo(bool isFinal)
    {
        CancellationTokenSource? connecting;
        Drawn? connection;
        (Drawn Connection, TaskCompletionSource<bool> Dropped, bool IsClean)? dropped;
        HttpClient? http = null;
        TlsCredentials? tls = null;

        lock (_gate)
        {
            connecting = _connecting;
            connection = _drawn;
            dropped = _disconnecting;
            _connecting = null;
            _drawn = null;
            _disconnecting = null;

            if (_readyState == ReadyState.Open)
            {
                _readyState = ReadyState.Closed;
            }

            // * for good: no connect builds it anew
            if (isFinal)
            {
                http = _http;
                tls = _httpTls;
                _http = null;
                _httpTls = null;

                // ! a DELETE in flight keeps them to its end: the last one lets go of them
                if (_deletes != 0)
                {
                    _retired = (http, tls);
                    http = null;
                    tls = null;
                }
            }
        }

        if (connecting is not null)
        {
            await connecting.CancelAsync();
        }

        if (connection is not null)
        {
            await connection.Exchanges.CancelAsync();
            Release(connection);
        }

        // what it held goes with what it lets go of; a pause outlasts it
        _hold.Drop();

        http?.Dispose();
        tls?.Dispose();

        return dropped;
    }

    // * what this side closes a connection for of its own, as its Error tells it before its close
    // (spec 15.1): an envelope past its bound, named with its value, as a WebSocket's 1009 is
    private static InvalidDataException PastBoundOf(int maximumBodyBytes)
    {
        return new InvalidDataException(string.Create(CultureInfo.InvariantCulture, $"the connection is closed: an envelope past its maximumBodyBytes, {FailureException.ByteCountOf(maximumBodyBytes)}"));
    }

    // and a batch that does not read, saying what of it does not, as a WebSocket's protocol error
    private static (Listened, InvalidDataException?) UnreadOf(string why)
    {
        return (Listened.Broken, new InvalidDataException($"the connection is closed: a batch that does not read, {why}"));
    }

    // a state as a message words it: "open", "closing"…
    private static string NameOf(ReadyState readyState)
    {
        return readyState.ToString().ToLowerInvariant();
    }

    // http://host:port/pathname, or https://, its host and its port read once (spec 13.4, 15.15), an
    // IPv6 literal bracketed, and its path as its pathname writes it (spec 15.40): a port out of
    // range, then a host the URL Standard fails on or reads outside a host name, then a path that
    // holds %00, refused before anything moves
    private static (ConnectTarget Target, Uri Uri) TargetOf(HttpTransportClientConnectOptions options)
    {
        var target = ConnectTarget.Of(options.Host, options.Port);
        var path = UrlPath.PathnameOf(options.Pathname) ?? throw new ConnectException(UrlPath.PathnameRefusalOf(options.Pathname));

        // ! sent as written: a Uri that canonicalizes would decode %41 and rewrite %zz and dot segments
        return (target, new Uri(string.Create(CultureInfo.InvariantCulture, $"{(options.Secured ? "https" : "http")}://{target.Host}:{target.Port}{path}"), new UriCreationOptions { DangerousDisablePathAndQueryCanonicalization = true }));
    }

    // the media type of a response, parameters aside
    private static string? TypeOf(HttpResponseMessage response)
    {
        return response.Content.Headers.ContentType?.MediaType?.ToLowerInvariant();
    }

    private static string? HeaderOf(HttpResponseMessage response, string name)
    {
        return response.Headers.TryGetValues(name, out var values) ? values.FirstOrDefault() : null;
    }

    // a field of Bead's the server writes, read as an Item of RFC 9651, its lines joined by ", "
    // (RFC 9110 §5.3) and its parameters ignored (§2.3); none when absent or when it does not parse
    private static StructuredFields.Item? ItemOf(HttpResponseMessage response, string name)
    {
        return response.Headers.TryGetValues(name, out var values) ? StructuredFields.ParseItem(string.Join(", ", values)) : null;
    }

    // a redirect, by Fetch's redirect statuses: a 300 and a 304 are none, statuses like any other
    private static bool IsRedirect(HttpResponseMessage response)
    {
        return response.StatusCode is HttpStatusCode.MovedPermanently or HttpStatusCode.Found or HttpStatusCode.SeeOther or HttpStatusCode.TemporaryRedirect or HttpStatusCode.PermanentRedirect;
    }

    // ! whether a handler followed a redirect all the same: the request its answer names went
    // elsewhere than `sent`, the URI the exchange was sent to, since a following handler moves the
    // request's own in place. A handler that builds its own answer leaves RequestMessage null, the
    // tests' among them, and reads as not followed. `sent` keeps its path as written, and a Uri
    // equals only one built the same way: two texts that differ are each normalized by a plain Uri
    // (RFC 3986 §6.2.2), so one a handler rebuilt, `%7e` read as `~` say, reads as not followed
    private static bool IsFollowed((HttpResponseMessage Response, Uri Sent) answered)
    {
        if (answered.Response.RequestMessage?.RequestUri is not { } went || ReferenceEquals(went, answered.Sent))
        {
            return false;
        }

        if (string.Equals(went.AbsoluteUri, answered.Sent.AbsoluteUri, StringComparison.Ordinal))
        {
            return false;
        }

        return new Uri(went.AbsoluteUri) != new Uri(answered.Sent.AbsoluteUri);
    }

    // how long to wait before listening again after `losses` listens lost in a row, drawn apart so
    // the clients one restart dropped together come back apart, as EventSource's do; in whole
    // milliseconds, as every wait of Bead's
    private static TimeSpan RetryDelayOf(int losses)
    {
        if (losses == 1)
        {
            return TimeSpan.Zero;
        }

        var delay = TimeSpan.FromTicks(Math.Min(LastRetry.Ticks, FirstRetry.Ticks * (1L << Math.Min(losses - 2, 30))));
        var drawn = (delay / 2) + (delay / 2 * Random.Shared.NextDouble());

        return TimeSpan.FromMilliseconds(Math.Floor(drawn.TotalMilliseconds));
    }

    // the HTTP client its exchanges go through, built as a connect needs it
    private HttpClient HttpOf()
    {
        lock (_gate)
        {
            if (_http is null)
            {
                // ! none built anew once disposed: nothing would let go of it
                if (_life.IsDisposed)
                {
                    throw TransportClientLife.Disposed();
                }

                _http = NewHttp(out _httpTls);
            }

            return _http;
        }
    }

    // its own handler races the address families of a name, as RFC 8305 asks, where the
    // platform's tries each address in turn, connects a host on the loopback to the loopback itself
    // through no proxy, lets a pooled connection go once idle 4 s, and speaks its TLS, whose
    // credentials `tls` hands back to be let go of with the HTTP client
    private HttpClient NewHttp(out TlsCredentials? tls)
    {
        tls = null;

        if (_options.Handler is { } handler)
        {
            return new HttpClient(handler, disposeHandler: false) { Timeout = Timeout.InfiniteTimeSpan };
        }

        var own = OwnHandler.Of(HappyEyeballs.ConnectCallbackOn(_platform), new OwnHandlerOptions { PooledConnectionIdleTimeout = HttpPool.IdleTimeout });

        if (_options.Tls is { } given)
        {
            tls = Bead.Tls.CredentialsOf(given);
            own.SslOptions = tls.SslOptions();
        }

        return new HttpClient(own) { Timeout = Timeout.InfiniteTimeSpan };
    }

    // a request carrying the connection's token, as each exchange after the connect does
    private static HttpRequestMessage RequestOf(Drawn connection, (HttpMethod Method, Uri Uri) target)
    {
        var request = new HttpRequestMessage(target.Method, target.Uri);

        request.Headers.Add(HttpTransport.ConnectionTokenHeader, connection.ConnectionToken);

        return request;
    }

    // its exchanges cut at once, within its caller's step, where a cancel awaited would yield first:
    // what tells a close after it tells nothing in between
    private static void CancelExchanges(Drawn connection)
    {
        connection.Exchanges.Cancel();
    }

    // a disconnect's DELETE, under its own bound, which gives back what failed it, classified, and
    // never throws: what waits on it may have gone, cut short by a dispose
    private async Task<Exception?> Deleting(Drawn connection, HttpClient http)
    {
        using var deleting = new CancellationTokenSource(DisconnectTimeout, _platform);

        try
        {
            using var request = RequestOf(connection, (HttpMethod.Delete, connection.Uri));
            using var deleted = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, deleting.Token);

            return null;
        }
        catch (Exception reason)
        {
            return ExecutorFailureOf(reason, deleting.Token);
        }
        finally
        {
            DeleteEnded();
        }
    }

    // a DELETE through its HTTP client ended: the last one lets go of the client a dispose let go of
    private void DeleteEnded()
    {
        (HttpClient? Http, TlsCredentials? Tls)? retired = null;

        lock (_gate)
        {
            _deletes--;

            if (_deletes == 0)
            {
                retired = _retired;
                _retired = null;
            }
        }

        retired?.Http?.Dispose();
        retired?.Tls?.Dispose();
    }

    // a DELETE nobody waits on: the server told the connection goes. Once a dispose let go of the
    // HTTP client, it goes through one of its own, let go of in turn, so none outlives the client
    private void Release(Drawn connection)
    {
        TlsCredentials? ownTls = null;
        HttpClient http;
        bool isShared;

        lock (_gate)
        {
            isShared = _http is not null;
            http = _http ?? NewHttp(out ownTls);

            // counted through its HTTP client, which a dispose then keeps to its end
            if (isShared)
            {
                _deletes++;
            }
        }

        _ = Released();

        async Task Released()
        {
            try
            {
                using var deleting = new CancellationTokenSource(DisconnectTimeout, _platform);
                using var request = RequestOf(connection, (HttpMethod.Delete, connection.Uri));
                using var deleted = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, deleting.Token);
            }
            catch (Exception)
            {
                // gone already, or unreachable: nothing more is owed
            }
            finally
            {
                if (isShared)
                {
                    DeleteEnded();
                }
                else
                {
                    http.Dispose();
                    ownTls?.Dispose();
                }
            }
        }
    }

    // the connection is gone: its exchanges abort, and the client closes, as over a socket dropped
    private void Lose(Drawn connection, bool isReleased)
    {
        Ended(connection, (isReleased, null));
    }

    // the connection this side closes of its own, released: why goes to Error before its close
    private void Fail(Drawn connection, Exception failure)
    {
        Ended(connection, (true, failure));
    }

    // * its end: its exchanges cut, the server told when it is released, then its one error, then
    // its close, told even when a listener of Error throws, what it threw dropped (spec 15.1)
    private void Ended(Drawn connection, (bool IsReleased, Exception? Failure) end)
    {
        var (isReleased, failure) = end;
        bool isClosing;

        lock (_gate)
        {
            if (_drawn != connection)
            {
                return;
            }

            _drawn = null;
            isClosing = _readyState != ReadyState.Reconnecting;

            if (isClosing)
            {
                _readyState = ReadyState.Closed;
            }
        }

        try
        {
            CancelExchanges(connection);
        }
        finally
        {
            // what it held of the connection goes with it; a pause outlasts it
            _hold.Drop();

            if (isReleased)
            {
                Release(connection);
            }

            if (isClosing)
            {
                if (failure is not null)
                {
                    ListenerGuard.TellError(Error, failure);
                }

                _listeners.Tell(Close, (false, false));
            }
        }
    }

    // a connect, or a reconnection's attempt, which its guard alone tells apart: an attempt passes
    // only while the client reconnects, and leaves the state to its reconnection when it fails
    private async Task Connecting(HttpTransportClientConnectOptions given, (CancellationToken Token, bool IsAttempt) call)
    {
        // * refused once disposed, before anything moves, ahead of what else it refuses (spec 15.15)
        if (!call.IsAttempt)
        {
            _life.ThrowIfDisposed();
        }

        ArgumentNullException.ThrowIfNull(given);

        // held before anything moves or is kept, so a reconnection connects again with it held
        var options = given with
        {
            Timeout = Clocks.AssertHeld(("a connect's timeout", nameof(HttpTransportClientConnectOptions.Timeout)), given.Timeout),

            // ! its own connect's, which its call carries: a reconnection replays the rest, never
            // a token a connect gave
            CancellationToken = CancellationToken.None,
        };
        var (token, isAttempt) = call;
        var (target, uri) = TargetOf(options);
        CancellationTokenSource connecting;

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

            // honoured before anything moves, so one cancelled already leaves the state as it was
            token.ThrowIfCancellationRequested();

            _lastConnectOptions = options;
            _lastConnectTarget = target;

            if (!isAttempt)
            {
                _readyState = ReadyState.Connecting;
            }

            connecting = _connecting = new CancellationTokenSource();
        }

        Drawn connection;

        try
        {
            using var timeout = options.Timeout > TimeSpan.Zero ? new CancellationTokenSource(options.Timeout, _clock) : null;
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, connecting.Token, timeout?.Token ?? CancellationToken.None);
            using var request = new HttpRequestMessage(HttpMethod.Post, uri) { Content = new ByteArrayContent([]) };

            request.Content.Headers.ContentType = new MediaTypeHeaderValue(HttpTransport.MediaType);

            if (_options.IsListening)
            {
                request.Headers.Add(HttpTransport.ListenHeader, "?1");
            }

            HttpResponseMessage response;

            try
            {
                var opening = HttpOf().SendAsync(request, HttpCompletionOption.ResponseHeadersRead, linked.Token);
                try
                {
                    response = await opening.WaitAsync(linked.Token);
                }
                catch
                {
                    _ = opening.ContinueWith((completed) =>
                    {
                        if (completed.IsCompletedSuccessfully)
                        {
                            using var late = completed.Result;
                            if (!IsFollowed((late, uri)) && late.StatusCode == HttpStatusCode.Created && HeaderOf(late, HttpTransport.ConnectionTokenHeader) is { } lateToken)
                            {
                                Release(new Drawn((lateToken, uri), false));
                            }
                        }
                        else { _ = completed.Exception; }
                    }, CancellationToken.None, TaskContinuationOptions.NotOnCanceled, TaskScheduler.Default);
                    throw;
                }
            }
            catch (OperationCanceledException reason) when (timeout is { IsCancellationRequested: true } && !token.IsCancellationRequested)
            {
                throw new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"timed out after {options.Timeout.TotalMilliseconds}ms"), reason);
            }
            catch (OperationCanceledException reason) when (connecting.IsCancellationRequested && !token.IsCancellationRequested)
            {
                throw new HttpRequestException("the transport client was disposed as it connected", reason);
            }

            using (response)
            {
                // answered from a place it never judged: what was drawn there is none of its own,
                // and ends by its own inactivity timeout
                if (IsFollowed((response, uri)))
                {
                    throw new HttpRequestException("the server drew no connection: a redirect followed");
                }

                // a redirect is no refusal of the transport's own: its mark is left unread
                if (IsRedirect(response))
                {
                    throw new HttpRequestException(string.Create(CultureInfo.InvariantCulture, $"the server drew no connection: {(int)response.StatusCode}"));
                }

                var connectionToken = HeaderOf(response, HttpTransport.ConnectionTokenHeader);

                if (response.StatusCode != HttpStatusCode.Created || connectionToken is null)
                {
                    // named by its status, and by its mark where it is a refusal of the transport's
                    // own (spec 15.6)
                    var mark = HeaderOf(response, HttpTransport.RefusalHeader) is { } refusal ? $" {refusal}" : "";

                    throw new HttpRequestException(string.Create(CultureInfo.InvariantCulture, $"the server drew no connection: {(int)response.StatusCode}{mark}"));
                }

                // taken where the server said it back, and nowhere else
                connection = new Drawn((connectionToken, uri), _options.IsListening && ItemOf(response, HttpTransport.ListenHeader)?.BareItem is true);
            }

            lock (_gate)
            {
                // a dispose as it opened let it go: there is nothing to keep
                if (_connecting != connecting)
                {
                    Release(connection);

                    throw new HttpRequestException("the transport client was disposed as it connected");
                }

                _connecting = null;
                _drawn = connection;
                _readyState = ReadyState.Open;
            }
        }
        catch
        {
            lock (_gate)
            {
                if (_connecting == connecting)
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
            connecting.Dispose();
        }

        if (connection.IsListening)
        {
            _ = Listening(connection);
        }
    }

    // one envelope posted, settling on the head of its answer, the answer itself read after: a
    // caller waiting on it resumes as it settles, before what follows, as a rejection's handlers run
    // before a timer of 0
    private Task Posting((Drawn Connection, TransportMessage Message) sent)
    {
        var settled = new TaskCompletionSource();

        // what none of its outcomes expected settles it, unless one did
        _ = Exchanging(sent, settled).ContinueWith(
            (exchanging) =>
            {
                if (exchanging.Exception is { } failed)
                {
                    var reason = failed.GetBaseException();

                    settled.TrySetResult();
                    Fail(sent.Connection, ExecutorFailureOf(reason, sent.Connection.Exchanges.Token) ?? reason);
                }
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        return settled.Task;
    }

    private async Task Exchanging((Drawn Connection, TransportMessage Message) sent, TaskCompletionSource settled)
    {
        var (connection, message) = sent;

        // * an envelope that is no request, refused busy, is sent again once its Retry-After
        // passed: nothing of it was tried, and exchanges keep no order; still refused past its
        // exchange timeout from its first send, its exchange is lost (spec 15.6, 15.7)
        var isResent = message.Bytes.Length < 2 || (EnvelopeKind)message.Bytes.Span[1] != EnvelopeKind.Request;
        var firstAt = _clock.GetTimestamp();

        while (true)
        {
            if (await Attempt(sent, settled) is not { } busy)
            {
                return;
            }

            var elapsed = _clock.GetElapsedTime(firstAt);

            // ! never is Timeout.InfiniteTimeSpan, -1 ms, which any time elapsed passes
            if (!isResent || (_options.ExchangeTimeout != Timeout.InfiniteTimeSpan && elapsed >= _options.ExchangeTimeout))
            {
                // refused by the transport before the router saw it: nothing of it was tried
                settled.SetException(busy.Refused);

                // its exchange lost, still busy past its timeout: told after the refusal is heard,
                // so its caller learns first that it was never tried
                if (isResent)
                {
                    Lose(connection, true);
                }

                return;
            }

            // ! no longer than what is left of its exchange's time, nor than a timer holds: a date
            // far off resends once, as the time runs out
            var left = _options.ExchangeTimeout == Timeout.InfiniteTimeSpan
                ? Clocks.LongestTimer
                : TimeSpan.FromMilliseconds(Math.Ceiling((_options.ExchangeTimeout - elapsed).TotalMilliseconds));
            var delay = new[] { busy.RetryAfter, left, Clocks.LongestTimer }.Min();

            await PauseFor((connection, delay), CancellationToken.None);

            // its connection gone meanwhile: as any send whose connection drops
            if (_drawn != connection)
            {
                settled.TrySetResult();

                return;
            }
        }
    }

    // one POST of an envelope, settled as its outcome says; or, refused busy, how long its
    // Retry-After asks to be waited, with the refusal it would fail with, its send not yet settled
    private async Task<Busy?> Attempt((Drawn Connection, TransportMessage Message) sent, TaskCompletionSource settled)
    {
        var (connection, message) = sent;
        HttpResponseMessage response;
        var attempted = false;

        try
        {
            using var request = RequestOf(connection, (HttpMethod.Post, connection.Uri));

            // as it is given: a header parsed would be written again its own way
            if (message.Credential is { } credential)
            {
                request.Headers.TryAddWithoutValidation(Microsoft.Net.Http.Headers.HeaderNames.Authorization, credential);
            }

            request.Content = new ReadOnlyMemoryContent(message.Bytes);
            request.Content.Headers.ContentType = new MediaTypeHeaderValue(HttpTransport.MediaType);
            var http = HttpOf();
            attempted = true;
            response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, connection.Exchanges.Token);
        }
        catch (Exception reason)
        {
            if (!attempted)
            {
                settled.SetException(reason);
                return null;
            }
            // lost before its head: whether the server had it is not known, so it counts as handed
            // over, and the connection closes, as a dropped socket's
            settled.SetResult();
            Ended(connection, (true, ExecutorFailureOf(reason, connection.Exchanges.Token)));

            return null;
        }

        // followed all the same: nothing the other place answered is heard, and whether the server
        // had it is not known
        if (IsFollowed((response, connection.Uri)))
        {
            response.Dispose();
            Lose(connection, true);
            settled.SetResult();

            return null;
        }

        if (response.IsSuccessStatusCode)
        {
            settled.SetResult();
            await Answering((connection, response));

            return null;
        }

        using (response)
        {
            // a status nothing marked — a gateway's — or a redirect, its mark unread, says nothing of
            // whether the server had it: lost
            if (IsRedirect(response) || HeaderOf(response, HttpTransport.RefusalHeader) is not { } refusal)
            {
                Lose(connection, true);
                settled.SetResult();

                return null;
            }

            var refused = new IOException(string.Create(CultureInfo.InvariantCulture, $"the server refused the exchange: {(int)response.StatusCode} {refusal}"));

            // busy: its caller decides by what it is, and how long it is asked to wait
            if (refusal == HttpRefusals.Busy && response.StatusCode is HttpStatusCode.TooManyRequests or HttpStatusCode.ServiceUnavailable)
            {
                return new Busy(RetryAfterOf(response), refused);
            }

            // refused by the transport before the router saw it: nothing of it was tried
            settled.SetException(refused);

            // its connection gone: told after the refusal is heard, so its caller learns first that
            // it was never tried
            if (refusal == HttpRefusals.ConnectionUnknown)
            {
                Lose(connection, false);
            }

            return null;
        }
    }

    // how long a Retry-After asks to be waited: its seconds, or until its date, on the client's
    // clock (RFC 9110 §10.2.3); one that does not read, or none, the server's own second
    private TimeSpan RetryAfterOf(HttpResponseMessage response)
    {
        var retryAfter = response.Headers.RetryAfter;

        if (retryAfter?.Delta is { } delta)
        {
            return delta;
        }

        if (retryAfter?.Date is { } date)
        {
            var left = date - _clock.GetUtcNow();

            return left > TimeSpan.Zero ? left : TimeSpan.Zero;
        }

        return RetryAfterDefault;
    }

    // the answer a 200 carries, read up to an envelope's limit; anything else loses the connection
    private async Task Answering((Drawn Connection, HttpResponseMessage Response) answered)
    {
        var (connection, response) = answered;

        using (response)
        {
            if (response.StatusCode != HttpStatusCode.OK)
            {
                return;
            }

            if (TypeOf(response) != HttpTransport.MediaType)
            {
                Lose(connection, true);

                return;
            }

            if (response.Content.Headers.ContentLength > _maximumBodyBytes)
            {
                Fail(connection, PastBoundOf(_maximumBodyBytes));

                return;
            }

            byte[] body;

            try
            {
                body = await response.Content.ReadAsByteArrayAsync(connection.Exchanges.Token);
            }
            catch (Exception reason)
            {
                Ended(connection, (true, ExecutorFailureOf(reason, connection.Exchanges.Token)));

                return;
            }

            if (body.Length > _maximumBodyBytes)
            {
                Fail(connection, PastBoundOf(_maximumBodyBytes));

                return;
            }

            // an exchange ended empty — cancelled — has nothing to say, and one past its connection's
            // end — lost, or disconnecting — is no answer of this one's
            if (body.Length > 0 && _drawn == connection)
            {
                Hear(connection, (body, false));
            }
        }
    }

    // listened for while the connection stands: a listen lost is listened again from where it was —
    // at once, then later and later — until one reaches the server, which says whether the
    // connection stands, or until the inactivity timeout has ended since the first was lost
    private async Task Listening(Drawn connection)
    {
        var cursor = new Cursor();
        var losses = 0;

        // the inactivity timeout, armed at a first loss, on a timer: a clock read against a timer
        // can disagree with it by a moment, enough to buy a listen more. Once it ends, the listen
        // after it, or the one in flight, is the last
        CancellationTokenSource? expiring = null;

        try
        {
            while (_drawn == connection)
            {
                // ! no listen while its router paused it, or while it holds what came: the server's
                // outbox holds the rest, its bound pacing this side (spec 15.9, 15.12)
                try
                {
                    await _hold.WhenOpen().WaitAsync(connection.Exchanges.Token);
                }
                catch (OperationCanceledException)
                {
                    return;
                }

                if (_drawn != connection)
                {
                    return;
                }

                var (listened, failure) = await ListenOnce((connection, cursor));

                if (failure is not null)
                {
                    Fail(connection, failure);

                    return;
                }

                if (listened == Listened.Lost)
                {
                    losses += 1;

                    if (losses == 1 && _options.InactivityTimeout != Timeout.InfiniteTimeSpan)
                    {
                        expiring = new CancellationTokenSource(_options.InactivityTimeout, _clock);
                    }

                    if (expiring is { IsCancellationRequested: true })
                    {
                        Lose(connection, true);

                        return;
                    }

                    await PauseFor((connection, RetryDelayOf(losses)), expiring?.Token ?? CancellationToken.None);

                    continue;
                }

                if (listened is not (Listened.Heard or Listened.Nothing))
                {
                    Lose(connection, listened != Listened.Gone);

                    return;
                }

                // it reached the server: the count ends, its timer with it
                expiring?.Dispose();
                expiring = null;
                losses = 0;

                if (listened == Listened.Nothing)
                {
                    await PauseFor((connection, _options.Pause), CancellationToken.None);
                }
            }
        }
        finally
        {
            // the connection's end disarms it: nothing fires after it
            expiring?.Dispose();
        }
    }

    // an envelope an answer or a listen brought back, which carry no credential, what a listen
    // brought back marked as what may overtake an answer (spec 15.9); a listener that throws stops
    // nothing: its throw is reported through Error, and the client goes on
    private void Hear(Drawn connection, (byte[] Envelope, bool MayOvertake) heard)
    {
        var message = new TransportMessage(heard.Envelope, false) { MayOvertake = heard.MayOvertake };

        // * held while its router paused it, or while anything is held, behind what is held
        if (_hold.Offer((connection, message)))
        {
            _listeners.Tell(Message, message);
        }
    }

    // * a resume's step: what it held handed on, in order, each after asking whether its router
    // paused it again; nothing of a connection gone
    private void HandHeld()
    {
        while (_hold.TryTake(out var held))
        {
            if (_drawn == held.Connection)
            {
                _listeners.Tell(Message, held.Message);
            }
        }
    }

    // a wait between two listens, which the connection's end cuts short, and so does the end of the
    // inactivity timeout, when one runs
    private async Task PauseFor((Drawn Connection, TimeSpan Delay) pause, CancellationToken expiring)
    {
        if (pause.Delay <= TimeSpan.Zero)
        {
            return;
        }

        using var cut = CancellationTokenSource.CreateLinkedTokenSource(pause.Connection.Exchanges.Token, expiring);

        try
        {
            await Task.Delay(pause.Delay, _clock, cut.Token);
        }
        catch (OperationCanceledException)
        {
            // the connection went, and the listening ends; or the timeout did, and the next is the last
        }
    }

    // one listen: each envelope heard as it comes whole, the cursor advanced before — or what came
    // instead, the error that fails the connection among it
    private async Task<(Listened Outcome, Exception? Failure)> ListenOnce((Drawn Connection, Cursor Cursor) listen)
    {
        var (connection, cursor) = listen;
        HttpResponseMessage response;

        try
        {
            // at the connection's one URL, its cursor and its wait in fields of their own (spec 15.9)
            using var request = RequestOf(connection, (HttpMethod.Get, connection.Uri));

            request.Headers.Add(HttpTransport.AfterHeader, cursor.After.ToString(CultureInfo.InvariantCulture));
            request.Headers.Add(HttpTransport.WaitHeader, ((long)_options.Wait.TotalMilliseconds).ToString(CultureInfo.InvariantCulture));
            response = await HttpOf().SendAsync(request, HttpCompletionOption.ResponseHeadersRead, connection.Exchanges.Token);
        }
        catch (Exception reason)
        {
            var failure = ExecutorFailureOf(reason, connection.Exchanges.Token);
            return failure is null ? (Listened.Lost, null) : (Listened.Broken, failure);
        }

        using (response)
        {
            // followed all the same: its batch is none of this connection's, and listening again
            // would go through the same handler
            if (IsFollowed((response, connection.Uri)))
            {
                return (Listened.Followed, null);
            }

            if (response.StatusCode != HttpStatusCode.OK || TypeOf(response) != HttpTransport.BatchMediaType)
            {
                if (response.StatusCode == HttpStatusCode.NoContent)
                {
                    return (Listened.Nothing, null);
                }

                // a redirect, its mark unread, is lost as any status nothing marks
                if (IsRedirect(response))
                {
                    return (Listened.Lost, null);
                }

                var refusal = HeaderOf(response, HttpTransport.RefusalHeader);

                return (refusal is null ? Listened.Lost : refusal == HttpRefusals.ConnectionUnknown ? Listened.Gone : Listened.Refused, null);
            }

            // numbered from the one after the last it heard, or it is no batch of this listen's
            if (ItemOf(response, HttpTransport.SequenceHeader)?.BareItem as long? != cursor.After + 1)
            {
                return UnreadOf(string.Create(CultureInfo.InvariantCulture, $"its bead-sequence not {cursor.After + 1}"));
            }

            var heard = 0;

            try
            {
                using var stream = await response.Content.ReadAsStreamAsync(connection.Exchanges.Token);
                var length = new byte[LengthBytes];

                while (true)
                {
                    // a batch ends where an envelope ends
                    var lengthRead = await stream.ReadAtLeastAsync(length, LengthBytes, false, connection.Exchanges.Token);

                    if (lengthRead == 0)
                    {
                        break;
                    }

                    var bytes = BinaryPrimitives.ReadUInt32BigEndian(length);

                    if (lengthRead < LengthBytes)
                    {
                        return UnreadOf("it ends within an envelope");
                    }

                    if (bytes == 0)
                    {
                        return UnreadOf("an envelope of 0 bytes");
                    }

                    if (bytes > _maximumBodyBytes)
                    {
                        return (Listened.Broken, PastBoundOf(_maximumBodyBytes));
                    }

                    var envelope = new byte[bytes];

                    if (await stream.ReadAtLeastAsync(envelope, envelope.Length, false, connection.Exchanges.Token) < envelope.Length)
                    {
                        return UnreadOf("it ends within an envelope");
                    }

                    // gone as it was heard: what is left goes unheard
                    if (_drawn != connection)
                    {
                        return (Listened.Heard, null);
                    }

                    cursor.After += 1;
                    heard += 1;
                    Hear(connection, (envelope, true));
                }
            }
            catch (Exception reason)
            {
                var failure = ExecutorFailureOf(reason, connection.Exchanges.Token);
                if (failure is not null) { return (Listened.Broken, failure); }
                // cut on its way: what came whole was heard, and the rest comes again
                return (heard > 0 ? Listened.Heard : Listened.Lost, null);
            }

            return heard > 0 ? (Listened.Heard, null) : UnreadOf("it holds no envelope");
        }
    }

    // the platform's network failure retries a listen; an executor's own failure ends it
    private static InvalidOperationException? ExecutorFailureOf(Exception reason, CancellationToken cancellationToken)
    {
        if (cancellationToken.IsCancellationRequested || reason is HttpRequestException or IOException)
        {
            return null;
        }

        return new InvalidOperationException($"the HTTP executor failed: {reason.Message}", reason);
    }

    // what came of one listen
    private enum Listened
    {
        Heard,
        Nothing,
        Lost,
        Gone,
        Refused,
        Followed,
        Broken,
    }

    // a refusal busy: how long its Retry-After asks to be waited, and what its send fails with when
    // it is not sent again
    private sealed record Busy(TimeSpan RetryAfter, IOException Refused);

    // the number of the last envelope a listen heard, which the next acknowledges
    private sealed class Cursor
    {
        public long After { get; set; }
    }

    // a connection the server drew: its token, where its exchanges go, whether the server took its
    // listen, and what aborts its exchanges
    private sealed class Drawn((string ConnectionToken, Uri Uri) names, bool isListening)
    {
        public string ConnectionToken { get; } = names.ConnectionToken;

        public Uri Uri { get; } = names.Uri;

        public bool IsListening { get; } = isListening;

        public CancellationTokenSource Exchanges { get; } = new();
    }
}
