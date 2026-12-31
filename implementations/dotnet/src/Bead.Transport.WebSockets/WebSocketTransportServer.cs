using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Globalization;
using System.Net;
using System.Net.WebSockets;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Connections;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Net.Http.Headers;

namespace Bead.Transport.WebSockets;

/// <summary>How a WebSocket transport server holds its connections.</summary>
public sealed record WebSocketTransportServerOptions
{
    /// <summary>
    /// The largest message it reads, in bytes, the spec's <c>maximumMessageBytes</c>: the head of a
    /// frame that announces a length taking its message past it fails its connection with 1009, at
    /// its head, reported through <see cref="WebSocketTransportServer.Error"/> naming the bound; it
    /// sends its close, then drops what comes unparsed until the peer ends or
    /// <see cref="CloseTimeout"/> passes, its close unclean whatever the peer answers (spec 15.3).
    /// The TypeScript side's <c>maximumMessageBytes</c>; an envelope's limit by default. A whole
    /// number from 64, spec 12.2's smallest envelope, or from its router's envelope limit under a
    /// <c>WebSocketServer</c>, to 1,073,741,823; any other is an <see cref="ArgumentException"/> as
    /// the server is built.
    /// </summary>
    public int? MaximumMessageBytes { get; init; }

    /// <summary>
    /// How long each connection may stay silent before it is pinged, and how long its pong may
    /// take: a peer gone without a word ends in a close rather than never (spec 15.3). From 1 to
    /// 2³¹ − 1 milliseconds, rounded to the nearest whole one, or <see cref="Timeout.InfiniteTimeSpan"/> for none; the transport refuses
    /// any other, zero among them, with an <see cref="ArgumentOutOfRangeException"/> as it is built.
    /// The wait for the pong starts again at each read of a message: a peer that sends nothing while it
    /// takes longer than two heartbeats to read one message is dropped, since the ping waits behind
    /// it. It runs on the platform's clock.
    /// </summary>
    public TimeSpan Heartbeat { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>
    /// How long a close may last from the moment it begins, whichever end begins it. The heartbeat
    /// ends there, and what still waits for the peer as it passes is lost with the connection. From 1
    /// to 2³¹ − 1 milliseconds, rounded to the nearest whole one, or
    /// <see cref="Timeout.InfiniteTimeSpan"/> to wait without end; the transport refuses any other,
    /// zero among them, with an <see cref="ArgumentOutOfRangeException"/> as it is built. Without
    /// end, a peer that answers nothing, or one gone behind a proxy, keeps its connection's place and a stop waiting. It runs on the platform's
    /// clock.
    /// </summary>
    public TimeSpan CloseTimeout { get; init; } = TimeSpan.FromSeconds(5);

    /// <summary>
    /// What the stack built on it runs on, and what tells when a connection last delivered a
    /// message; the system's clock when none.
    /// </summary>
    public TimeProvider? Clock { get; init; }

    /// <summary>The platform's clock its own bounds of a platform run on: <c>TimeProvider.System</c> unless a test replaces it.</summary>
    internal TimeProvider? Platform { get; init; }

    /// <summary>
    /// What stands in front of it, which it cannot tell (spec 13.4): true for TLS terminated before
    /// it, which makes its connections secure; false for a proxy that serves the network in the
    /// clear, which leaves them in the clear; none to judge by the address it listens on. Believed
    /// whatever it listens on.
    /// </summary>
    public bool? Secure { get; init; }

    /// <summary>
    /// The hosts a request may name besides those every server takes — <c>localhost</c>, a name
    /// under <c>.localhost</c>, an IPv6 address in brackets and an IPv4 address — each a host
    /// without its port, taken on any port, in any ASCII case, in the form the field carries, an IDN
    /// host in punycode, checked before anything else of the request but its authority's form: none
    /// besides when none or empty. A request names its host by its authority: an absolute-form
    /// target's, else its <c>Host</c> (spec 15.12). <c>*</c>, alone, takes every host, an empty one
    /// and none, and makes none of their origins its own: the server's own origin is its request's
    /// authority only when its host is taken by name, one every server takes or one listed here, so
    /// under <c>*</c> a page that rebinds its name to the server's address is refused 403,
    /// <c>origin-refused</c>, and a page of the application's own is taken only when
    /// <see cref="Origins"/> names it. An entry with a port, an empty one, one that is no host, and <c>*</c> beside another
    /// are an <see cref="ArgumentException"/> as the transport is built. A server reached by a name,
    /// a public one, one behind a proxy that keeps the <c>Host</c>, a service reached by its name in
    /// a cluster, names it here, or refuses it 403, <c>host-refused</c>, which a page's WebSocket
    /// cannot read and the transport tells through <see cref="WebSocketTransportServer.Refusal"/>.
    /// </summary>
    public IReadOnlyList<string>? Hosts { get; init; }

    /// <summary>
    /// The origins an upgrade that sends an <c>Origin</c> may come from besides the server's own,
    /// <c>http://</c> or <c>https://</c> followed by its request's authority when its host is taken
    /// by name, never by <c>*</c>, each compared exactly,
    /// checked once its version and its form are a handshake's: none by default. No same-origin
    /// policy guards an upgrade, so a page of an origin named here is served outright. A WebSocket
    /// answers no CORS, which no browser asks of an upgrade. Each is an origin as RFC 6454 §6.2
    /// serializes it; <c>*</c>, which no origin is, <c>null</c>, which a browser sends for every page
    /// with no origin of its own, a sandboxed frame of any site among them, and any other entry are
    /// an <see cref="ArgumentException"/> as the transport is built.
    /// </summary>
    public IReadOnlyList<string> Origins { get; init; } = [];

    /// <summary>
    /// The proxies it believes an upgrade's <c>X-Forwarded-For</c> from (spec 15.12): none by
    /// default, the loopback among them. Each is an IP address written bare, as a server listens on
    /// one, or a network, that address, <c>/</c> and its prefix's length (RFC 4632 §3.1, RFC 4291
    /// §2.3), from 1, its bits past the prefix zero: <c>10.0.0.0/8</c>, or a compose network's, for a
    /// proxy in a container or an ingress; <c>127.0.0.1</c> for one on this machine. A name, a
    /// network of prefix 0, which would trust what every client writes, and any other entry are an
    /// <see cref="ArgumentException"/> as the transport is built. While the address reached is one
    /// they hold, the next entry of the field from the right is the client's, when it is an address,
    /// bare or in RFC 7239 §6's node forms, its port dropped; any other entry ends the walk, so what a
    /// client wrote to the left of its own proxy is never read. No <c>Forwarded</c> is read. The
    /// client's address so read names its connection, <c>ip=</c> in its handle, and its refusals; its
    /// port is the socket's, the nearest proxy's connection's behind one. A proxy it neither names
    /// nor counts (<see cref="UnnamedProxies"/>) is a client as any other: every client behind it is
    /// named by its address.
    /// </summary>
    public IReadOnlyList<string>? TrustedProxies { get; init; }

    /// <summary>
    /// How many proxies on every path to it <see cref="TrustedProxies"/> does not name (spec 15.12):
    /// one each for a proxy whose addresses its platform does not publish, a PaaS router among them;
    /// a proxy whose addresses are published — Google Cloud's global load balancer, Cloudflare, an
    /// AWS ALB's VPC — is named, never counted. From 0, by default, to 8; any other is an
    /// <see cref="ArgumentOutOfRangeException"/> as the transport is built. The walk spends one on an
    /// address the list does not hold, none on one it holds, wherever it stands, and stops where
    /// neither remains: unlike a count of every hop, Envoy's <c>xff_num_trusted_hops</c> or
    /// Express's <c>trust proxy</c> n, a proxy both named and counted gives the client an entry it
    /// wrote. A count is believed as told: a request that reaches the server by a path with fewer
    /// such proxies, straight to its socket or past one it counts, is read by entries its client
    /// wrote, so a server so reachable names its proxies instead.
    /// </summary>
    public int UnnamedProxies { get; init; }

    /// <summary>
    /// The connections it holds at once, an upgrade taking its place as it is judged, before its
    /// handshake completes: 10,000 by default; past them, an upgrade is refused 503, <c>busy</c>
    /// (spec 15.2, step 8). A whole number above 0; any other is an
    /// <see cref="ArgumentOutOfRangeException"/> as the transport is built.
    /// </summary>
    public int MaximumConnections { get; init; } = 10_000;

    /// <summary>
    /// The connections one address holds at once, the client's address read as
    /// <see cref="TrustedProxies"/> says: 64 by default; past them, an upgrade is refused 503,
    /// <c>busy</c> (spec 15.2, step 8; 15.12). Behind a proxy it neither names nor counts, every
    /// client is the proxy's address, and the 65th is refused. A whole number above 0; any other is
    /// an <see cref="ArgumentOutOfRangeException"/> as the transport is built.
    /// </summary>
    public int MaximumConnectionsPerAddress { get; init; } = 64;

    /// <summary>
    /// The slowest a client may take what waits for its socket, in bytes a second, once
    /// <see cref="SendGracePeriod"/> passed: 240 by default, Kestrel's <c>MinResponseDataRate</c>
    /// (spec 15.12). Each envelope of <i>S</i> bytes moves the connection's deadline to the later of
    /// now plus the longer of the grace and <i>S</i> at this rate, and the deadline before plus
    /// <i>S</i> at this rate; a socket that still holds anything past it, checked each second, drops
    /// the connection, its close unclean, reported through
    /// <see cref="WebSocketTransportServer.Error"/> naming the bound. 0 holds none, on a network the
    /// application trusts; below 0 is an <see cref="ArgumentOutOfRangeException"/> as the transport is
    /// built. On its platform's clock, as what it bounds is the platform's socket.
    /// </summary>
    public int MinimumSendBytesPerSecond { get; init; } = ServerBounds.MinimumSendBytesPerSecond;

    /// <summary>
    /// The least time an envelope is given to be taken by its socket: 5 seconds by default; from 1
    /// to 2³¹ − 1 milliseconds, rounded to the nearest whole one; zero and infinite are refused (spec
    /// 15.12). On its platform's clock.
    /// </summary>
    public TimeSpan SendGracePeriod { get; init; } = ServerBounds.SendGracePeriod;

    /// <summary>
    /// What waits for a client's socket at most, in bytes: an envelope that would take it past this
    /// drops the connection, its close unclean, reported through
    /// <see cref="WebSocketTransportServer.Error"/> naming the bound (spec 15.12). A backstop above
    /// what a peer that keeps every rule can be owed at once — the answers to the calls it has
    /// answered, the server's commands to it, the transfers it receives, two envelopes of the
    /// server's own — which a server's facade draws from its router's limits; a transport built
    /// alone takes the default limits', 184,551,424. A whole number above 0; any other is an
    /// <see cref="ArgumentOutOfRangeException"/> as the transport is built.
    /// </summary>
    public long? MaximumUnsentBytes { get; init; }

    /// <summary>
    /// How long an upgrade's head may take to come whole, and a socket may go before it: 30 seconds
    /// by default (spec 15.12). A head is Kestrel's <c>RequestHeadersTimeout</c>, which holds it
    /// and answers 408, unmarked, on its heartbeat, up to 2 seconds past it and later as the
    /// heartbeat runs late, or before it on a kept connection once a heartbeat is held over a
    /// second; a socket silent from its open Kestrel's <c>KeepAliveTimeout</c>, which closes it
    /// without a word on the same heartbeat, and none is kept past a refusal. An upgraded socket is
    /// its heartbeat's alone.
    /// From 1 to 2³¹ − 1 milliseconds, rounded to the nearest whole one; zero and infinite are
    /// refused. On the real clock, as the platform's parser holds it.
    /// </summary>
    public TimeSpan HeadersTimeout { get; init; } = ServerBounds.HeadersTimeout;

    /// <summary>
    /// The bytes its connections hold of messages partway, together, the spec's
    /// <c>messageBytesBudget</c>: 268,435,456 by default (spec 15.12). Each byte read from a message's
    /// first head to the end of its last frame is charged as it comes, the control frames between
    /// them among it, and each head 128 more once whole; never what a head announces. A charge that
    /// would pass it casts off connections, as few as fit it: the one whose message holds the most
    /// first, then, among equal sums, the one whose message began first, the asking one only when it
    /// comes first. Each fails with 1013, reported
    /// through <see cref="WebSocketTransportServer.Error"/> naming the bound. A whole number above 0;
    /// any other is an <see cref="ArgumentOutOfRangeException"/> as the transport is built.
    /// </summary>
    public long MessageBytesBudget { get; init; } = ServerBounds.MessageBytesBudget;

    /// <summary>
    /// The frames a message takes at most, the spec's <c>maximumMessageFrames</c>: 16,384 by
    /// default, and never without end (spec 15.3). The head of the frame past them, an empty one
    /// counting, fails its connection with 1008, reported through
    /// <see cref="WebSocketTransportServer.Error"/> naming the bound. A whole number above 0; any
    /// other is an <see cref="ArgumentOutOfRangeException"/> as the transport is built.
    /// </summary>
    public int MaximumMessageFrames { get; init; } = FrameMeter.MaximumMessageFrames;

    /// <summary>
    /// The slowest a message may come, in bytes of payload a second, once <see cref="BodyGracePeriod"/>
    /// passed since its first byte: 240 by default (spec 15.12). One that brought <i>R</i> bytes, and
    /// none more, by its first byte plus the longer of the grace and <i>R</i> at this rate fails its
    /// connection with 1008, reported through <see cref="WebSocketTransportServer.Error"/> naming the
    /// bound; heads, masks and control frames count for nothing. Its clock runs while its router
    /// paused it and it reads a message on (docs/support.md). A whole number above 0; any other is an
    /// <see cref="ArgumentOutOfRangeException"/> as the transport is built.
    /// </summary>
    public int MinimumBodyBytesPerSecond { get; init; } = ServerBounds.MinimumBodyBytesPerSecond;

    /// <summary>
    /// How long a message comes before its rate is held: 5 seconds by default; from 1 to 2³¹ − 1
    /// milliseconds, rounded to the nearest whole one; zero and infinite are refused (spec 15.12). On
    /// the server's clock, <see cref="Clock"/>.
    /// </summary>
    public TimeSpan BodyGracePeriod { get; init; } = ServerBounds.BodyGracePeriod;

    /// <summary>
    /// The procedures each of its connections takes, by their addresses (spec 9.11): a request to
    /// any other, which names no destination, is answered as one to no resolver,
    /// <c>SERVICE_UNKNOWN</c> or <c>PROCEDURE_UNKNOWN</c>, before its credential, its admission and
    /// its payload. None takes every procedure; empty, none. An address of service 0 or of
    /// procedure 0 is an <see cref="ArgumentException"/> as the transport is built, and one named
    /// twice is one (spec 9.12).
    /// </summary>
    public IReadOnlyCollection<ProcedureAddress>? Procedures { get; init; }
}

/// <summary>
/// A transport server over WebSocket connections, on Kestrel: one envelope per binary message, a
/// connection named <c>type=WS;ip=…;port=…;ordinal=…</c>, by its client's address, read past the
/// proxies it trusts (<see cref="WebSocketTransportServerOptions.TrustedProxies"/>), its peer's port
/// and the rank it was taken at, from 1, never reset, so no handle is given twice (spec 15.1); a
/// client over IPv4 to a dual-stack listener named by its IPv4 address; each pinged once silent for <see
/// cref="WebSocketTransportServerOptions.Heartbeat"/>. A text message is delivered as text, which
/// a router reports. What goes out to one connection goes in order, one message at a time. It goes
/// from <see cref="ReadyState.Uninitialized"/> through Connecting and Open to Closing and Closed,
/// and starts again once Closed. A request it does not upgrade it refuses in the order spec 15.2
/// states, each refusal of its own marked as <see cref="WebSocketRefusals"/> names it: a host not
/// taken, 403; a method but GET or HEAD, 405; a request that asks no WebSocket, or a version but
/// 13, 426; a malformed upgrade, 400; an origin not taken, 403; and, past its connections in all
/// or of its address, or once its stop began, one it would take, 503, busy. An upgrade that carries no <c>Origin</c> carries its <c>Authorization</c>,
/// trimmed, beside every envelope of its connection, which a request presenting
/// <see cref="CredentialScheme.Elsewhere"/> stands for (spec 15.2); one that carries an
/// <c>Origin</c>, a page's, carries none; nothing is carried toward a client.
/// </summary>
public sealed class WebSocketTransportServer : IServerTransport, IAsyncDisposable
{
    // what one read of a refused body still coming takes, dropped
    private const int LingerReadBytes = 65_536;

    private readonly WebSocketTransportServerOptions _options;
    // * the platform's clock its own bounds of a platform run on: its close timeout, its pace and
    // its linger
    private readonly TimeProvider _platform;
    private readonly TimeProvider _clock;
    // what its connections hold of messages partway, together (spec 15.12)
    private readonly MessageBudget _budget;
    // the networks of the proxies it believes X-Forwarded-For from
    private readonly ProxyTrust _proxyTrust;
    // the procedures each of its connections takes; none, every one
    private readonly FrozenSet<ProcedureAddress>? _procedures;
    // each connection, and its end as the server tells it: gone from the handles, its close raised
    private readonly ConcurrentDictionary<string, Held> _connections = new();
    // its ready state, and the guards around its start and its stop, as every transport server's
    private readonly TransportServerLife _life = new();
    private WebApplication? _application;

    // whether its connections are secure: as its application says what stands in front of it, or,
    // when it says nothing, bound to the loopback as it starts, since it takes no TLS of its own
    private volatile bool _isSecure;
    // how many connections were taken, which ranks each, its handle by it: the dictionary keeps no order
    private long _arrivals;
    // how its events are told: what a listener throws is reported through Error, with its connection
    private readonly ListenerGuard _listeners;

    // the places its connections hold, in all and by address, each taken as its upgrade is judged and
    // given back as its connection ends; touched under the lock
    private readonly Lock _gate = new();
    private readonly Dictionary<string, int> _perAddress = [];
    private int _places;

    /// <summary>
    /// A transport server, not yet listening, its heartbeat and close timeout held: one no timer
    /// holds is an <see cref="ArgumentOutOfRangeException"/>; an entry of its hosts, origins or
    /// trusted proxies none takes, an <see cref="ArgumentException"/> naming it; procedures it takes
    /// out of their range, an <see cref="ArgumentException"/> (spec 9.12); a message bound off its
    /// range, an <see cref="ArgumentException"/> (spec 15.3).
    /// </summary>
    public WebSocketTransportServer(WebSocketTransportServerOptions? options = null)
    {
        var given = options ?? new WebSocketTransportServerOptions();

        ServerBounds.AssertCount((nameof(WebSocketTransportServerOptions.MaximumConnections), given.MaximumConnections));
        ServerBounds.AssertCount((nameof(WebSocketTransportServerOptions.MaximumConnectionsPerAddress), given.MaximumConnectionsPerAddress));
        WebSocketConnection.AssertMessageBytes(given.MaximumMessageBytes ?? LimitDefaults.MaximumEnvelopeBytes, WebSocketConnection.MessageBytesFloor);
        ServerBounds.AssertCountOrNone((nameof(WebSocketTransportServerOptions.MinimumSendBytesPerSecond), given.MinimumSendBytesPerSecond));
        ServerBounds.AssertCount((nameof(WebSocketTransportServerOptions.MaximumUnsentBytes), given.MaximumUnsentBytes ?? 1));
        ServerBounds.AssertCount((nameof(WebSocketTransportServerOptions.MessageBytesBudget), given.MessageBytesBudget));
        ServerBounds.AssertCount((nameof(WebSocketTransportServerOptions.MaximumMessageFrames), given.MaximumMessageFrames));
        ServerBounds.AssertCount((nameof(WebSocketTransportServerOptions.MinimumBodyBytesPerSecond), given.MinimumBodyBytesPerSecond));
        _procedures = ProceduresTaken.Of(given.Procedures, ("a WebSocket transport server", nameof(options)));
        HostsAndOrigins.AssertHosts(given.Hosts, nameof(WebSocketTransportServerOptions.Hosts));
        HostsAndOrigins.AssertOrigins(given.Origins, nameof(WebSocketTransportServerOptions.Origins));
        _proxyTrust = Bead.TrustedProxies.TrustOf(
            (given.TrustedProxies, nameof(WebSocketTransportServerOptions.TrustedProxies)),
            (given.UnnamedProxies, nameof(WebSocketTransportServerOptions.UnnamedProxies)));
        _options = given with
        {
            Heartbeat = WebSocketConnection.AssertHeartbeat(given.Heartbeat, nameof(WebSocketTransportServerOptions.Heartbeat)),
            CloseTimeout = WebSocketConnection.AssertCloseTimeout(given.CloseTimeout, nameof(WebSocketTransportServerOptions.CloseTimeout)),

            // ! never refused: what waits for a socket, and a head, bounded by nothing would hold
            // their socket for ever (spec 15.12)
            SendGracePeriod = Clocks.AssertHeldFinite(
                (nameof(WebSocketTransportServerOptions.SendGracePeriod), nameof(WebSocketTransportServerOptions.SendGracePeriod)),
                given.SendGracePeriod),
            HeadersTimeout = Clocks.AssertHeldFinite(
                (nameof(WebSocketTransportServerOptions.HeadersTimeout), nameof(WebSocketTransportServerOptions.HeadersTimeout)),
                given.HeadersTimeout),
            BodyGracePeriod = Clocks.AssertHeldFinite(
                (nameof(WebSocketTransportServerOptions.BodyGracePeriod), nameof(WebSocketTransportServerOptions.BodyGracePeriod)),
                given.BodyGracePeriod),
        };
#pragma warning disable RS0030 // the platform's clock, read where the stack starts and held there
        _platform = _options.Platform ?? TimeProvider.System;
#pragma warning restore RS0030
        _clock = _options.Clock ?? _platform;
        _budget = new MessageBudget(_options.MessageBytesBudget);
        _isSecure = _options.Secure ?? false;
        _listeners = new ListenerGuard((reason, connectionHandle) =>
        {
            ListenerGuard.TellError(Error, (reason, connectionHandle));
        });
    }

    /// <inheritdoc/>
    public event Action<string>? Connection;

    /// <inheritdoc/>
    public event Action<TransportMessage, string>? Message;

    /// <inheritdoc/>
    public event Action<bool, string>? Close;

    /// <summary>
    /// Each refusal it judges of its own at its address (spec 15.1), every one an upgrade's as it
    /// arrives, in the order spec 15.2 states, a stop's 503 among them, each marked; never what HTTP
    /// refuses of its own, unmarked. Told as the refusal is written, and built only when a listener
    /// listens.
    /// </summary>
    public event Action<TransportServerRefusal>? Refusal;

    /// <summary>
    /// What went wrong on a connection, with its handle (spec 15.1): a protocol error on it, a frame
    /// head RFC 6455 forbids among them, failed with 1002, a <see cref="WebSocketException"/>; a
    /// bound it is dropped behind, or a message it is failed for, too slow, 1008, or cast off by
    /// <see cref="WebSocketTransportServerOptions.MessageBytesBudget"/>, 1013, an
    /// <see cref="IOException"/>; or a message past its
    /// <see cref="WebSocketTransportServerOptions.MaximumMessageBytes"/>, 1009, or its
    /// <see cref="WebSocketTransportServerOptions.MaximumMessageFrames"/>, 1008, an
    /// <see cref="InvalidDataException"/>; each naming the bound in the spec's spelling and its
    /// value; each told once, as its connection ends, its close begun, before its unclean
    /// <see cref="Close"/>, so a listener that throws keeps nothing open. Or what a listener of its
    /// events threw, as it threw, the transport going on as if it returned. Never a peer that drops
    /// without its closing handshake, its TCP connection ended or reset, which its unclean
    /// <see cref="Close"/> tells, nor a peer its heartbeat drops, nor its own abort of a peer that
    /// never answered a close within <see cref="WebSocketTransportServerOptions.CloseTimeout"/>. With
    /// no handle for a throw of a <see cref="Refusal"/> listener alone, which names no
    /// connection; never the server's own failure, as the TypeScript side's can be: Kestrel tells a
    /// failure after it listens only to its logs.
    /// </summary>
    public event Action<Exception, string?>? Error;

    /// <summary>Each application a start builds, as it is built: the tests' way to see it disposed.</summary>
    internal event Action<WebApplication>? Built;

    /// <summary>What a start awaits once its host listens, before it settles: the tests' way to hold it there.</summary>
    internal Func<Task>? Bound { get; set; }

    /// <summary>
    /// Each stop, once its application is gone: the tests' way to make one throw, as the TypeScript
    /// side's tests make their transport's stop throw.
    /// </summary>
    internal event Action? Stopped;

    /// <summary>
    /// What a connection is made of, from the socket accepted and the handle drawn for it: the
    /// tests' way to give one a socket of theirs.
    /// </summary>
    internal Func<WebSocket, string, (WebSocket Socket, string ConnectionHandle)>? Accepted { get; init; }

    /// <summary>
    /// How a start on <c>localhost</c> draws its port and binds the IPv6 loopback: the tests' way to
    /// draw a port another socket holds there, and to start where it is absent.
    /// </summary>
    internal LoopbackBinding Loopback { get; init; } = new();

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
    /// What waits for a client's socket at most: the option given, or what a peer that keeps every
    /// rule can be owed at once under the default limits, which a transport built alone takes.
    /// </summary>
    internal long MaximumUnsentBytes
    {
        get
        {
            return _options.MaximumUnsentBytes ?? UnsentBytesOf(RouterLimits.Default);
        }
    }

    /// <summary>Where it is in its life: Uninitialized until its first start.</summary>
    public ReadyState ReadyState
    {
        get
        {
            return _life.ReadyState;
        }
    }

    /// <summary>Its type, <see cref="TransportTypes.WebSocket"/>, which every handle it draws begins with.</summary>
    public string Type
    {
        get
        {
            return TransportTypes.WebSocket;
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

    /// <summary>The handles of the connections open right now.</summary>
    public IReadOnlyCollection<string> ConnectionHandles
    {
        get
        {
            return [.. _connections.Keys];
        }
    }

    /// <summary>
    /// The connections open right now, in the order they came, as a copy: each what its connection
    /// looked like then, without its socket.
    /// </summary>
    public IReadOnlyList<TransportServerClient> Clients
    {
        get
        {
            return [.. _connections.Values.OrderBy((held) =>
            {
                return held.Arrival;
            }).Select((held) =>
            {
                return held.Client;
            })];
        }
    }

    /// <summary>
    /// What it holds, at the ceilings it has: the connections, counted, and the connections the
    /// busiest address holds, which its health warns on before a proxy it was not told of is refused
    /// <c>busy</c>; what waits for their sockets; what they hold of messages partway,
    /// <c>messageBytes</c>, under <see cref="WebSocketTransportServerOptions.MessageBytesBudget"/>;
    /// and their handles — never to leave the process — which a server sets its own layers against.
    /// </summary>
    public Gauges Gauges()
    {
        var connectionHandles = _connections.Keys;
        long largest;

        lock (_gate)
        {
            largest = _perAddress.Values.DefaultIfEmpty().Max();
        }

        var unsent = _connections.Values.Select((held) =>
        {
            return held.Connection.UnsentBytes;
        }).ToList();

        return Bead.Gauges.Of(
            new Dictionary<string, long>
            {
                ["connections"] = connectionHandles.Count,
                ["largestAddressConnections"] = largest,
                ["largestUnsentBytes"] = unsent.DefaultIfEmpty().Max(),
                ["messageBytes"] = _budget.Charged,
                ["unsentBytes"] = unsent.Sum(),
            },
            connectionHandles) with
        {
            Ceilings = new Dictionary<string, long>
            {
                ["connections"] = _options.MaximumConnections,
                ["largestAddressConnections"] = _options.MaximumConnectionsPerAddress,
                ["largestUnsentBytes"] = MaximumUnsentBytes,
                ["messageBytes"] = _options.MessageBytesBudget,
            },
        };
    }

    /// <summary>
    /// Listens, and gives where. Refused with an <see cref="ObjectDisposedException"/> once disposed,
    /// its state kept; then with an <see cref="InvalidOperationException"/> unless Uninitialized or
    /// Closed — a second start even while the first is under way; one that fails ends Closed, ready
    /// to start again. It takes no connection before it settled. It fails with an
    /// <see cref="IOException"/> when a stop or a dispose comes as it starts, once that settled, its
    /// port free.
    /// </summary>
    public Task<TransportServerAddress> Start(TransportServerStartOptions? options = null)
    {
        var start = options ?? new TransportServerStartOptions();

        return _life.Start(
            (ending) =>
            {
                return Starting((start, ending));
            },
            start.CancellationToken);
    }

    /// <summary>
    /// Closes every connection with 1001, going away, each within its close timeout and its close
    /// raised, then stops listening; it ends Closed, even when it throws. It settles at once when
    /// Uninitialized or Closed; a second stop, or one from a close listener, shares the stop under
    /// way; one that comes as it starts ends that start, which fails with an
    /// <see cref="IOException"/>.
    /// </summary>
    public Task Stop()
    {
        return _life.Stop(Stopping);
    }

    // listens where it is told, localhost on both loopbacks, and gives where
    private async Task<TransportServerAddress> Starting((TransportServerStartOptions Start, CancellationToken Token) call)
    {
        var (start, cancellationToken) = call;

        // ! an IP address by RFC 3986's grammar before the platform's parser reads it: it takes 0 for
        // 0.0.0.0, every interface, and 127.1, octal, hexadecimal and a zone besides
        HostsAndOrigins.AssertAddress(start.Address, nameof(TransportServerStartOptions.Address));

        var ((application, port), address) = start.Address == Loopbacks.Localhost
            ? await Loopbacks.Bind(
                (listening) =>
                {
                    return Serving(listening, cancellationToken);
                },
                Loopback with { Port = start.Port, FindOpenPort = start.FindOpenPort })
            : (await Serving(([IPAddress.Parse(start.Address)], start.FindOpenPort ? 0 : start.Port), cancellationToken), start.Address);

        _isSecure = _options.Secure ?? TransportSecurity.IsSecure((false, address));
        _application = application;

        if (Bound is { } held)
        {
            await held();
        }

        return new TransportServerAddress(address, port);
    }

    // builds an application on the addresses and the port given and starts it, and gives the port
    // it listens on; what a failed start built goes with it
    private async Task<(WebApplication Application, int Port)> Serving((IReadOnlyList<IPAddress> Addresses, int Port) listening, CancellationToken cancellationToken)
    {
        WebApplication? application = null;

        try
        {
            var builder = WebApplication.CreateSlimBuilder();

            // ! Kestrel's socket transport reads a connection on below its gate, a paused one's
            // among them: bounded at 64 KiB, so a paused connection holds its gate's buffer, charged,
            // and 64 KiB more at most, uncharged (spec 15.12)
            builder.WebHost.UseSockets((sockets) =>
            {
                sockets.MaxReadBufferSize = ServerBounds.SocketReadBufferBytes;
            });
            builder.Services.AddSingleton<IHostLifetime, QuietHostLifetime>();
            builder.Logging.ClearProviders();
            builder.Services.Configure<HostOptions>((host) =>
            {
                host.ShutdownTimeout = _options.CloseTimeout;
            });
            builder.WebHost.ConfigureKestrel((kestrel) =>
            {
                foreach (var address in listening.Addresses)
                {
                    kestrel.Listen(address, listening.Port);
                }

                kestrel.AddServerHeader = false;
                kestrel.RequestHeaderEncodingSelector = RequestFields.EncodingOf;

                // * an origin server MUST take an absolute-form target's authority over its Host (RFC
                // 9112 §3.2.2), where Kestrel refuses 400 a Host that differs from it by default
                kestrel.AllowHostHeaderOverride = true;

                // * a head is the platform's parser's, which no Bead code sees until it is whole:
                // answered 408 on Kestrel's heartbeat, which arms its deadline a heartbeat late, a
                // head up to 2 seconds past its time, and later as the heartbeat runs late (spec
                // 15.12, docs/support.md)
                kestrel.Limits.RequestHeadersTimeout = _options.HeadersTimeout;

                // * a socket reads its upgrade's head whole within it, from its open, or is closed
                // without a word (spec 15.12); an upgraded one is the heartbeat's
                kestrel.Limits.KeepAliveTimeout = _options.HeadersTimeout;
            });
            application = builder.Build();
            Built?.Invoke(application);

            // * ahead of the WebSocket middleware, so each upgrade's stream is read through its gate
            // and its meter
            application.Use((context, next) =>
            {
                return ReadGate.Gating(context, (next, MeterOf));
            });
            application.UseWebSockets(new WebSocketOptions
            {
                KeepAliveInterval = Timeout.InfiniteTimeSpan,
                KeepAliveTimeout = Timeout.InfiniteTimeSpan,
            });
            application.Run(Accept);
            await application.StartAsync(cancellationToken);

            var addresses = application.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()
                ?? throw new InvalidOperationException("Kestrel says nothing of where it listens");

            return (application, new Uri(addresses.Addresses.First()).Port);
        }
        catch
        {
            if (application is not null)
            {
                await application.DisposeAsync();
            }

            throw;
        }
    }

    /// <summary>
    /// Closes a connection with 1000, within its close timeout, and settles once it is gone, its
    /// close raised; false when it held none by that handle.
    /// </summary>
    public async Task<bool> CloseConnection(string connectionHandle)
    {
        if (!_connections.TryGetValue(connectionHandle, out var held))
        {
            return false;
        }

        await Closing(held, WebSocketCloseStatus.NormalClosure);

        return true;
    }

    /// <summary>As <see cref="Stop"/>, by the name every server's transport has.</summary>
    public Task Shutdown()
    {
        return Stop();
    }

    /// <summary>
    /// Nothing is carried toward a client (spec 15.2): a command presenting
    /// <see cref="CredentialScheme.Elsewhere"/> fails before it goes. What its upgrade carried goes
    /// the other way alone, beside every envelope its client sends.
    /// </summary>
    public bool CarriesCredential(string connectionHandle)
    {
        return false;
    }

    /// <summary>
    /// Whether a connection is secure (spec 13.4): as <see cref="WebSocketTransportServerOptions.Secure"/>
    /// says, when given; otherwise judged from its listener, never from what a name resolves to,
    /// bound to a loopback address, since it takes no TLS of its own.
    /// </summary>
    public bool IsSecure(string connectionHandle)
    {
        return _isSecure;
    }

    /// <summary>Whether it was given the procedures its connections take (spec 9.11).</summary>
    public bool NamesProcedures()
    {
        return _procedures is not null;
    }

    /// <summary>
    /// Whether a connection takes a procedure: one of those it was given, the same for every
    /// connection; every one when it was given none (spec 9.11).
    /// </summary>
    public bool TakesProcedure(string connectionHandle, ProcedureAddress address)
    {
        return ProceduresTaken.Takes(_procedures, address);
    }

    /// <summary>
    /// Pauses a connection (spec 15.12): its socket read no more, a message partway read to its end
    /// and held, one at most, so TCP's window paces its peer (RFC 9293 §3.8.6); one this side closes
    /// reads on to its peer's Close. Nothing for a connection it does not hold.
    /// </summary>
    public void Pause(string connectionHandle)
    {
        // ! the connection's own lock alone, never held as it delivers
        if (_connections.TryGetValue(connectionHandle, out var held))
        {
            held.Connection.Pause();
        }
    }

    /// <summary>
    /// Resumes a connection: what it held delivered, then each message as it comes, from its read's
    /// own step. Nothing for a connection it does not hold.
    /// </summary>
    public void Resume(string connectionHandle)
    {
        if (_connections.TryGetValue(connectionHandle, out var held))
        {
            held.Connection.Resume();
        }
    }

    /// <summary>
    /// Hands the bytes of <paramref name="message"/> to its connection, as binary; what goes to a
    /// connection not open goes nowhere, and says nothing. A text message, which is no envelope, is
    /// an <see cref="ArgumentException"/>, whichever connection it is given for (spec 15.1).
    /// </summary>
    public Task Send(TransportMessage message, string connectionHandle)
    {
        if (message.IsText)
        {
            return Task.FromException(new ArgumentException(WebSocketConnection.TextRefused, nameof(message)));
        }

        // as the TypeScript side's: what goes to a connection not open goes nowhere, and says nothing,
        // for the router refuses what is for a connection it does not hold itself
        return _connections.TryGetValue(connectionHandle, out var held) && held.Connection.Socket.State == WebSocketState.Open
            ? held.Connection.Send(message.Bytes)
            : Task.CompletedTask;
    }

    /// <summary>
    /// Stops it, as <see cref="Stop"/>, then ends it for good (decision 0003): a start after it is
    /// its application's misuse, an <see cref="ObjectDisposedException"/>, its state kept; a later
    /// dispose settles with the first.
    /// </summary>
    public async ValueTask DisposeAsync()
    {
        await _life.Dispose(Stopping);
    }

    // closes a connection, and settles once the server told its end, as the TypeScript side's close
    // resolves once the server's own close listener ran
    private static async Task Closing(Held held, WebSocketCloseStatus status)
    {
        await held.Connection.Close(status);
        await held.Closed;
    }

    // every connection closed, going away, then its application stopped
    private async Task Stopping()
    {
        try
        {
            var application = Interlocked.Exchange(ref _application, null);

            await Task.WhenAll(_connections.Values.Select((held) =>
            {
                return Closing(held, WebSocketCloseStatus.EndpointUnavailable);
            }));

            if (application is not null)
            {
                try
                {
                    await application.StopAsync();
                }
                finally
                {
                    await application.DisposeAsync();
                }
            }

            Stopped?.Invoke();
        }
        finally
        {
            _connections.Clear();
        }
    }

    /// <summary>
    /// What a peer that keeps every rule can be owed at once on a connection under
    /// <paramref name="limits"/> (spec 15.12): the answers to the calls it has answered, each of a
    /// chunk, the server's own commands to it, as many, the transfers it receives, each a window, and
    /// two envelopes of the server's own besides, as an HTTP outbox holds.
    /// </summary>
    internal static long UnsentBytesOf(RouterLimits limits)
    {
        return ServerBounds.UnsentBytesOf(limits);
    }


    // * an upgrade's meter (decision 0056): its frames judged at their heads, its messages partway
    // charged to the budget its connections share and held to the rate, on the server's clock
    private FrameMeter MeterOf()
    {
        return new FrameMeter(new FrameMeter.MeterOptions
        {
            MaximumMessageBytes = MaximumMessageBytes,
            MaximumMessageFrames = _options.MaximumMessageFrames,
            IsServer = true,
            Budget = _budget,
            Rate = new FrameMeter.RateOptions
            {
                MinimumBodyBytesPerSecond = _options.MinimumBodyBytesPerSecond,
                BodyGracePeriod = _options.BodyGracePeriod,
                Clock = _clock,
            },
        });
    }

    // * a place taken as an upgrade is judged, before its handshake completes, under the lock, so
    // upgrades that cross take no more places than are left; none past either bound, nor before its
    // start settled, nor once a stop began (spec 15.2, step 8)
    private bool TakePlace(string address)
    {
        lock (_gate)
        {
            if (!_life.IsOpen || _places >= _options.MaximumConnections || _perAddress.GetValueOrDefault(address) >= _options.MaximumConnectionsPerAddress)
            {
                return false;
            }

            _places += 1;
            _perAddress[address] = _perAddress.GetValueOrDefault(address) + 1;

            return true;
        }
    }

    // a place given back, once, as its upgrade failed or its connection ended
    private void GivePlaceBack(Place place)
    {
        if (!place.Give())
        {
            return;
        }

        var address = place.Address;

        lock (_gate)
        {
            _places -= 1;

            if (_perAddress[address] == 1)
            {
                _perAddress.Remove(address);
            }
            else
            {
                _perAddress[address] -= 1;
            }
        }
    }

    // a place an upgrade took for its address, given back once whichever way its connection ends
    private sealed class Place(string address)
    {
        private int _given;

        public string Address { get; } = address;

        public bool Give()
        {
            return Interlocked.Exchange(ref _given, 1) == 0;
        }
    }

    // the client's address, in its one form: the socket's, walked past each proxy it trusts through
    // the upgrade's X-Forwarded-For, its lines joined by commas, from the right
    private string? AddressOf(HttpContext context)
    {
        if (context.Connection.RemoteIpAddress is not { } remote)
        {
            return null;
        }

        var forwarded = context.Request.Headers["x-forwarded-for"];

        return Bead.TrustedProxies.ClientAddressOf(remote, (FieldLines.JoinedOf(forwarded), _proxyTrust));
    }

    // a refusal written: its status, its fields, its mark when it has one, its date from the
    // server's clock, and an empty body whose length is written, a HEAD's as its GET's would be;
    // then, marked, told (spec 15.1); its connection closed in stages behind a body still coming
    private async Task Refuse(HttpContext context, HandshakeRefusal refusal)
    {
        var response = context.Response;

        response.StatusCode = refusal.Status;

        foreach (var (name, value) in refusal.Fields)
        {
            response.Headers[name] = value;
        }

        if (refusal.Refusal is { } mark)
        {
            response.Headers[HostsAndOrigins.RefusalHeader] = mark;
        }

        // ! Kestrel keeps the date and the length the application writes: without the length it
        // leaves it out of a HEAD's answer
        response.Headers.Date = _clock.GetUtcNow().ToString("r", CultureInfo.InvariantCulture);
        response.ContentLength = 0;

        // * built only when a listener listens
        if (refusal.Refusal is { } reason && Refusal is { } listeners)
        {
            var (authority, origin) = WebSocketHandshake.ToldOf(context.Request);
            var told = new TransportServerRefusal
            {
                Address = AddressOf(context),
                Authority = authority,
                Origin = origin,
                Port = context.Connection.RemotePort,
                Reason = reason,
                Status = refusal.Status,
            };

            _listeners.Tell(listeners, told);
        }

        await Linger(context);
    }

    // whether a refusal leaves its body still to come behind its close: over HTTP/1, a request that
    // declares a body, a Content-Length past 0 or a Transfer-Encoding, each refusal closing its
    // connection (RFC 9112 §9.6)
    private static bool IsLingering(HttpContext context)
    {
        var request = context.Request;

        return (HttpProtocol.IsHttp10(request.Protocol) || HttpProtocol.IsHttp11(request.Protocol))
            && (request.ContentLength is > 0 || request.Headers.ContainsKey(HeaderNames.TransferEncoding));
    }

    // ! a refusal written before its body is whole closes its socket in stages (spec 15.2, 15.12;
    // RFC 9112 §9.6): flushed alone, since a completion would follow it at once with its socket's
    // close, a reset that erases the refusal its client has not read yet; then what still comes is
    // read and dropped until its client closes or 2 seconds pass, on its platform's clock, since
    // what it waits on is the network's. A body read whole ends at once. Kestrel's connection has no
    // half-close, and a shutdown of its socket races the answer Kestrel still sends: its write side
    // ends with its close, never first
    private async Task Linger(HttpContext context)
    {
        if (!IsLingering(context))
        {
            return;
        }

        using var bounded = new CancellationTokenSource(ServerBounds.Linger, _platform);
        using var lingering = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted, bounded.Token);
        var dropped = new byte[LingerReadBytes];

        try
        {
            await context.Response.StartAsync(context.RequestAborted);
            await context.Response.Body.FlushAsync(context.RequestAborted);

            while (await context.Request.Body.ReadAsync(dropped, lingering.Token) > 0)
            {
                // dropped
            }
        }
        catch (OperationCanceledException) when (!context.RequestAborted.IsCancellationRequested)
        {
            // ! its 2 seconds passed, its client still sending: its socket closed now, where Kestrel
            // would read on a chunked body itself once the refusal returned, then reset it
            context.Abort();
        }
        catch (Exception reason) when (reason is IOException or OperationCanceledException or InvalidOperationException or BadHttpRequestException)
        {
            // its client gone, or its body no more to read
        }
    }

    // a request: one that upgrades becomes a connection, until its socket closes; any other is
    // refused in the order spec 15.2 states, the connection going with the refusal, as the
    // TypeScript side's does, and one it would take once a stop began is refused busy
    private async Task Accept(HttpContext context)
    {
        if (WebSocketHandshake.RefusalOf(context.Request, _options) is { } refusal)
        {
            await Refuse(context, refusal);

            return;
        }

        // ! two guards: what the judgement takes Kestrel upgrades, and its accept throws on any other;
        // and a Unix socket, which Kestrel's configuration may name, tells no address to name a
        // connection by, as the HTTP transport's connect finds
        if (!context.WebSockets.IsWebSocketRequest || AddressOf(context) is not { } address)
        {
            await Refuse(context, WebSocketHandshake.Malformed);

            return;
        }

        var place = new Place(address);

        if (!TakePlace(place.Address))
        {
            await Refuse(context, WebSocketHandshake.Busy);

            return;
        }

        try
        {
            await Upgrade(context, place);
        }
        finally
        {
            GivePlaceBack(place);
        }
    }

    // an upgrade judged and given its place: its connection, until its socket closes
    private async Task Upgrade(HttpContext context, Place place)
    {
        var ip = place.Address;

        // ! an upgrade that carries an Origin is a page's, whose browser writes its own
        // authentication on it as it sends its cookies (Fetch, credentials mode include): it carries
        // none, whatever its Authorization; one from no page carries its Authorization beside every
        // envelope of its connection (spec 15.2)
        var headers = context.Request.Headers;
        var credential = headers.Origin.Count == 0 ? HostsAndOrigins.CredentialOf(headers.Authorization) : null;
        var accepted = await context.WebSockets.AcceptWebSocketAsync();
        var port = context.Connection.RemotePort;

        // * the handle drawn as the connection is taken, by the rank it came at: the client's
        // address and the peer's port, which another connection may share (RFC 9293 §3.4.1), never
        // name it alone, and its port ties it to the network's records
        var arrival = Interlocked.Increment(ref _arrivals);
        var drawnHandle = $"type={TransportTypes.WebSocket};ip={ip};port={port};ordinal={arrival}";
        var (socket, connectionHandle) = Accepted?.Invoke(accepted, drawnHandle) ?? (accepted, drawnHandle);
        var connection = new WebSocketConnection(socket, new WebSocketConnection.Bounds
        {
            MaximumMessageBytes = MaximumMessageBytes,
            CloseTimeout = _options.CloseTimeout,
            Platform = _platform,
            Heartbeat = _options.Heartbeat,
            IsServer = true,
            Pace = new WebSocketConnection.Pacing
            {
                MinimumSendBytesPerSecond = _options.MinimumSendBytesPerSecond,
                SendGracePeriod = _options.SendGracePeriod,
                MaximumUnsentBytes = MaximumUnsentBytes,
            },
            Gate = context.Features.Get<ReadGate>(),
        });
        var closed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var held = new Held
        {
            Arrival = arrival,
            Client = new TransportServerClient { Address = ip, ConnectionHandle = connectionHandle, LastActivity = null, Port = port, Type = TransportTypes.WebSocket },
            Closed = closed.Task,
            Connection = connection,
        };

        // ! no handle is given twice: one already held is a bug of the draw, and the socket goes
        if (!_connections.TryAdd(connectionHandle, held))
        {
            try
            {
                socket.Abort();
            }
            catch (Exception)
            {
                // a socket no connection holds has no error to carry what its abort threw
            }

            throw new InvalidOperationException($"the handle {connectionHandle} names a connection already held");
        }

        // ! a stop that began as this registered, past its snapshot, closes it with its own, going
        // away: its close is sent on its own, the read below driving the handshake to its end, and
        // the host's stop waits on this request until it ends, within its shutdown timeout
        if (!_life.IsOpen)
        {
            _ = connection.Close(WebSocketCloseStatus.EndpointUnavailable);
        }

        // its connection's, one for every envelope it brings
        var clientAddress = new ClientAddress.Ip(ip);
        Exception? failure = null;

        try
        {
            _listeners.Tell(Connection, connectionHandle);
            await connection.Read((message) =>
            {
                held.Client = held.Client with { LastActivity = _clock.GetUtcNow() };
                // * each envelope with its credential, and the address and port of its connection (spec 15.1)
                _listeners.Tell(Message, (message with
                {
                    ClientAddress = clientAddress,
                    Credential = credential,
                    Port = port,
                }, connectionHandle));
            });
        }
        catch (Exception reason) when (reason is WebSocketException or OperationCanceledException or IOException)
        {
            // a socket this side ended of its own, dropped, failed with 1009 or aborted past its close
            // timeout, says nothing more as it goes: its end is told below, once
            if (!connection.IsEndedHere && !IsPeerGone(reason))
            {
                failure = reason;
            }
        }
        finally
        {
            // its end told however its read went: nothing it holds, the write pump or a close, waits
            // on it forever
            connection.End();

            // ! its place given back before its close is told, as the TypeScript side's socket does
            // as it closes: a client that comes again on its close finds that place free
            GivePlaceBack(place);

            try
            {
                Ended(held, (failure ?? FailureOf(connection, connectionHandle), connectionHandle));
            }
            finally
            {
                closed.TrySetResult();
            }
        }
    }

    // what this side ended a connection of its own for, named by its bound in the spec's spelling
    // and its value (spec 15.3, 15.12): a drop, the socket aborted, its I/O cut short; a verdict, a
    // message past a bound, too slow or cast off, or a head RFC 6455 forbids; then what its socket
    // threw as it was aborted; none otherwise
    private static Exception? FailureOf(WebSocketConnection connection, string connectionHandle)
    {
        if (connection.Dropped is { } why)
        {
            return ServerBounds.DroppedOf(connectionHandle, why);
        }

        return connection.FailureOf(connectionHandle) ?? connection.AbortFailure;
    }

    // * a connection's end, told once its read ended, its close or its abort begun: its one error,
    // when it has one, then its close, unclean whenever this side ended it of its own, whatever the
    // peer answered; so a listener of Error that throws stops nothing, and its close is told all
    // the same, what it threw dropped (spec 15.1)
    private void Ended(Held held, (Exception? Failure, string ConnectionHandle) end)
    {
        var (failure, connectionHandle) = end;
        var connection = held.Connection;

        if (failure is not null)
        {
            ListenerGuard.TellError(Error, (failure, connectionHandle));
        }

        // a connection the registry no longer holds tells no close: the stop's clear took it
        if (_connections.TryRemove(new KeyValuePair<string, Held>(connectionHandle, held)))
        {
            var isClean = failure is null && !connection.IsEndedHere && connection.Socket.CloseStatus == WebSocketCloseStatus.NormalClosure;

            _listeners.Tell(Close, (isClean, connectionHandle));
        }
    }

    // ! a peer gone without its closing handshake, its TCP connection ended or reset, is no error on
    // its connection: its unclean close tells it, as the TypeScript side's does. .NET 10 raises each
    // as ConnectionClosedPrematurely, nothing inside it, on Windows as on Linux; a protocol error as
    // Faulted, which is told. So is a peer gone without a word that its heartbeat drops: .NET aborts
    // it past its KeepAliveTimeout, its read meeting Kestrel's ConnectionAbortedException, which this
    // side's own aborts, judged before, meet too
    private static bool IsPeerGone(Exception reason)
    {
        return reason is WebSocketException { WebSocketErrorCode: WebSocketError.ConnectionClosedPrematurely } or ConnectionAbortedException;
    }

    // a connection as the server holds it: its socket's, its end as the server tells it, the rank it
    // came at, and what Clients shows of it
    private sealed class Held
    {
        public required WebSocketConnection Connection { get; init; }

        public required Task Closed { get; init; }

        public required long Arrival { get; init; }

        // replaced whole at each message, never changed: a reader on another thread takes all of it
        public required volatile TransportServerClient Client;
    }
}
