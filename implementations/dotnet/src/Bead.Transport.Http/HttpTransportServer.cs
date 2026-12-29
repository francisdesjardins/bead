using System.Buffers.Binary;
using System.Buffers.Text;
using System.Collections.Frozen;
using System.Globalization;
using System.IO.Pipelines;
using System.Net;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Connections.Features;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.AspNetCore.Server.Kestrel.Https;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Net.Http.Headers;

namespace Bead.Transport.Http;

/// <summary>How an HTTP transport server holds its connections, and what it bounds.</summary>
public sealed record HttpTransportServerOptions
{
    private readonly long _bodyBytesBudget = 268_435_456;

    /// <summary>The bytes of body the exchanges under way may hold together: 256 MiB by default; past it, 503.</summary>
    public long BodyBytesBudget
    {
        get
        {
            return _bodyBytesBudget;
        }
        init
        {
            _bodyBytesBudget = value;
            _given |= HttpPolicyMembers.BodyBytesBudget;
        }
    }

    /// <summary>
    /// How long a request handed on waits for its answer: 5 minutes by default; from 1 to
    /// <see cref="Clocks.LongestTimer"/> milliseconds, rounded to the nearest whole one, or infinite
    /// for none; zero is refused.
    /// </summary>
    public TimeSpan ExchangeTimeout { get; init; } = TimeSpan.FromMinutes(5);

    private readonly IReadOnlyList<string>? _hosts;

    /// <summary>
    /// The hosts a request may name besides those every server takes — <c>localhost</c>, a name
    /// under <c>.localhost</c>, an IPv6 address in brackets and an IPv4 address — each a host
    /// without its port, taken on any port, in any ASCII case, in the form the field carries, an IDN
    /// host in punycode: none besides when none or empty. A request names its host by its
    /// authority: an absolute-form target's, else its <c>Host</c>, which carries HTTP/2's
    /// <c>:authority</c> (spec 15.12). <c>*</c>, alone, takes every host, an empty one and none,
    /// but over HTTP/2 a request with neither <c>:authority</c> nor <c>host</c>, an empty
    /// authority, or a <c>host</c> in two lines, whose stream is
    /// reset, <c>PROTOCOL_ERROR</c>, under any hosts (RFC 9113 §8.3.1),
    /// and makes none of their origins its own: the server's own origin is its request's authority
    /// only when its host is taken by name, one every server takes or one listed here, so under
    /// <c>*</c> a page that rebinds its name to the server's address is refused 403,
    /// <c>origin-refused</c>, and a page of the application's own is taken only when
    /// <see cref="Origins"/> names it. An entry with a port, an empty one, one that is no host, and <c>*</c> beside another are an
    /// <see cref="ArgumentException"/> as the transport is built. A server reached by a name, a
    /// public one, one behind a proxy that keeps the <c>Host</c>, a service reached by its name in a
    /// cluster, names it here, or refuses it 403, <c>host-refused</c>, which the transport tells
    /// through <see cref="HttpTransportServer.Refusal"/>.
    /// </summary>
    public IReadOnlyList<string>? Hosts
    {
        get
        {
            return _hosts;
        }
        init
        {
            _hosts = value;

            // null is none given, as an option left out is
            if (value is not null)
            {
                _given |= HttpPolicyMembers.Hosts;
            }
        }
    }

    /// <summary>
    /// How long a connection may go with no exchange under way: 5 minutes by default; from 1 to
    /// <see cref="Clocks.LongestTimer"/> milliseconds, rounded to the nearest whole one, or infinite
    /// for none; zero is refused.
    /// </summary>
    public TimeSpan InactivityTimeout { get; init; } = TimeSpan.FromMinutes(5);

    private readonly int _maximumBodyBytes = LimitDefaults.MaximumEnvelopeBytes;

    /// <summary>The largest body: a router's largest envelope by default; past it, 413.</summary>
    public int MaximumBodyBytes
    {
        get
        {
            return _maximumBodyBytes;
        }
        init
        {
            _maximumBodyBytes = value;
            _given |= HttpPolicyMembers.MaximumBodyBytes;
        }
    }

    private readonly int _maximumConnections = 10_000;

    /// <summary>The connections drawn at once: 10,000 by default.</summary>
    public int MaximumConnections
    {
        get
        {
            return _maximumConnections;
        }
        init
        {
            _maximumConnections = value;
            _given |= HttpPolicyMembers.MaximumConnections;
        }
    }

    private readonly int _maximumConnectionsPerAddress = 64;

    /// <summary>The connections one address holds at once: 64 by default.</summary>
    public int MaximumConnectionsPerAddress
    {
        get
        {
            return _maximumConnectionsPerAddress;
        }
        init
        {
            _maximumConnectionsPerAddress = value;
            _given |= HttpPolicyMembers.MaximumConnectionsPerAddress;
        }
    }

    private readonly long _maximumOutboxBytes = 2L * LimitDefaults.MaximumEnvelopeBytes;

    /// <summary>
    /// The bytes one connection's outbox holds: two of the largest envelopes by default, and two of
    /// its router's under an HTTP server, unless given; past it, the connection is dropped, reported through <see cref="HttpTransportServer.Error"/> naming
    /// <c>maximumOutboxBytes</c> and its value (spec 15.9).
    /// </summary>
    public long MaximumOutboxBytes
    {
        get
        {
            return _maximumOutboxBytes;
        }
        init
        {
            _maximumOutboxBytes = value;
            IsMaximumOutboxBytesGiven = true;
        }
    }

    // whether MaximumOutboxBytes was given, its default among what may be, so the HTTP server takes
    // two of its router's envelopes for none given
    internal bool IsMaximumOutboxBytesGiven { get; private init; }

    private readonly int _minimumSendBytesPerSecond = ServerBounds.MinimumSendBytesPerSecond;

    /// <summary>
    /// The slowest a client may take an answer, or a listen's batch, in bytes a second, once
    /// <see cref="SendGracePeriod"/> passed: 240 by default, Kestrel's <c>MinResponseDataRate</c>,
    /// which this replaces (spec 15.12). Each answer of <i>S</i> bytes is given the longer of the grace
    /// and <i>S</i> at this rate; one its socket still holds past that is lost, its connection dropped
    /// at both ends and reported through <see cref="HttpTransportServer.Error"/>, naming the bound and
    /// its grace with their values (spec 15.7). 0 holds none, on a network the application trusts;
    /// below 0 is an <see cref="ArgumentOutOfRangeException"/> as the transport is built. On its
    /// platform's clock, as what it bounds is the platform's socket.
    /// </summary>
    public int MinimumSendBytesPerSecond
    {
        get
        {
            return _minimumSendBytesPerSecond;
        }
        init
        {
            _minimumSendBytesPerSecond = value;
            _given |= HttpPolicyMembers.MinimumSendBytesPerSecond;
        }
    }

    private readonly TimeSpan _sendGracePeriod = ServerBounds.SendGracePeriod;

    /// <summary>
    /// The least time an answer is given to be taken by its socket: 5 seconds by default; from 1 to
    /// <see cref="Clocks.LongestTimer"/> milliseconds, rounded to the nearest whole one; zero and
    /// infinite are refused (spec 15.12). On its platform's clock.
    /// </summary>
    public TimeSpan SendGracePeriod
    {
        get
        {
            return _sendGracePeriod;
        }
        init
        {
            _sendGracePeriod = value;
            _given |= HttpPolicyMembers.SendGracePeriod;
        }
    }

    private readonly TimeSpan _headersTimeout = ServerBounds.HeadersTimeout;

    /// <summary>
    /// How long a TLS handshake or a request's head may take to come whole, and a socket may go from
    /// its open with no head: 30 seconds by default (spec 15.12). A head is Kestrel's
    /// <c>RequestHeadersTimeout</c>, which holds it and answers 408, unmarked, on its heartbeat, up
    /// to 2 seconds past it and later as the heartbeat runs late, or before it on a kept connection
    /// once a heartbeat is held over a second; a handshake Kestrel's <c>HandshakeTimeout</c>; a
    /// socket silent from its open a timer of the transport's own, which closes it without a word.
    /// From 1 to <see cref="Clocks.LongestTimer"/> milliseconds, rounded to the nearest whole one;
    /// zero and infinite are refused. On the real clock, as the platform's parser holds it.
    /// </summary>
    public TimeSpan HeadersTimeout
    {
        get
        {
            return _headersTimeout;
        }
        init
        {
            _headersTimeout = value;
            _given |= HttpPolicyMembers.HeadersTimeout;
        }
    }

    /// <summary>
    /// How long a socket may go past its last answer with no head, and an HTTP/2 session with no
    /// answer under way, past which it is closed: <see cref="HeadersTimeout"/>, given or not, by
    /// default (spec 15.12). A socket is Kestrel's <c>KeepAliveTimeout</c>, which closes it without a
    /// word on its heartbeat; an HTTP/2 session a timer of the transport's own, counted from its
    /// handshake's end and again in full from its last answer's end, a PING moving nothing, which
    /// ends it by a GOAWAY. Held as <see cref="HeadersTimeout"/> is; a time longer than its clients,
    /// or the proxy before it, keep an idle socket saves a request from crossing its close.
    /// </summary>
    public TimeSpan? KeepAliveTimeout { get; init; }

    private readonly int _minimumBodyBytesPerSecond = ServerBounds.MinimumBodyBytesPerSecond;

    /// <summary>
    /// The slowest a body may come, in bytes a second, once <see cref="BodyGracePeriod"/> passed since
    /// its head: 240 by default, Kestrel's <c>MinRequestBodyDataRate</c>, which this replaces. One
    /// that has brought <i>R</i> bytes, and none more, by its head plus the longer of the grace and
    /// <i>R</i> at this rate is refused 408, <c>too-slow</c>, its socket closed in stages and its
    /// connection kept (spec 15.12). A whole number above 0; any other is an
    /// <see cref="ArgumentOutOfRangeException"/> as the transport is built.
    /// </summary>
    public int MinimumBodyBytesPerSecond
    {
        get
        {
            return _minimumBodyBytesPerSecond;
        }
        init
        {
            _minimumBodyBytesPerSecond = value;
            _given |= HttpPolicyMembers.MinimumBodyBytesPerSecond;
        }
    }

    private readonly TimeSpan _bodyGracePeriod = ServerBounds.BodyGracePeriod;

    /// <summary>
    /// How long a body comes before its rate is held: 5 seconds by default; from 1 to
    /// <see cref="Clocks.LongestTimer"/> milliseconds, rounded to the nearest whole one; zero and
    /// infinite are refused (spec 15.12). On the server's clock.
    /// </summary>
    public TimeSpan BodyGracePeriod
    {
        get
        {
            return _bodyGracePeriod;
        }
        init
        {
            _bodyGracePeriod = value;
            _given |= HttpPolicyMembers.BodyGracePeriod;
        }
    }

    /// <summary>
    /// The longest a listen waits for something to bring back: 30 seconds by default, under an
    /// intermediary's 60; from 1 to <see cref="Clocks.LongestTimer"/> milliseconds, rounded to the
    /// nearest whole one; zero and infinite are refused.
    /// </summary>
    public TimeSpan MaximumWait { get; init; } = TimeSpan.FromSeconds(30);

    private readonly int _maximumWaitingExchanges = LimitDefaults.MaximumAnsweringCalls;

    /// <summary>The requests one connection has waiting at once: 64 by default; the exchanges under way on it, twice that.</summary>
    public int MaximumWaitingExchanges
    {
        get
        {
            return _maximumWaitingExchanges;
        }
        init
        {
            _maximumWaitingExchanges = value;
            IsMaximumWaitingExchangesGiven = true;
        }
    }

    // whether MaximumWaitingExchanges was given, its default 64 among what may be, so the HTTP server
    // takes its router's number for none given alone
    internal bool IsMaximumWaitingExchangesGiven { get; private init; }

    private readonly IReadOnlyList<string> _origins = [];

    /// <summary>
    /// The origins an exchange that sends an <c>Origin</c> may come from besides the server's own,
    /// <c>http://</c> or <c>https://</c> followed by its request's authority when its host is taken
    /// by name, never by <c>*</c>, each compared exactly:
    /// none by default. It serves a proxy that rewrites the host, and a page of another origin, to
    /// which the server answers CORS (spec 15.12): its preflight 204, and on every answer once its
    /// origin is judged <c>Access-Control-Allow-Origin</c> and every field exposed, never
    /// <c>Access-Control-Allow-Credentials</c>. Each is an origin as RFC 6454 §6.2 serializes it;
    /// <c>*</c>, which no origin is, <c>null</c>, which a browser sends for every page with no origin
    /// of its own, a sandboxed frame of any site among them, and any other entry are an
    /// <see cref="ArgumentException"/> as the transport is built: a page that sends <c>null</c> is
    /// served from an origin, which is named here.
    /// </summary>
    public IReadOnlyList<string> Origins
    {
        get
        {
            return _origins;
        }
        init
        {
            _origins = value;
            _given |= HttpPolicyMembers.Origins;
        }
    }

    /// <summary>
    /// The path the server answers on, written as spec 15.40 writes it: the URL Standard's
    /// <c>pathname</c> setter, held to RFC 3986, an escape as given;
    /// <see cref="HttpTransport.Pathname"/> by default. A request at any other path is 404,
    /// compared octet for octet, and a pathname whose written path holds <c>%00</c> is an
    /// <see cref="ArgumentException"/> as the server is built.
    /// </summary>
    public string Pathname { get; init; } = HttpTransport.Pathname;

    private readonly IReadOnlyList<string>? _trustedProxies;

    /// <summary>
    /// The proxies it believes <c>X-Forwarded-For</c> from (spec 15.12): none by default, the
    /// loopback among them. Each is an IP address written bare, as a server listens on one, or a
    /// network, that address, <c>/</c> and its prefix's length (RFC 4632 §3.1, RFC 4291 §2.3), from
    /// 1, its bits past the prefix zero: <c>10.0.0.0/8</c>, or a compose network's, for a proxy in a
    /// container or an ingress; <c>127.0.0.1</c> for one on this machine. A name, a network of prefix
    /// 0, which would trust what every client writes, and any other entry are an
    /// <see cref="ArgumentException"/> as the transport is built. While the address reached is one
    /// they hold, the next entry of the field from the right is the client's, when it is an address,
    /// bare or in RFC 7239 §6's node forms, its port dropped; any other entry ends the walk, so what a
    /// client wrote to the left of its own proxy is never read. No <c>Forwarded</c> is read. A proxy
    /// it neither names nor counts (<see cref="UnnamedProxies"/>) is a client as any other: every
    /// client behind it is its address, which the bound per
    /// address counts, a told <c>busy</c> names, and the gauge <c>largestAddressConnections</c> shows
    /// near its ceiling. A bound by address counts as one the users behind one NAT, and as many the
    /// addresses of one IPv6 network.
    /// </summary>
    public IReadOnlyList<string>? TrustedProxies
    {
        get
        {
            return _trustedProxies;
        }
        init
        {
            _trustedProxies = value;

            // null is none given, as an option left out is
            if (value is not null)
            {
                _given |= HttpPolicyMembers.TrustedProxies;
            }
        }
    }

    private readonly int _unnamedProxies;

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
    public int UnnamedProxies
    {
        get
        {
            return _unnamedProxies;
        }
        init
        {
            _unnamedProxies = value;
            _given |= HttpPolicyMembers.UnnamedProxies;
        }
    }

    /// <summary>The certificate it serves TLS with, HTTP/2 and HTTP/1.1 on one port; plain HTTP/1.1 when none.</summary>
    public X509Certificate2? Certificate { get; init; }

    /// <summary>
    /// What stands in front of it, which it cannot tell (spec 13.4): true for TLS terminated before
    /// it, which makes its connections secure; false for a proxy that serves the network in the
    /// clear, which leaves them in the clear; none to judge by its certificate and the address it
    /// listens on. Believed whatever it listens on.
    /// </summary>
    public bool? Secure { get; init; }

    /// <summary>
    /// What the stack built on it runs on, its timers among them; the system's clock when none. A
    /// stop's grace bounds the platform's own, on its platform's clock.
    /// </summary>
    public TimeProvider? Clock { get; init; }

    /// <summary>The platform's clock its own bounds of a platform run on: <c>TimeProvider.System</c> unless a test replaces it.</summary>
    internal TimeProvider? Platform { get; init; }

    /// <summary>
    /// The policy every listener of its application judges by (decision 0037): its hosts, its
    /// origins, its proxies and its bounds, given once to this transport and a gateway alike, each
    /// member it gives taken in place of this record's of its name, which it leaves ungiven. A
    /// member given in it and beside it, whatever its value, its default among them, is an
    /// <see cref="ArgumentException"/>; none, this record's members alone.
    /// </summary>
    public HttpPolicy? Policy { get; init; }

    /// <summary>
    /// The procedures each of its connections takes, by their addresses (spec 9.11): a request to
    /// any other, which names no destination, is answered as one to no resolver,
    /// <c>SERVICE_UNKNOWN</c> or <c>PROCEDURE_UNKNOWN</c>, before its credential, its admission and
    /// its payload. None takes every procedure; empty, none. An address of service 0 or of
    /// procedure 0 is an <see cref="ArgumentException"/> as the transport is built, and one named
    /// twice is one (spec 9.12).
    /// </summary>
    public IReadOnlyCollection<ProcedureAddress>? Procedures { get; init; }

    // ! the members a policy may give that this record was given, each init marking its own: a with
    // expression copies them, so a record built from another keeps what that one was given
    private readonly HttpPolicyMembers _given;

    // whether a member a policy may give was given here, whatever its value
    internal bool IsGiven(HttpPolicyMembers member)
    {
        return (_given & member) == member;
    }

    // the policy's members in place of this record's, where it is given: one given in it and beside
    // it refused, so that a listener never takes one value of two in silence
    internal HttpTransportServerOptions PolicyApplied()
    {
        if (Policy is not { } policy)
        {
            return this;
        }

        return this with
        {
            Policy = null,
            Hosts = HttpPolicy.Taken(nameof(Hosts), (Hosts, IsGiven(HttpPolicyMembers.Hosts), policy.Hosts)),
            Origins = HttpPolicy.Taken(nameof(Origins), (Origins, IsGiven(HttpPolicyMembers.Origins), policy.Origins)) ?? [],
            TrustedProxies = HttpPolicy.Taken(nameof(TrustedProxies), (TrustedProxies, IsGiven(HttpPolicyMembers.TrustedProxies), policy.TrustedProxies)),
            UnnamedProxies = HttpPolicy.Taken(nameof(UnnamedProxies), (UnnamedProxies, IsGiven(HttpPolicyMembers.UnnamedProxies), policy.UnnamedProxies)),
            BodyBytesBudget = HttpPolicy.Taken(nameof(BodyBytesBudget), (BodyBytesBudget, IsGiven(HttpPolicyMembers.BodyBytesBudget), policy.BodyBytesBudget)),
            MaximumBodyBytes = HttpPolicy.Taken(nameof(MaximumBodyBytes), (MaximumBodyBytes, IsGiven(HttpPolicyMembers.MaximumBodyBytes), policy.MaximumBodyBytes)),
            HeadersTimeout = HttpPolicy.Taken(nameof(HeadersTimeout), (HeadersTimeout, IsGiven(HttpPolicyMembers.HeadersTimeout), policy.HeadersTimeout)),
            KeepAliveTimeout = HttpPolicy.Taken(nameof(KeepAliveTimeout), (KeepAliveTimeout, policy.KeepAliveTimeout)),
            MinimumBodyBytesPerSecond = HttpPolicy.Taken(nameof(MinimumBodyBytesPerSecond), (MinimumBodyBytesPerSecond, IsGiven(HttpPolicyMembers.MinimumBodyBytesPerSecond), policy.MinimumBodyBytesPerSecond)),
            BodyGracePeriod = HttpPolicy.Taken(nameof(BodyGracePeriod), (BodyGracePeriod, IsGiven(HttpPolicyMembers.BodyGracePeriod), policy.BodyGracePeriod)),
            MinimumSendBytesPerSecond = HttpPolicy.Taken(nameof(MinimumSendBytesPerSecond), (MinimumSendBytesPerSecond, IsGiven(HttpPolicyMembers.MinimumSendBytesPerSecond), policy.MinimumSendBytesPerSecond)),
            SendGracePeriod = HttpPolicy.Taken(nameof(SendGracePeriod), (SendGracePeriod, IsGiven(HttpPolicyMembers.SendGracePeriod), policy.SendGracePeriod)),
            MaximumConnections = HttpPolicy.Taken(nameof(MaximumConnections), (MaximumConnections, IsGiven(HttpPolicyMembers.MaximumConnections), policy.MaximumConnections)),
            MaximumConnectionsPerAddress = HttpPolicy.Taken(nameof(MaximumConnectionsPerAddress), (MaximumConnectionsPerAddress, IsGiven(HttpPolicyMembers.MaximumConnectionsPerAddress), policy.MaximumConnectionsPerAddress)),
        };
    }
}

/// <summary>
/// A transport server over HTTP, on Kestrel, which keeps no connection and so draws one. A
/// <c>POST</c> with no body and no token connects: the server draws a 16-byte token, raises
/// <see cref="Connection"/>, and answers 201 with it in <see cref="HttpTransport.ConnectionTokenHeader"/>;
/// each exchange after presents it, and a <c>DELETE</c> ends the connection, which is named
/// <c>type=HTTP;ip=…;ordinal=…</c> — the token, a secret, enters no handle and no event.
/// </summary>
/// <remarks>
/// Each <c>POST</c> carries one envelope, of type <see cref="HttpTransport.MediaType"/>; the
/// transport reads its layout, kind and call id, and nothing else. A request waits under its call id
/// for the answer the router sends on it: one within 40 ms of its hand-off goes whole, and a request
/// still unanswered then gets its head alone, so its requester knows the router has it; any other
/// envelope ends 204. A request is handed on with its credential, the <c>Authorization</c> field of
/// its <c>POST</c> as it came, its surrounding whitespace removed, and none when the field is empty or
/// absent; no other exchange's is read, and a <c>POST</c> with two is refused 400. An answer, and
/// what a listen brings back, carry none. A cancel ends the exchange of its call; one before its
/// request buries that call id for 5 seconds. Each refusal of its own is marked in
/// <see cref="HttpTransport.RefusalHeader"/>. To a page of an origin
/// <see cref="HttpTransportServerOptions.Origins"/> names, it answers CORS (spec 15.12): its
/// preflight 204, and every answer once its origin is judged naming it and exposing every field, no
/// credential allowed. An exchange lost — its client gone before the transport ended it — closes the
/// connection, as a socket that drops does; so do a request unanswered past its exchange timeout,
/// counted from its hand-off, and a connection idle past its inactivity timeout. What the server
/// sends of its own waits, numbered, in the outbox of a connection whose client said at connect that
/// it listens, until a <c>GET</c> listen brings it back in a batch; each listen held, once past its
/// refusals, raises <see cref="Listen"/> with true, and its end, while its connection stands, with
/// false. Each exchange waits in its own request, on Kestrel's thread, for what ends it; what the
/// transport holds is kept under one lock, and its events are raised outside it, each listener
/// within a guard: what one throws is reported through <see cref="Error"/>, and changes nothing the
/// transport does.
/// </remarks>
public sealed partial class HttpTransportServer : IServerTransport, IAsyncDisposable
{
    private const int TokenBytes = 16;
    private const int LengthBytes = 4;

    // what a cancel that came before its request buries that call id for: the least a requester
    // reserves one for
    private static readonly TimeSpan Burial = TimeSpan.FromSeconds(5);

    // how long a request's head waits for its answer from its hand-off: an answer within it goes
    // whole, its length in content-length; a request still unanswered then gets its head alone, and
    // its answer after it. Its exchange timeout counts from the hand-off, this within it (spec 15.7)
    private static readonly TimeSpan HeadDelay = TimeSpan.FromMilliseconds(40);

    // how long a stop lets the exchanges under way write their end before it cuts them, at most: an
    // end its closes wrote is a few bytes, where the TypeScript side's go out as they are written,
    // and a client that does not read holds the stop back no longer than this
    private static readonly TimeSpan EndsGrace = TimeSpan.FromSeconds(1);

    private const int LingerReadBytes = 65_536;

    private static readonly End Nothing = new(StatusCodes.Status204NoContent);
    private static readonly End Malformed = new(StatusCodes.Status400BadRequest, HttpRefusals.Malformed);
    private static readonly End Unknown = new(StatusCodes.Status404NotFound, HttpRefusals.ConnectionUnknown);
    private static readonly End TooSlow = new(StatusCodes.Status408RequestTimeout, HttpRefusals.TooSlow);
    private static readonly End Busy = new(StatusCodes.Status503ServiceUnavailable, HttpRefusals.Busy) { Headers = new Dictionary<string, string> { ["retry-after"] = "1" } };

    // * a connection with too much under way: busy, told when to come back, which Bead's client
    // waits for before it sends again what is no request (spec 15.6)
    private static readonly End BusyExchanges = new(StatusCodes.Status429TooManyRequests, HttpRefusals.Busy) { Headers = new Dictionary<string, string> { ["retry-after"] = "1" } };

    private readonly HttpTransportServerOptions _options;
    // * the platform's clock its own bounds of a platform run on: its pace, its linger and its
    // stop's grace
    private readonly TimeProvider _platform;
    private readonly TimeProvider _clock;
    // its options' KeepAliveTimeout, or their HeadersTimeout where none is given
    private readonly TimeSpan _keepAliveTimeout;

    // the networks of the proxies it believes X-Forwarded-For from
    private readonly ProxyTrust _proxyTrust;

    // the path it answers on, as its pathname writes it (spec 15.40)
    private readonly string _pathname;

    // the procedures each of its connections takes; none, every one
    private readonly FrozenSet<ProcedureAddress>? _procedures;

    // what the transport holds, under its lock: the connections by handle and by token, how many
    // each address holds, the exchanges under way, and the bytes of body being read
    private readonly Lock _gate = new();
    private readonly Dictionary<string, Drawn> _drawn = [];
    private readonly Dictionary<string, Drawn> _byToken = [];
    private readonly Dictionary<string, int> _perAddress = [];
    private readonly HashSet<Task> _exchanging = [];
    private long _bodyBytes;
    private long _ordinal;

    // the connections as their routers pause and resume them, written under the lock and read
    // without it: a pause comes from within a telling, which takes no lock of the transport's
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, Drawn> _gates = new(StringComparer.Ordinal);

    // its ready state, and the guards around its start and its stop, as every transport server's
    private readonly TransportServerLife _life = new();
    private WebApplication? _application;

    // how its events are told: what a listener throws is reported through Error, with its connection
    private readonly ListenerGuard _listeners;
    private readonly HttpRequestExchange<Drawn> _exchange;

    // whether its connections are secure: as its application says what stands in front of it, or,
    // when it says nothing, under TLS, wherever it listens, or bound to the loopback as it starts
    private volatile bool _isSecure;

    /// <summary>
    /// A transport server, not yet listening, its durations held. A bound not above 0, or a timeout
    /// that is not from 1 to <see cref="Clocks.LongestTimer"/> milliseconds — infinite aside, but for
    /// the longest wait — is an <see cref="ArgumentOutOfRangeException"/> naming it; an entry of its
    /// hosts, origins or trusted proxies none takes, and a pathname whose written path holds
    /// <c>%00</c> (spec 15.40), an <see cref="ArgumentException"/> naming it; procedures it takes out
    /// of their range, an <see cref="ArgumentException"/> (spec 9.12).
    /// </summary>
    public HttpTransportServer(HttpTransportServerOptions? options = null)
    {
        var given = (options ?? new HttpTransportServerOptions()).PolicyApplied();

        _procedures = ProceduresTaken.Of(given.Procedures, ("an HTTP transport server", nameof(options)));
        HostsAndOrigins.AssertHosts(given.Hosts, nameof(HttpTransportServerOptions.Hosts));
        HostsAndOrigins.AssertOrigins(given.Origins, nameof(HttpTransportServerOptions.Origins));
        _pathname = WrittenPathOf((nameof(HttpTransportServerOptions.Pathname), given.Pathname));
        _proxyTrust = Bead.TrustedProxies.TrustOf(
            (given.TrustedProxies, nameof(HttpTransportServerOptions.TrustedProxies)),
            (given.UnnamedProxies, nameof(HttpTransportServerOptions.UnnamedProxies)));
        AssertWhole((nameof(HttpTransportServerOptions.BodyBytesBudget), given.BodyBytesBudget));

        var exchangeTimeout = Clocks.AssertHeld((nameof(HttpTransportServerOptions.ExchangeTimeout), nameof(HttpTransportServerOptions.ExchangeTimeout)), given.ExchangeTimeout);
        var inactivityTimeout = Clocks.AssertHeld((nameof(HttpTransportServerOptions.InactivityTimeout), nameof(HttpTransportServerOptions.InactivityTimeout)), given.InactivityTimeout);

        AssertWhole((nameof(HttpTransportServerOptions.MaximumBodyBytes), given.MaximumBodyBytes));
        AssertWhole((nameof(HttpTransportServerOptions.MaximumConnections), given.MaximumConnections));
        AssertWhole((nameof(HttpTransportServerOptions.MaximumConnectionsPerAddress), given.MaximumConnectionsPerAddress));
        AssertWhole((nameof(HttpTransportServerOptions.MaximumOutboxBytes), given.MaximumOutboxBytes));

        var maximumWait = Clocks.AssertHeldFinite((nameof(HttpTransportServerOptions.MaximumWait), nameof(HttpTransportServerOptions.MaximumWait)), given.MaximumWait);

        AssertWhole((nameof(HttpTransportServerOptions.MaximumWaitingExchanges), given.MaximumWaitingExchanges));
        AssertWhole((nameof(HttpTransportServerOptions.MinimumBodyBytesPerSecond), given.MinimumBodyBytesPerSecond));

        ServerBounds.AssertCountOrNone((nameof(HttpTransportServerOptions.MinimumSendBytesPerSecond), given.MinimumSendBytesPerSecond));

        // ! never refused: a head, a body or an answer bounded by nothing would hold its socket for
        // ever (spec 15.12)
        var sendGracePeriod = Clocks.AssertHeldFinite((nameof(HttpTransportServerOptions.SendGracePeriod), nameof(HttpTransportServerOptions.SendGracePeriod)), given.SendGracePeriod);
        var headersTimeout = Clocks.AssertHeldFinite((nameof(HttpTransportServerOptions.HeadersTimeout), nameof(HttpTransportServerOptions.HeadersTimeout)), given.HeadersTimeout);
        var keepAliveTimeout = Clocks.AssertHeldFinite((nameof(HttpTransportServerOptions.KeepAliveTimeout), nameof(HttpTransportServerOptions.KeepAliveTimeout)), given.KeepAliveTimeout ?? headersTimeout);
        var bodyGracePeriod = Clocks.AssertHeldFinite((nameof(HttpTransportServerOptions.BodyGracePeriod), nameof(HttpTransportServerOptions.BodyGracePeriod)), given.BodyGracePeriod);

        _options = given with
        {
            ExchangeTimeout = exchangeTimeout,
            InactivityTimeout = inactivityTimeout,
            MaximumWait = maximumWait,
            SendGracePeriod = sendGracePeriod,
            HeadersTimeout = headersTimeout,
            KeepAliveTimeout = keepAliveTimeout,
            BodyGracePeriod = bodyGracePeriod,
        };
        _keepAliveTimeout = keepAliveTimeout;
        _isSecure = _options.Secure ?? _options.Certificate is not null;
#pragma warning disable RS0030 // the platform's clock, read where the stack starts and held there
        _platform = _options.Platform ?? TimeProvider.System;
#pragma warning restore RS0030
        _clock = _options.Clock ?? _platform;
        _listeners = new ListenerGuard((reason, connectionHandle) =>
        {
            ListenerGuard.TellError(Error, (reason, connectionHandle));
        });
        _exchange = new HttpRequestExchange<Drawn>(new HttpRequestExchange<Drawn>.Port
        {
            BeginExchange = BeginExchange,
            EndExchange = EndExchange,
            ChargeBody = ChargeBody,
            ReleaseBody = ReleaseBody,
            Classify = Classify,
            FinishBody = FinishBody,
            Handing = (connection) =>
            {
                return Handing?.Invoke(connection.ConnectionHandle) ?? Task.CompletedTask;
            },
            HandOn = HandOnGated,
            WaitAfterHandOff = WaitAfterHandOff,
            Finish = Finish,
            EndEarly = EndEarly,
            Lose = Lose,
            Cancel = Cancel,
            AddressOf = AddressOf,
            Drop = Drop,
            WritingOf = (connection) =>
            {
                return connection.Writing;
            },
            Answering = () =>
            {
                return Answering;
            },
        }, new HttpRequestExchange<Drawn>.Bounds
        {
            MaximumBodyBytes = _options.MaximumBodyBytes,
            MinimumBodyBytesPerSecond = _options.MinimumBodyBytesPerSecond,
            BodyGracePeriod = _options.BodyGracePeriod,
            MinimumSendBytesPerSecond = _options.MinimumSendBytesPerSecond,
            SendGracePeriod = _options.SendGracePeriod,
            Clock = _clock,
            Platform = _platform,
        });
    }

    /// <inheritdoc/>
    public event Action<string>? Connection;

    /// <inheritdoc/>
    public event Action<TransportMessage, string>? Message;

    /// <inheritdoc/>
    public event Action<bool, string>? Close;

    /// <inheritdoc/>
    public event Action<bool, string>? Listen;

    /// <summary>
    /// Each refusal it judges of its own (spec 15.1): a request it refuses as it arrives, in the order
    /// spec 15.6 states, a stop's 503 and a token no connection holds among them, or whose body it
    /// refuses as it comes, each marked; never the 404 that ends an exchange or a listen it had taken
    /// as their connection closes (spec 15.7), which <see cref="Close"/> tells, nor what HTTP refuses
    /// of its own, unmarked. Told once the refusal is written, and built only when a listener listens.
    /// </summary>
    public event Action<TransportServerRefusal>? Refusal;

    /// <summary>
    /// What went wrong on a connection, with its handle (spec 15.1): a bound it is dropped behind,
    /// <see cref="HttpTransportServerOptions.MaximumOutboxBytes"/> or
    /// <see cref="HttpTransportServerOptions.MinimumSendBytesPerSecond"/> past
    /// <see cref="HttpTransportServerOptions.SendGracePeriod"/>, an <see cref="IOException"/> naming
    /// the bound in the spec's spelling and its value, told once, as its connection ends, its end
    /// begun, before its unclean <see cref="Close"/>, so a listener that throws keeps nothing open; or
    /// what a listener of its events threw, as it threw, the transport going on as if it returned.
    /// Never a client gone, an exchange lost, or a connection closed past its exchange or inactivity
    /// timeout, which its unclean <see cref="Close"/> tells. With no handle for a throw of a
    /// <see cref="Refusal"/> listener alone, which names no connection; never the server's own
    /// failure, as the TypeScript side's can be: Kestrel tells a failure of its own only to its logs.
    /// </summary>
    public event Action<Exception, string?>? Error;

    /// <summary>Each application a start builds, as it is built: the tests' way to read what it set on Kestrel.</summary>
    internal event Action<WebApplication>? Built;

    /// <summary>What a start awaits once its host listens, before it settles: the tests' way to hold it there.</summary>
    internal Func<Task>? Bound { get; set; }

    /// <summary>
    /// What each connection Kestrel takes goes through before its exchanges: the tests' way to stall
    /// a socket's writes, as a client that stops reading stalls them where its platform's buffers
    /// fill, which a platform that takes every write never does.
    /// </summary>
    internal Func<Microsoft.AspNetCore.Connections.ConnectionDelegate, Microsoft.AspNetCore.Connections.ConnectionDelegate>? Connecting { get; init; }

    /// <summary>Each listener's TLS options, as they are built: the tests' way to read what it set on Kestrel's handshake.</summary>
    internal event Action<HttpsConnectionAdapterOptions>? Securing;

    /// <summary>
    /// Each listen, its connection found by its token, before it is held: the tests' way to close
    /// its connection in between.
    /// </summary>
    internal event Action<string>? Holding;

    /// <summary>
    /// Each envelope read whole, before it is handed on, with its connection's handle: the tests' way
    /// to close its connection in between, by a <c>DELETE</c> as its client sends one.
    /// </summary>
    internal Func<string, Task>? Handing { get; set; }

    /// <summary>
    /// Each answer, before it is written, with its exchange's abort: the tests' way to drop its
    /// socket in between and to wait until the server is told, where a socket that takes the
    /// answer whole at once would win the race.
    /// </summary>
    internal Func<CancellationToken, Task>? Answering { get; set; }

    /// <summary>
    /// How a start on <c>localhost</c> draws its port and binds the IPv6 loopback: the tests' way to
    /// draw a port another socket holds there, and to start where it is absent.
    /// </summary>
    internal LoopbackBinding Loopback { get; init; } = new();

    /// <summary>Where it is in its life: Uninitialized until its first start.</summary>
    public ReadyState ReadyState
    {
        get
        {
            return _life.ReadyState;
        }
    }

    /// <summary>Its type, <see cref="TransportTypes.Http"/>, which every handle it draws begins with.</summary>
    public string Type
    {
        get
        {
            return TransportTypes.Http;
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

    /// <summary>The handles of the connections drawn right now.</summary>
    public IReadOnlyCollection<string> ConnectionHandles
    {
        get
        {
            lock (_gate)
            {
                return [.. _drawn.Keys];
            }
        }
    }

    /// <summary>
    /// The connections drawn right now, in the order they were drawn, as a copy: each what its
    /// connection looked like then, without its token or anything else the transport keeps of it.
    /// </summary>
    public IReadOnlyList<TransportServerClient> Clients
    {
        get
        {
            lock (_gate)
            {
                // by their ordinal: a dictionary that removed one puts the next where it was
                return [.. _drawn.Values.OrderBy((connection) =>
                {
                    return connection.Ordinal;
                }).Select((connection) =>
                {
                    return new TransportServerClient { Address = connection.Address, ConnectionHandle = connection.ConnectionHandle, LastActivity = connection.LastActivity, Port = connection.Port, Type = TransportTypes.Http };
                })];
            }
        }
    }

    /// <summary>
    /// What it keeps of its connections, at the ceilings it has: the connections, the addresses and
    /// the connections the busiest one holds, which its health warns on before a proxy it was not
    /// told of is refused <c>busy</c>, the bytes of body being read, the call ids buried, the listens held, what the outboxes hold and the
    /// fullest one, and the requests waiting. Kestrel shows no HTTP/2 session, which the TypeScript
    /// side counts.
    /// </summary>
    public Gauges Gauges()
    {
        lock (_gate)
        {
            var connections = _drawn.Values;

            return Bead.Gauges.Of(
                new Dictionary<string, long>
                {
                    ["addresses"] = _perAddress.Count,
                    ["bodyBytes"] = _bodyBytes,
                    ["buriedCallIds"] = connections.Sum((connection) =>
                    {
                        return (long)connection.Buried.Count;
                    }),
                    ["connections"] = _drawn.Count,
                    ["largestAddressConnections"] = _perAddress.Values.DefaultIfEmpty().Max(),
                    ["largestOutboxBytes"] = connections.Select((connection) =>
                    {
                        return connection.OutboxBytes;
                    }).DefaultIfEmpty().Max(),
                    ["listens"] = connections.Count((connection) =>
                    {
                        return connection.Listen is not null;
                    }),
                    ["outboxBytes"] = connections.Sum((connection) =>
                    {
                        return connection.OutboxBytes;
                    }),
                    ["outboxEnvelopes"] = connections.Sum((connection) =>
                    {
                        return (long)connection.Outbox.Count;
                    }),
                    ["waitingExchanges"] = connections.Sum((connection) =>
                    {
                        return (long)connection.Waiting.Count;
                    }),
                },
                _drawn.Keys) with
            {
                Ceilings = new Dictionary<string, long>
                {
                    ["bodyBytes"] = _options.BodyBytesBudget,
                    ["connections"] = _options.MaximumConnections,
                    ["largestAddressConnections"] = _options.MaximumConnectionsPerAddress,
                    ["largestOutboxBytes"] = _options.MaximumOutboxBytes,
                },
            };
        }
    }

    /// <summary>
    /// Listens, and gives where. Refused with an <see cref="ObjectDisposedException"/> once disposed,
    /// its state kept; then with an <see cref="InvalidOperationException"/> unless Uninitialized or
    /// Closed; one that fails ends Closed, ready to start again. It takes no connection before it
    /// settled. It fails with an <see cref="IOException"/> when a stop or a dispose comes as it
    /// starts, once that settled, its port free.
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
    /// Closes every connection, each exchange still waiting learning its connection is gone, then
    /// stops listening; it ends Closed. From its start it draws no connection and holds none: a
    /// connect is refused 503, busy, and an exchange that presents a token is answered the 404 marked
    /// connection-unknown (spec 15.7). It settles at once when Uninitialized or Closed; a second
    /// stop shares the stop under way; one that comes as it starts ends that start, which fails with an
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

        _isSecure = _options.Secure ?? TransportSecurity.IsSecure((_options.Certificate is not null, address));
        _application = application;

        if (Bound is { } held)
        {
            await held();
        }

        return new TransportServerAddress(address, port);
    }

    // builds an application on the addresses and the port given and starts it, every address served
    // by one configuration, and gives the port it listens on; what a failed start built goes with it
    private async Task<(WebApplication Application, int Port)> Serving((IReadOnlyList<IPAddress> Addresses, int Port) listening, CancellationToken cancellationToken)
    {
        WebApplication? application = null;

        try
        {
            var builder = WebApplication.CreateSlimBuilder();

            builder.Services.AddSingleton<IHostLifetime, QuietHostLifetime>();
            builder.Logging.ClearProviders();
            builder.WebHost.ConfigureKestrel((kestrel) =>
            {
                kestrel.AddServerHeader = false;
                kestrel.RequestHeaderEncodingSelector = RequestFields.EncodingOf;

                // * an origin server MUST take an absolute-form target's authority over its Host (RFC
                // 9112 §3.2.2), where Kestrel refuses 400 a Host that differs from it by default
                kestrel.AllowHostHeaderOverride = true;

                // the transport counts each body against its own limit and budget, and holds it to
                // its own rate, as each answer to its own pace (spec 15.12): Kestrel's would abort
                // unreported, its bound unnamed, and answer a body it failed 200
                kestrel.Limits.MaxRequestBodySize = null;
                kestrel.Limits.MinRequestBodyDataRate = null;
                kestrel.Limits.MinResponseDataRate = null;

                // * a head is the platform's parser's, which no Bead code sees until it is whole:
                // answered 408 on Kestrel's heartbeat, which arms its deadline a heartbeat late, a
                // head up to 2 seconds past its time, and later as the heartbeat runs late (spec
                // 15.12, docs/support.md)
                kestrel.Limits.RequestHeadersTimeout = _options.HeadersTimeout;

                // * a socket kept past an answer is closed without a word (spec 15.12): Kestrel times
                // it from that answer's end to a head's first byte, RequestHeadersTimeout from there
                kestrel.Limits.KeepAliveTimeout = _keepAliveTimeout;
                foreach (var address in listening.Addresses)
                {
                    kestrel.Listen(address, listening.Port, (listen) =>
                    {
                        if (Connecting is { } connecting)
                        {
                            listen.Use(connecting);
                        }

                        if (_options.Certificate is { } certificate)
                        {
                            // a handshake not done within HeadersTimeout closed without a word
                            var https = new HttpsConnectionAdapterOptions { ServerCertificate = certificate, HandshakeTimeout = _options.HeadersTimeout };

                            Securing?.Invoke(https);
                            listen.Protocols = HttpProtocols.Http1AndHttp2;
                            listen.UseHttps(https);
                        }

                        listen.Use(Idling);
                    });
                }
            });
            application = builder.Build();
            Built?.Invoke(application);
            application.Run(Exchanging);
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

    /// <summary>Closes a connection cleanly, its close raised; false when it held none by that handle.</summary>
    public Task<bool> CloseConnection(string connectionHandle)
    {
        Drawn? connection;

        lock (_gate)
        {
            connection = _drawn.GetValueOrDefault(connectionHandle);
        }

        if (connection is null)
        {
            return Task.FromResult(false);
        }

        CloseDrawn(connection, true);

        return Task.FromResult(true);
    }

    /// <summary>As <see cref="Stop"/>, by the name every server's transport has.</summary>
    public Task Shutdown()
    {
        return Stop();
    }

    /// <summary>Whether a connection carries the server's own envelopes: its client said at connect that it listens.</summary>
    public bool IsTwoWay(string connectionHandle)
    {
        lock (_gate)
        {
            return _drawn.TryGetValue(connectionHandle, out var connection) && connection.IsListening;
        }
    }

    /// <summary>
    /// What a listen brings back carries no credential beside its envelopes (spec 15.9): a command
    /// presenting <see cref="CredentialScheme.Elsewhere"/> fails before it goes.
    /// </summary>
    public bool CarriesCredential(string connectionHandle)
    {
        return false;
    }

    /// <summary>
    /// Whether a connection is secure (spec 13.4): as <see cref="HttpTransportServerOptions.Secure"/>
    /// says, when given; otherwise judged from its listener, never from what a name resolves to,
    /// under TLS, its certificate given, or bound to a loopback address.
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
    /// Hands an envelope to a connection: an answer ends the exchange of its request, settling once
    /// it went out; anything else — a late answer too — waits in the outbox of a connection whose
    /// client listens, and is refused with an <see cref="InvalidOperationException"/> on one whose
    /// client does not, but for an answer, which goes nowhere. A connection it does not hold takes
    /// nothing, and says nothing. A text message, or one too short for an envelope, is an
    /// <see cref="ArgumentException"/>, whichever connection it is given for (spec 15.1). Neither carries a credential.
    /// </summary>
    public Task Send(TransportMessage message, string connectionHandle)
    {
        // neither carries a credential: its router fails a command that presents one before it goes
        var bytes = message.Bytes;

        // ! judged ahead of its handle, so a text is refused whether or not its peer has just gone
        if (message.IsText || bytes.Length < HttpTransport.PrefixBytes)
        {
            return Task.FromException(new ArgumentException(HttpTransport.EnvelopeRefused, nameof(message)));
        }

        var kind = (EnvelopeKind)bytes.Span[1];
        var callId = BinaryPrimitives.ReadUInt32BigEndian(bytes.Span[4..]);
        var isAnswer = kind is EnvelopeKind.Result or EnvelopeKind.Failure;
        Drawn? overflowing = null;
        Waiting? answered = null;
        PipeReader? interrupted = null;

        lock (_gate)
        {
            if (!_drawn.TryGetValue(connectionHandle, out var connection))
            {
                return Task.CompletedTask;
            }

            var waiting = isAnswer ? connection.Waiting.GetValueOrDefault(callId) : null;

            if (waiting is not null)
            {
                connection.Waiting.Remove(callId);
                waiting.IsEnded = true;
                waiting.Timer?.Dispose();
                waiting.Ended.TrySetResult(new Ending { Bytes = bytes.ToArray() });
                answered = waiting;
                interrupted = waiting.Reading;
            }
            else if (connection.IsListening)
            {
                overflowing = Enqueue(connection, bytes) ? null : connection;
            }
            else if (!isAnswer)
            {
                return Task.FromException(new InvalidOperationException(
                    string.Create(CultureInfo.InvariantCulture, $"this connection does not listen: an envelope of kind 0x{(byte)kind:x} goes nowhere")));
            }
        }

        // * dropped, its client behind, then reported naming its bound and its value (spec 15.9)
        if (overflowing is not null)
        {
            Drop((overflowing, string.Create(CultureInfo.InvariantCulture, $"its outbox would pass maximumOutboxBytes, {FailureException.ByteCountOf(_options.MaximumOutboxBytes)}")));
        }

        // its body still coming: its answer goes now, and it is never handed on
        interrupted?.CancelPendingRead();

        return answered?.Written.Task ?? Task.CompletedTask;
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

    // a whole number above 0
    private static void AssertWhole((string Name, long Value) bound)
    {
        ServerBounds.AssertCount(bound);
    }

    // the path a pathname writes (spec 15.40): one that holds %00 is an ArgumentException naming it
    private static string WrittenPathOf((string Name, string Pathname) option)
    {
        return UrlPath.PathnameOf(option.Pathname) ?? throw new ArgumentException(UrlPath.PathnameRefusalOf(option.Pathname), option.Name);
    }

    // a token as the server draws it: 22 characters of base64url
    private static bool IsToken(string token)
    {
        return token.Length == 22 && token.All((character) =>
        {
            return char.IsAsciiLetterOrDigit(character) || character is '-' or '_';
        });
    }

    // ends an exchange the transport answers itself; one whose body it will not read is closed
    // behind a refusal, and a refusal marked is told once written: the one writer of every refusal
    // the transport judges (spec 15.1)
    private async Task Finish(HttpContext context, End end)
    {
        if (!context.Response.HasStarted && end.Status >= 400 && HttpServerFields.HasBody(context))
        {
            HttpServerFields.CloseBehind(context);
        }

        await HttpServerFields.EndWith(context, end);

        // * built only when a listener listens
        if (end.Reason is { } reason && Refusal is { } listeners)
        {
            var refusal = new TransportServerRefusal
            {
                Address = AddressOf(context),
                Authority = HttpServerFields.AuthorityOf(context),
                Origin = HostsAndOrigins.OriginOf(context.Request.Headers.Origin),
                Port = context.Connection.RemotePort,
                Reason = reason,
                Status = end.Status,
            };

            _listeners.Tell(listeners, refusal);
        }
    }

    // a stop: every connection closed, as lost, then the port freed
    private async Task Stopping()
    {
        List<Drawn> connections;

        lock (_gate)
        {
            connections = [.. _drawn.Values];
        }

        foreach (var connection in connections)
        {
            CloseDrawn(connection, false);
        }

        Task[] exchanging;

        lock (_gate)
        {
            exchanging = [.. _exchanging];
        }

        // one grace for the whole stop, on its platform's clock, since what it waits on is the
        // network's: the exchanges under way write their end, then Kestrel puts what they wrote on
        // the wire before it closes their connections — cut at once, a 404 just written can go as a
        // reset instead
        using var grace = new CancellationTokenSource(EndsGrace, _platform);

        try
        {
            await Task.WhenAll(exchanging).WaitAsync(grace.Token);
        }
        catch (Exception)
        {
            // failed, or still under way past its grace: what is left is cut with the rest
        }

        var application = Interlocked.Exchange(ref _application, null);

        if (application is not null)
        {
            try
            {
                // what Kestrel still holds when the grace runs out is cut: a body still coming, or a
                // head half sent, holds the stop back no longer than that
                await application.StopAsync(grace.Token);
            }
            finally
            {
                await application.DisposeAsync();
            }
        }
    }

    // the client's address, in its one form: the socket's, walked past each proxy it trusts through
    // X-Forwarded-For, its lines joined by commas, from the right
    private string? AddressOf(HttpContext context)
    {
        if (context.Connection.RemoteIpAddress is not { } remote)
        {
            return null;
        }

        var forwarded = context.Request.Headers["x-forwarded-for"];

        return Bead.TrustedProxies.ClientAddressOf(remote, (FieldLines.JoinedOf(forwarded), _proxyTrust));
    }

    // an exchange from the server's own origin, its request's authority under http or https when its
    // host is taken by name, or one it was told; one with no Origin comes from anywhere, and any
    // client that sends one is judged by it
    private bool IsAllowedOrigin((HttpRequest Request, string? Authority) exchange)
    {
        // ! the own origin by a host taken by name alone: under *, a page that rebinds its name is
        // its own origin by the very Host * did not check
        var own = HostsAndOrigins.OwnAuthorityOf(exchange.Authority, _options.Hosts);

        return HostsAndOrigins.IsTakenOrigin(HttpServerFields.HeaderOf(exchange.Request, HeaderNames.Origin), (own, _options.Origins));
    }

    // an exchange: what it is, as its method, its path, its host, its origin and its token say
    // an exchange, kept among those under way until it ends, so a stop lets it write its end
    private async Task Exchanging(HttpContext context)
    {
        // * a head read whole on an HTTP/2 session holds its idle timer until its answer ends, its
        // linger included, whether it ends, throws or is cut
        var session = _sessions.GetValueOrDefault(context.Connection.Id);

        var hold = new SessionHold(session);

        session?.Begin();
        context.Features.Set(hold);

        try
        {
            var exchange = Exchange(context);

            lock (_gate)
            {
                _exchanging.Add(exchange);
            }

            try
            {
                await exchange;
            }
            finally
            {
                lock (_gate)
                {
                    _exchanging.Remove(exchange);
                }
            }

            await Linger(context);
        }
        finally
        {
            hold.End();
        }
    }

    // ! an answer written before its body is whole closes its socket in stages (RFC 9112 §9.6):
    // what still comes is read and dropped until its client closes or 2 seconds pass, on its
    // platform's clock, since what it waits on is the network's, so no reset comes at once to erase an answer
    // its client has not read yet; a client still sending past 2 seconds may still be reset. A body
    // read whole ends at once. Kestrel's connection has no half-close, and
    // a shutdown of its socket races the answer Kestrel still sends: its write side ends with its
    // close, never first
    private async Task Linger(HttpContext context)
    {
        if (!HttpServerFields.IsLingering(context))
        {
            return;
        }

        using var bounded = new CancellationTokenSource(ServerBounds.Linger, _platform);
        using var lingering = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted, bounded.Token);
        var dropped = new byte[LingerReadBytes];

        try
        {
            while (await context.Request.Body.ReadAsync(dropped, lingering.Token) > 0)
            {
                // dropped
            }
        }
        catch (OperationCanceledException) when (!context.RequestAborted.IsCancellationRequested)
        {
            // ! its 2 seconds passed, its client still sending: its socket closed now, where Kestrel
            // would read on a chunked body itself once the exchange returned, then reset it
            context.Abort();
        }
        catch (Exception reason) when (reason is IOException or OperationCanceledException or InvalidOperationException or Microsoft.AspNetCore.Http.BadHttpRequestException)
        {
            // its client gone, or its body no more to read
        }
    }

    // * an answer's bytes written at its pace (spec 15.12): given the longer of its grace and its
    // bytes at the rate, judged each second on its platform's clock, since what it bounds is the
    // platform's socket; its socket still holding them past that, its exchange is aborted, its
    // session's timer let go and its loss told at once, and true once the write settled, which a
    // socket that takes nothing may hold until its session ends. Each other answer its connection
    // still writes is lost so with it, before the connection is dropped (spec 15.7). A rate of 0 holds
    // none. Kestrel
    // drops a write to a client gone without a word, before its abort is told: a flush that finds
    // nothing reading says the answer never went out whole, an IOException
    private static async Task<bool> WritePaced(HttpContext context, PacedAnswer answer)
    {
        var bytes = answer.Bytes;
        var isLate = false;
        long unsent = bytes.Length;

        void Late()
        {
            Volatile.Write(ref isLate, true);
            context.Abort();
            context.Features.Get<SessionHold>()?.End();
            answer.Lost?.Invoke();

            // * true to the first alone: each other hears itself late in turn
            if (answer.Writing.Lose())
            {
                answer.Dropped();
            }
        }

        long Unsent()
        {
            return Interlocked.Read(ref unsent);
        }

        var pace = new SendPace((Late, Unsent), new SendPaceOptions { MinimumSendBytesPerSecond = answer.BytesPerSecond, SendGracePeriod = answer.Grace, Clock = answer.Platform, Queue = QueueOf(context) });

        pace.Hand(bytes.Length);
        answer.Writing.Enter(pace);

        try
        {
            await context.Response.Body.WriteAsync(bytes, context.RequestAborted);

            if ((await context.Response.BodyWriter.FlushAsync(context.RequestAborted)).IsCompleted)
            {
                throw new IOException("the exchange closed before its answer went out");
            }
        }
        catch (Exception reason) when (Volatile.Read(ref isLate) && reason is IOException or OperationCanceledException)
        {
            return true;
        }
        finally
        {
            Interlocked.Exchange(ref unsent, 0);
            answer.Writing.Leave(pace);

            // ! a drop its timer began, or another's, reads the request, which Kestrel disposes of as the exchange
            // returns: a timer that throws there ends the process
            await pace.End();
        }

        return Volatile.Read(ref isLate);
    }

    // the answers its connection carries: over HTTP/1.1 Kestrel serves one at a time
    private static SendQueue? QueueOf(HttpContext context)
    {
        return context.Features.Get<IConnectionItemsFeature>() is { } connection ? SendQueue.Of(connection) : null;
    }

    // ! a connection dropped behind a bound of its own (spec 15.9, 15.12), its exchange lost, as an
    // answer that could not be written is (spec 15.7): its end begun, then reported, why naming the
    // bound in the spec's spelling and its value; once, as it ends, before its unclean close, which
    // is told even when a listener of Error throws, what it threw dropped (spec 15.1)
    private void Drop((Drawn Connection, string Why) dropped)
    {
        var (connection, why) = dropped;
        List<PipeReader>? interrupted = null;

        try
        {
            lock (connection.Telling)
            {
                interrupted = Take(connection);

                if (interrupted is null)
                {
                    return;
                }

                ListenerGuard.TellError(Error, (ServerBounds.DroppedOf(connection.ConnectionHandle, why), connection.ConnectionHandle));
                _listeners.Tell(Close, (false, connection.ConnectionHandle));
            }
        }
        finally
        {
            Interrupt(interrupted);
        }
    }

    private async Task Exchange(HttpContext context)
    {
        var request = context.Request;

        // * a field HTTP would call malformed before anything else is judged (spec 15.12): Kestrel,
        // decoding a field as RequestFields.EncodingOf says, takes an octet past ASCII, which this
        // refuses in a field Bead reads, and a control character, or a value with a space or a tab at
        // either end over HTTP/2 (RFC 9113 §8.2.1), refused in any as HTTP refuses a malformed field,
        // over HTTP/2 by resetting the stream, PROTOCOL_ERROR, as Kestrel resets one of its own; and so
        // a target past visible ASCII, which Kestrel takes as it takes a control character in a field,
        // a Content-Length beside a Transfer-Encoding, or a Transfer-Encoding that lists a coding
        // before its chunked or anything after its first, or that an HTTP/1.0 request carries, its
        // connection closed behind it over HTTP/1.x, and a connection-specific field over HTTP/2,
        // which Kestrel hands on
        if (!HttpServerFields.HasTakenFields(request)
            || !HttpServerFields.IsVisibleTarget(context)
            || HttpServerFields.IsLengthBesideTransferEncoding(request)
            || !RequestFields.IsTransferEncodingFramed(request.Protocol, request.Headers.TransferEncoding)
            || HttpServerFields.HasConnectionSpecificFields(request))
        {
            if (HttpServerFields.ResetMalformedFields(context))
            {
                return;
            }

            await HttpServerFields.RefuseAsHttp(context, StatusCodes.Status400BadRequest);

            return;
        }

        // ! the authority as it came, which a browser writes as it writes its Origin, an IDN in
        // punycode: Request.Host turns punycode into Unicode, and throws on what decodes to none.
        // Kestrel has put HTTP/2's :authority in the Host; an absolute-form target's it reads
        // through a Uri, which lowers its case and drops a default or an empty port and a userinfo,
        // so it is read from the target as it came, and judged as HTTP judges a Host
        var targetAuthority = HttpServerFields.TargetAuthorityOf(context);

        // ! an HTTP/2 request that names no host, with neither :authority nor host, an empty
        // authority, or a host in two lines, is malformed (RFC 9113 §8.3.1, spec 15.12), under * as
        // under any hosts: its stream reset, PROTOCOL_ERROR, as Node's HTTP/2 resets it before any
        // listener, where Kestrel hands on neither field or an empty one as a Host
        if (RequestFields.NamesNoHostOverHttp2(request.Protocol, request.Headers.Host) && HttpServerFields.ResetMalformedFields(context))
        {
            return;
        }

        // ! brackets that hold no IPv6 address, which Kestrel hands on as a Host over either protocol
        if (!HttpServerFields.IsTakenTarget(context) || !HostsAndOrigins.IsWellFormedHost(request.Headers.Host, (HttpProtocol.IsHttp11(request.Protocol), targetAuthority)))
        {
            if (HttpServerFields.ResetMalformedFields(context))
            {
                return;
            }

            await HttpServerFields.RefuseAsHttp(context, StatusCodes.Status400BadRequest);

            return;
        }

        // * an Expect other than 100-continue alone, the last of what HTTP refuses of its own, before
        // its host (spec 15.6, 15.12): 417, unmarked, nothing told, before any 100, since Kestrel
        // sends its own only as a body is first read; over HTTP/1 its socket closed in stages behind
        // a body declared, over HTTP/2 its stream ended and reset NO_ERROR by Kestrel, its session
        // kept (RFC 9113 §8.1), never reset PROTOCOL_ERROR
        if (RequestFields.IsExpectationFailed(request.Protocol, request.Headers.Expect))
        {
            await HttpServerFields.RefuseAsHttp(context, StatusCodes.Status417ExpectationFailed);

            return;
        }

        var authority = HostsAndOrigins.AuthorityOf(request.Headers.Host, targetAuthority);

        if (!HostsAndOrigins.IsTakenHost(authority, _options.Hosts))
        {
            await Finish(context, new End(StatusCodes.Status403Forbidden, HttpRefusals.Host));

            return;
        }

        // ! the path as it came (spec 15.12), octet for octet against the one its pathname writes
        // (spec 15.40): Kestrel's Request.Path decodes it, so /b%65ad would pass a filter in front that
        // keeps /bead
        if (HttpServerFields.PathOf(context) != _pathname)
        {
            await Finish(context, new End(StatusCodes.Status404NotFound, HttpRefusals.Path));

            return;
        }

        if (!IsAllowedOrigin((request, authority)))
        {
            await Finish(context, new End(StatusCodes.Status403Forbidden, HttpRefusals.Origin));

            return;
        }

        var origin = HttpServerFields.HeaderOf(request, HeaderNames.Origin);
        var isListed = HostsAndOrigins.IsListedOrigin(origin, _options.Origins);

        // * every answer a page Origins names can read carries it, a refusal's too, which its client
        // reads; a refusal judged before the origin answers a preflight no browser reads (Fetch
        // §4.8). EndWith and the head writers keep what is set here
        if (isListed)
        {
            context.Response.Headers.AccessControlAllowOrigin = origin;
            context.Response.Headers.AccessControlExposeHeaders = "*";
        }

        // a preflight is no refusal, so EndWith, never Finish: nothing told, no connection drawn; a
        // body it declares is left unread, its socket closed in stages behind it over HTTP/1 (spec 15.12)
        if (isListed && IsMethod(request, "OPTIONS") && request.Headers.ContainsKey(HeaderNames.AccessControlRequestMethod))
        {
            if (HttpServerFields.HasBody(context))
            {
                HttpServerFields.CloseBehind(context);
            }

            await HttpServerFields.EndWith(context, HttpServerFields.PreflightOf(request));

            return;
        }

        if (!IsMethod(request, "GET") && !IsMethod(request, "POST") && !IsMethod(request, "DELETE"))
        {
            await Finish(context, new End(StatusCodes.Status405MethodNotAllowed, HttpRefusals.Method) { Headers = new Dictionary<string, string> { ["allow"] = "GET, POST, DELETE" } });

            return;
        }

        var connectionToken = HttpServerFields.HeaderOf(request, HttpTransport.ConnectionTokenHeader);

        if (connectionToken is null && IsMethod(request, "POST"))
        {
            await (HttpServerFields.IsBeadBody(request) ? Connect(context) : Finish(context, new End(StatusCodes.Status415UnsupportedMediaType, HttpRefusals.Type)));

            return;
        }

        if (connectionToken is null || !IsToken(connectionToken))
        {
            await Finish(context, Malformed);

            return;
        }

        // before its start settled and once its stop began it holds no connection: the token is not
        // looked up, and nothing of the exchange is handed on, as the stop answers each listen it holds
        if (!_life.IsOpen)
        {
            await Finish(context, Unknown);

            return;
        }

        Drawn? connection;

        lock (_gate)
        {
            connection = _byToken.GetValueOrDefault(connectionToken);
        }

        if (connection is null)
        {
            await Finish(context, Unknown);

            return;
        }

        if (IsMethod(request, "DELETE"))
        {
            CloseDrawn(connection, true);
            await Finish(context, Nothing);

            return;
        }

        if (IsMethod(request, "GET"))
        {
            await Hold(context, connection);

            return;
        }

        await (HttpServerFields.IsBeadBody(request) ? Receive(context, connection) : Finish(context, new End(StatusCodes.Status415UnsupportedMediaType, HttpRefusals.Type)));
    }

    // whether a request's method is the one named: a method is case-sensitive (RFC 9110 §9.1)
    private static bool IsMethod(HttpRequest request, string method)
    {
        return string.Equals(request.Method, method, StringComparison.Ordinal);
    }

    // a connect: a connection drawn, registered before its client has its token
    private async Task Connect(HttpContext context)
    {
        var address = AddressOf(context);
        var isListening = HttpServerFields.ListeningOf(context.Request);

        // a connect carries no body, and says whether it listens in the one way
        if (HttpServerFields.HasBody(context) || address is null || isListening is not { } listens)
        {
            await Finish(context, Malformed);

            return;
        }

        Drawn? connection = null;

        lock (_gate)
        {
            // ! judged under the lock, as a stop's snapshot of what it closes is taken under it: one
            // drawn as a stop began is refused, busy, never left registered and never closed; as is
            // one that comes before the start settled
            if (_life.IsOpen && _drawn.Count < _options.MaximumConnections && _perAddress.GetValueOrDefault(address) < _options.MaximumConnectionsPerAddress)
            {
                _ordinal += 1;
                connection = new Drawn(
                    (address, $"type={TransportTypes.Http};ip={address};ordinal={_ordinal}", Base64Url.EncodeToString(RandomNumberGenerator.GetBytes(TokenBytes))),
                    listens)
                {
                    Ordinal = _ordinal,
                    Port = context.Connection.RemotePort,
                };
                _drawn[connection.ConnectionHandle] = connection;
                _gates[connection.ConnectionHandle] = connection;
                _byToken[connection.ConnectionToken] = connection;
                _perAddress[address] = _perAddress.GetValueOrDefault(address) + 1;
                Rest(connection);

                // ! its telling lock taken as it is registered, under the transport's lock here
                // alone, since no other thread holds the lock of a connection it cannot find yet:
                // its opening is told before anything else of it, a close a stop or its idle timer
                // begins at once among it; released before the first await, a lock being its thread's
                connection.Telling.Enter();
            }
        }

        if (connection is null)
        {
            await Finish(context, Busy);

            return;
        }

        try
        {
            _listeners.Tell(Connection, connection.ConnectionHandle);
        }
        finally
        {
            connection.Telling.Exit();
        }

        // the listen taken, said back, so a client whose header something on the way dropped never
        // listens where it would be refused
        var headers = new Dictionary<string, string> { [HttpTransport.ConnectionTokenHeader] = connection.ConnectionToken };

        if (listens)
        {
            headers[HttpTransport.ListenHeader] = "?1";
        }

        await Finish(context, new End(StatusCodes.Status201Created) { Headers = headers });
    }

    // one envelope of a connection drawn, received by the exchange
    private Task Receive(HttpContext context, Drawn connection)
    {
        return _exchange.Receive(context, connection);
    }

    // an exchange under way on its connection, its idle timer stopped; none past the bound on what
    // one connection has under way
    private Waiting? BeginExchange(Drawn connection, PipeReader reading)
    {
        Waiting? waiting = new() { Reading = reading };

        lock (_gate)
        {
            // a bound on what one connection has under way, cancels included, well past what its
            // waiting requests may be: those are refused at their prefix
            if (connection.Open >= 2L * _options.MaximumWaitingExchanges)
            {
                waiting = null;
            }
            else
            {
                connection.Open += 1;
                connection.LastActivity = _clock.GetUtcNow();
                StopIdle(connection);
            }
        }

        return waiting;
    }

    // an exchange done, both its request and its response: its connection rests once it has none
    private void EndExchange(Drawn connection)
    {
        lock (_gate)
        {
            connection.Open -= 1;

            if (_drawn.GetValueOrDefault(connection.ConnectionHandle) == connection)
            {
                Rest(connection);
            }
        }
    }

    // a body read whole: whether its connection is gone, and whether its exchange ended as it came
    private (bool IsGone, bool IsEnded) FinishBody((Drawn Connection, Waiting Waiting) call)
    {
        var (connection, waiting) = call;

        lock (_gate)
        {
            waiting.Reading = null;

            // its connection closed while its body came: its client learns it is gone
            if (_drawn.GetValueOrDefault(connection.ConnectionHandle) != connection)
            {
                waiting.IsEnded = true;

                return (true, true);
            }

            // answered while its body came: never handed on
            if (waiting.IsEnded)
            {
                return (false, true);
            }
        }

        return (false, false);
    }

    // * an envelope read whole, handed on now; or, its connection paused by its router or holding
    // what it paused for, at its gate, in order, handed on once resumed, from a step of its own
    // (spec 15.12)
    private Task<HandOff> HandOnGated((Drawn Connection, Waiting Waiting, TransportMessage Message) call)
    {
        var gated = new Gated(call.Waiting, call.Message);

        if (call.Connection.Gate.Offer(gated))
        {
            return Task.FromResult(HandOn(call));
        }

        return gated.HandedOff.Task;
    }

    // * a resume's step: what waited at a connection's gate handed on, in order, each after asking
    // whether its router paused it again, which handing one may do
    private void HandHeld(Drawn connection)
    {
        while (connection.Gate.TryTake(out var gated))
        {
            try
            {
                gated.HandedOff.TrySetResult(HandOn((connection, gated.Waiting, gated.Message)));
            }
            catch (Exception reason)
            {
                gated.HandedOff.TrySetException(reason);
            }
        }
    }

    /// <summary>
    /// Pauses a connection (spec 15.12): each envelope read whole waits at its gate, in order, its
    /// body still charged to <c>bodyBytesBudget</c>, its request's head and any other's 204 going
    /// once it is handed on; its exchanges wait under the bound on what one connection has under
    /// way, twice <c>maximumWaitingExchanges</c>, past which an exchange is refused 429 <c>busy</c>
    /// with <c>Retry-After: 1</c>. Its listen goes on, the outbox's bound pacing its client.
    /// Nothing for a connection it does not hold.
    /// </summary>
    public void Pause(string connectionHandle)
    {
        // ! its gate's own lock alone, never the telling lock nor the transport's: a pause comes
        // from within a telling
        if (_gates.TryGetValue(connectionHandle, out var connection))
        {
            connection.Gate.Pause();
        }
    }

    /// <summary>
    /// Resumes a connection: what waited at its gate handed on, in order, from a step of its own,
    /// never within this call. Nothing for a connection it does not hold.
    /// </summary>
    public void Resume(string connectionHandle)
    {
        if (_gates.TryGetValue(connectionHandle, out var connection))
        {
            Reopen(connection);
        }
    }

    // what waits at a connection's gate: the tests' way to see an exchange reach it
    internal int HeldOf(string connectionHandle)
    {
        return _gates.TryGetValue(connectionHandle, out var connection) ? connection.Gate.Count : 0;
    }

    // a connection's gate opened, what waits at it handed on from a step of its own
    private void Reopen(Drawn connection)
    {
        if (connection.Gate.Resume())
        {
            ThreadPool.QueueUserWorkItem(
                (held) =>
                {
                    HandHeld(held);
                },
                connection,
                preferLocal: false);
        }
    }

    // ! an envelope read whole, told to the router as one with what the registry holds, so never
    // after its connection's close: its connection gone, it ends untold, its client learning it is
    // gone; a request answered as it came is never handed on, and one handed on is owed its answer
    private HandOff HandOn((Drawn Connection, Waiting Waiting, TransportMessage Message) call)
    {
        var (connection, waiting, message) = call;

        lock (connection.Telling)
        {
            lock (_gate)
            {
                if (_drawn.GetValueOrDefault(connection.ConnectionHandle) != connection)
                {
                    waiting.IsEnded = true;
                    waiting.Ended.TrySetResult(new Ending { IsGone = true });

                    return HandOff.Gone;
                }

                if (waiting.Prefix is { Kind: EnvelopeKind.Request })
                {
                    if (waiting.IsEnded)
                    {
                        return HandOff.Answered;
                    }

                    waiting.IsDelivered = true;
                }
            }

            _listeners.Tell(Message, (message, connection.ConnectionHandle));
        }

        return HandOff.Told;
    }

    // * a request handed on, still waiting — not answered as it came — arms its one timer: its head's
    // delay first, then what is left of its exchange timeout; under an exchange timeout of 40 ms or
    // less, the exchange timer alone, whose close sends its head and cuts its exchange (spec 15.7)
    private void WaitAfterHandOff((Drawn Connection, Waiting Waiting, uint CallId) call)
    {
        var (connection, waiting, callId) = call;
        var exchangeTimeout = _options.ExchangeTimeout;
        var isCutFirst = exchangeTimeout != Timeout.InfiniteTimeSpan && exchangeTimeout <= HeadDelay;

        lock (_gate)
        {
            if (connection.Waiting.GetValueOrDefault(callId) == waiting)
            {
                waiting.Timer = _clock.CreateTimer(
                    (_) =>
                    {
                        if (isCutFirst)
                        {
                            CloseDrawn(connection, false);
                        }
                        else
                        {
                            HeadDue((connection, waiting));
                        }
                    },
                    null,
                    isCutFirst ? exchangeTimeout : HeadDelay,
                    Timeout.InfiniteTimeSpan);
            }
        }
    }

    // a request still unanswered once its head waited 40 ms: its head goes, on its exchange's own
    // flow, and its timer is armed again for what is left of its exchange timeout, or not at all
    // under one of never
    private void HeadDue((Drawn Connection, Waiting Waiting) call)
    {
        var (connection, waiting) = call;

        lock (_gate)
        {
            // ! ended stands for out of its connection's waiting: whatever takes it out — an answer, a
            // cancel, a close, an early end — ends it under this same lock
            if (waiting.IsEnded)
            {
                return;
            }

            waiting.HeadDue.TrySetResult();
            waiting.Timer?.Dispose();
            waiting.Timer = null;

            if (_options.ExchangeTimeout != Timeout.InfiniteTimeSpan)
            {
                waiting.Timer = _clock.CreateTimer(
                    (_) =>
                    {
                        CloseDrawn(connection, false);
                    },
                    null,
                    _options.ExchangeTimeout - HeadDelay,
                    Timeout.InfiniteTimeSpan);
            }
        }
    }

    // bytes of body charged against the server's budget: whether it is now past it
    private bool ChargeBody(int count)
    {
        lock (_gate)
        {
            _bodyBytes += count;

            return _bodyBytes > _options.BodyBytesBudget;
        }
    }

    // bytes of body given back to the server's budget
    private void ReleaseBody(long charged)
    {
        lock (_gate)
        {
            _bodyBytes -= charged;
        }
    }

    // what the first 8 bytes say: a request waits under its call id from now on; or how the
    // exchange is refused
    private End? Classify(ReadOnlySpan<byte> head, (Drawn Connection, Waiting Waiting) call)
    {
        var (connection, waiting) = call;
        var layout = head[0];
        var kind = (EnvelopeKind)head[1];
        var callId = BinaryPrimitives.ReadUInt32BigEndian(head[4..]);

        if (layout is < HttpTransport.FirstLayout or > HttpTransport.LastLayout)
        {
            return Malformed;
        }

        lock (_gate)
        {
            if (kind != EnvelopeKind.Request)
            {
                waiting.Prefix = (callId, kind);

                return null;
            }

            // a client's call ids are odd, and none is 0
            if (callId % 2 == 0)
            {
                return Malformed;
            }

            if (connection.Waiting.ContainsKey(callId))
            {
                return new End(StatusCodes.Status409Conflict, HttpRefusals.CallWaiting);
            }

            if (connection.Waiting.Count >= _options.MaximumWaitingExchanges)
            {
                return BusyExchanges;
            }

            waiting.Prefix = (callId, kind);

            if (connection.Buried.Remove(callId, out var burial))
            {
                burial.Dispose();
                waiting.IsCancelled = true;
            }

            connection.Waiting[callId] = waiting;

            return null;
        }
    }

    // a cancel is never answered: the exchange of its call ends empty — a 200 with no body once its
    // head went — or, its body still coming, once whole; one that has not come is buried
    private void Cancel((Drawn Connection, uint CallId) call)
    {
        var (connection, callId) = call;

        lock (_gate)
        {
            if (!connection.Waiting.TryGetValue(callId, out var cancelled))
            {
                Bury(connection, callId);
            }
            else if (cancelled.IsDelivered)
            {
                connection.Waiting.Remove(callId);
                cancelled.IsEnded = true;
                cancelled.Timer?.Dispose();
                cancelled.Ended.TrySetResult(new Ending { End = Nothing });
            }
            else
            {
                cancelled.IsCancelled = true;
            }
        }
    }

    // ends an exchange now, before its body or its answer
    private void EndEarly((Drawn Connection, Waiting Waiting) call)
    {
        var (connection, waiting) = call;

        lock (_gate)
        {
            waiting.IsEnded = true;
            waiting.Timer?.Dispose();

            if (waiting.Prefix is { } prefix && connection.Waiting.GetValueOrDefault(prefix.CallId) == waiting)
            {
                connection.Waiting.Remove(prefix.CallId);
            }
        }
    }

    // an exchange closed before the transport ended it: lost, its connection with it
    private void Lose((Drawn Connection, Waiting Waiting) call)
    {
        bool isLost;

        lock (_gate)
        {
            isLost = !call.Waiting.IsEnded;
        }

        if (isLost)
        {
            CloseDrawn(call.Connection, false);
        }
    }

    // a cancel that came before its request: the request, when it comes, is dropped; only the
    // client's call ids, and so many as a connection has requests waiting
    private void Bury(Drawn connection, uint callId)
    {
        if (callId % 2 == 0 || connection.Buried.Count >= _options.MaximumWaitingExchanges)
        {
            return;
        }

        if (connection.Buried.Remove(callId, out var previous))
        {
            previous.Dispose();
        }

        ITimer? burial = null;

        burial = _clock.CreateTimer(
            (_) =>
            {
                lock (_gate)
                {
                    if (connection.Buried.GetValueOrDefault(callId) == burial)
                    {
                        connection.Buried.Remove(callId);
                    }
                }
            },
            null,
            Burial,
            Timeout.InfiniteTimeSpan);
        connection.Buried[callId] = burial;
    }

    // a listen: what it acknowledges goes, and it brings back what is left — at once, or once
    // something comes within its wait. One listen at a time: a second ends the first, empty, and
    // takes its place. A listen its client loses closes nothing: what it carried comes again.
    private async Task Hold(HttpContext context, Drawn connection)
    {
        Holding?.Invoke(connection.ConnectionHandle);

        var after = HttpServerFields.CountOf(context.Request, HttpTransport.AfterHeader, new CountOptions { IsRequired = true });
        var wait = HttpServerFields.CountOf(context.Request, HttpTransport.WaitHeader);
        var listening = new Listening(connection);
        End? refused = null;

        lock (_gate)
        {
            // its token looked up again, as it is held: a connection closed since is gone
            if (_byToken.GetValueOrDefault(connection.ConnectionToken) != connection)
            {
                refused = Unknown;
            }
            else if (!connection.IsListening)
            {
                refused = new End(StatusCodes.Status409Conflict, HttpRefusals.ListenUndeclared);
            }
            else if (HttpServerFields.HasBody(context) || after is null || wait is null || after > connection.Sequence)
            {
                refused = Malformed;
            }
            else
            {
                connection.Outbox.RemoveAll((outgoing) =>
                {
                    return outgoing.Sequence <= after;
                });
                connection.OutboxBytes = connection.Outbox.Sum((outgoing) =>
                {
                    return (long)outgoing.Bytes.Length;
                });
                connection.Open += 1;
                connection.LastActivity = _clock.GetUtcNow();
                StopIdle(connection);

                if (connection.Listen is { } replaced)
                {
                    replaced.Replacer = listening;
                    Answer(replaced, Nothing);
                }

                if (connection.Outbox.Count > 0 || wait == 0)
                {
                    Answer(listening, Nothing);
                }
                else
                {
                    connection.Listen = listening;
                    listening.Timer = _clock.CreateTimer(
                        (_) =>
                        {
                            lock (_gate)
                            {
                                Answer(listening, Nothing);
                            }
                        },
                        null,
                        TimeSpan.FromMilliseconds(Math.Min(wait.Value, (long)_options.MaximumWait.TotalMilliseconds)),
                        Timeout.InfiniteTimeSpan);
                }
            }
        }

        if (refused is not null)
        {
            await Finish(context, refused);

            return;
        }

        try
        {
            TellListen((true, connection));
            listening.Told.TrySetResult();

            var ending = await listening.Ended.Task.WaitAsync(context.RequestAborted);

            if (ending.Sequence is { } sequence)
            {
                var response = context.Response;

                response.StatusCode = StatusCodes.Status200OK;
                HttpServerFields.StampOf(response);
                response.ContentType = HttpTransport.BatchMediaType;
                response.ContentLength = ending.Bytes.Length;
                response.Headers[HttpTransport.SequenceHeader] = sequence.ToString(CultureInfo.InvariantCulture);

                // ! at its pace: past it, an answer that could not be written, its exchange lost, its
                // connection dropped at both ends, reported (spec 15.7, 15.12)
                void Dropped()
                {
                    Drop((connection, ServerBounds.LateOf((_options.MinimumSendBytesPerSecond, _options.SendGracePeriod))));
                }

                if (await WritePaced(context, new PacedAnswer { Bytes = ending.Bytes, Dropped = Dropped, Writing = connection.Writing, BytesPerSecond = _options.MinimumSendBytesPerSecond, Grace = _options.SendGracePeriod, Platform = _platform }))
                {
                    return;
                }

                await response.CompleteAsync();
            }
            else
            {
                // ! a listen ended as its connection closes is 15.7's close, never told
                await (ending.IsGone ? HttpServerFields.EndWith(context, Unknown) : Finish(context, ending.End ?? Nothing));
            }
        }
        catch (Exception reason) when (reason is IOException or OperationCanceledException)
        {
            // a listen its client loses closes nothing: what it carried comes again to the next
        }
        finally
        {
            lock (_gate)
            {
                listening.Timer?.Dispose();

                if (connection.Listen == listening)
                {
                    connection.Listen = null;
                }

                connection.Open -= 1;

                if (_drawn.GetValueOrDefault(connection.ConnectionHandle) == connection)
                {
                    Rest(connection);
                }
            }

            // ! a listen another replaced tells its end once its replacer told it is held, as one
            // thread tells them: so a count of the listens held never falls to 0 as one takes over
            if (listening.Replacer is { } replacer)
            {
                await replacer.Told.Task;
            }

            TellListen((false, connection));
        }
    }

    // a listen held, or ended, told while its connection stands, as one with its close: never after
    private void TellListen((bool IsHeld, Drawn Connection) listen)
    {
        var (isHeld, connection) = listen;

        lock (connection.Telling)
        {
            bool isDrawn;

            lock (_gate)
            {
                isDrawn = _drawn.GetValueOrDefault(connection.ConnectionHandle) == connection;
            }

            if (isDrawn)
            {
                _listeners.Tell(Listen, (isHeld, connection.ConnectionHandle));
            }
        }
    }

    // a listen ends: with what waits for it, as a batch, or, nothing waiting, with `end`; under the lock
    private static void Answer(Listening listening, End end)
    {
        var connection = listening.Connection;

        if (connection.Listen == listening)
        {
            connection.Listen = null;
        }

        listening.Timer?.Dispose();

        if (connection.Outbox.Count == 0)
        {
            listening.Ended.TrySetResult(new Ending { End = end });

            return;
        }

        // what waits follows what was acknowledged, one by one: the first is the last minus the rest
        var batch = new byte[connection.Outbox.Sum((outgoing) =>
        {
            return LengthBytes + outgoing.Bytes.Length;
        })];
        var offset = 0;

        foreach (var (bytes, _) in connection.Outbox)
        {
            BinaryPrimitives.WriteUInt32BigEndian(batch.AsSpan(offset), (uint)bytes.Length);
            bytes.CopyTo(batch.AsSpan(offset + LengthBytes));
            offset += LengthBytes + bytes.Length;
        }

        listening.Ended.TrySetResult(new Ending { Bytes = batch, Sequence = connection.Sequence - connection.Outbox.Count + 1 });
    }

    // an envelope of the server's own waits in its connection's outbox, numbered, for a listen to
    // bring it back; false past the outbox's bound, its client having fallen behind; under the lock
    private bool Enqueue(Drawn connection, ReadOnlyMemory<byte> bytes)
    {
        if (connection.OutboxBytes + bytes.Length > _options.MaximumOutboxBytes)
        {
            return false;
        }

        connection.Sequence += 1;
        connection.Outbox.Add((bytes.ToArray(), connection.Sequence));
        connection.OutboxBytes += bytes.Length;

        if (connection.Listen is { } listening)
        {
            Answer(listening, Nothing);
        }

        return true;
    }

    // a connection idle — no exchange under way — closes past its timeout; under the lock
    private void Rest(Drawn connection)
    {
        StopIdle(connection);

        if (_options.InactivityTimeout == Timeout.InfiniteTimeSpan || connection.Open > 0)
        {
            return;
        }

        connection.Idle = _clock.CreateTimer(
            (_) =>
            {
                CloseDrawn(connection, false);
            },
            null,
            _options.InactivityTimeout,
            Timeout.InfiniteTimeSpan);
    }

    private static void StopIdle(Drawn connection)
    {
        connection.Idle?.Dispose();
        connection.Idle = null;
    }

    private void CloseDrawn(Drawn connection, bool isClean)
    {
        List<PipeReader>? interrupted = null;

        try
        {
            lock (connection.Telling)
            {
                interrupted = Take(connection);

                if (interrupted is not null)
                {
                    _listeners.Tell(Close, (isClean, connection.ConnectionHandle));
                }
            }
        }
        finally
        {
            Interrupt(interrupted);
        }
    }

    // the bodies still coming of the requests a close ended, their reads ended so each is answered
    // the marked 404 now, its head not out: once its close is told, nothing held
    private static void Interrupt(List<PipeReader>? interrupted)
    {
        foreach (var reading in interrupted ?? [])
        {
            reading.CancelPendingRead();
        }
    }

    // a connection's end begun, under its telling lock: out of the registry, each exchange still
    // waiting told by the marked 404 until its request is handed on, then by its exchange cut after
    // its head, as a lost one is: a request handed on ran, which no refusal may deny. What reads the
    // bodies of those still coming, for its caller to end; none once its end began already
    private List<PipeReader>? Take(Drawn connection)
    {
        var interrupted = new List<PipeReader>();

        lock (_gate)
        {
            if (_drawn.GetValueOrDefault(connection.ConnectionHandle) != connection)
            {
                return null;
            }

            _drawn.Remove(connection.ConnectionHandle);
            _gates.TryRemove(connection.ConnectionHandle, out _);
            _byToken.Remove(connection.ConnectionToken);

            // what waited at its gate goes with it, its client told it is gone; and its gate opens,
            // so what reaches it after is told it is gone too
            foreach (var gated in connection.Gate.Drop())
            {
                gated.Waiting.IsEnded = true;
                gated.Waiting.Ended.TrySetResult(new Ending { IsGone = true });
                gated.HandedOff.TrySetResult(HandOff.Gone);
            }

            Reopen(connection);

            var others = _perAddress.GetValueOrDefault(connection.Address) - 1;

            if (others == 0)
            {
                _perAddress.Remove(connection.Address);
            }
            else
            {
                _perAddress[connection.Address] = others;
            }

            StopIdle(connection);

            foreach (var burial in connection.Buried.Values)
            {
                burial.Dispose();
            }

            connection.Buried.Clear();

            foreach (var waiting in connection.Waiting.Values)
            {
                waiting.IsEnded = true;
                waiting.Timer?.Dispose();
                waiting.Ended.TrySetResult(new Ending { IsDelivered = waiting.IsDelivered, IsGone = true });

                if (waiting.Reading is { } reading)
                {
                    interrupted.Add(reading);
                }
            }

            connection.Waiting.Clear();
            connection.Outbox.Clear();
            connection.OutboxBytes = 0;

            if (connection.Listen is { } listening)
            {
                connection.Listen = null;
                listening.Timer?.Dispose();
                listening.Ended.TrySetResult(new Ending { IsGone = true });
            }
        }

        return interrupted;
    }

    // a listen held until something comes for it, or its wait is over; touched under the lock
    private sealed class Listening(Drawn connection)
    {
        public Drawn Connection { get; } = connection;

        public ITimer? Timer { get; set; }

        public TaskCompletionSource<Ending> Ended { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        // the listen that took its place, set under the lock as it does
        public Listening? Replacer { get; set; }

        // done once its own start is told
        public TaskCompletionSource Told { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    // a connection's own state, which nothing outside the transport reaches; touched under the lock
    private sealed class Drawn((string Address, string ConnectionHandle, string ConnectionToken) names, bool isListening)
    {
        public string Address { get; } = names.Address;

        public string ConnectionHandle { get; } = names.ConnectionHandle;

        public string ConnectionToken { get; } = names.ConnectionToken;

        // its client said at connect that it listens: the server may send of its own
        public bool IsListening { get; } = isListening;

        // ! what is told of it — its opening, an envelope, a listen, its close — told one at a time,
        // each as one with what the registry holds as it is told, as the TypeScript side's one thread
        // tells them: it leaves the registry only under this lock, its close told with it, so nothing
        // of it is told after its close. Taken before the transport's lock, never under it but as
        // it is drawn; its listeners are told under it, the router's posting to its scheduler and
        // returning, so a listener that waits on another exchange of its connection waits for ever
        public Lock Telling { get; } = new();

        // the rank it was drawn at, which its handle ends with
        public required long Ordinal { get; init; }

        // its client's port at connect
        public required int Port { get; init; }

        // when an exchange of an envelope, or a listen, last began on it; none until one has
        public DateTimeOffset? LastActivity { get; set; }

        // the call ids of the client's a cancel came for before their request, each until it lapses
        public Dictionary<uint, ITimer> Buried { get; } = [];

        public ITimer? Idle { get; set; }

        // the listen held, when one is
        public Listening? Listen { get; set; }

        // the exchanges under way, listens included: the connection is idle at none
        public int Open { get; set; }

        // what the server sent of its own and no listen acknowledged yet, in order
        public List<(byte[] Bytes, long Sequence)> Outbox { get; } = [];

        public long OutboxBytes { get; set; }

        // the number of the last envelope put in the outbox; the first is 1
        public long Sequence { get; set; }

        // the exchanges of requests, by call id, from their first 8 bytes to their answer
        public Dictionary<uint, Waiting> Waiting { get; } = [];

        // the answers it still writes, each past its hand-off to its socket
        public Writing Writing { get; } = new();

        // * its gate: the envelopes read whole while its router paused it, each handed on once
        // resumed, in order, or told it is gone with it (spec 15.12); under its own lock
        public TransportHold<Gated> Gate { get; } = new();
    }

    // the answers a connection still writes, by their paces: past the deadline of one, each is lost
    // with it, one that begins later too, since the connection is gone at both ends (spec 15.7)
    private sealed class Writing
    {
        private readonly Lock _gate = new();
        private readonly HashSet<SendPace> _paces = [];
        private bool _isLost;

        public void Enter(SendPace pace)
        {
            lock (_gate)
            {
                if (!_isLost)
                {
                    _paces.Add(pace);

                    return;
                }
            }

            pace.Lose();
        }

        public void Leave(SendPace pace)
        {
            lock (_gate)
            {
                _paces.Remove(pace);
            }
        }

        // each lost, true to the first who asks
        public bool Lose()
        {
            List<SendPace> lost;

            lock (_gate)
            {
                if (_isLost)
                {
                    return false;
                }

                _isLost = true;
                lost = [.. _paces];
            }

            // ! outside its lock: each lost comes back here, and its exchange leaves as it ends
            foreach (var pace in lost)
            {
                pace.Lose();
            }

            return true;
        }
    }

    // an answer's bytes, the pace they are held to on their platform's clock, and what is told once
    // they are past it: that it is lost, and that its connection is dropped with it
    private sealed record PacedAnswer
    {
        public required ReadOnlyMemory<byte> Bytes { get; init; }

        public required int BytesPerSecond { get; init; }

        public required TimeSpan Grace { get; init; }

        public required TimeProvider Platform { get; init; }

        public Action? Lost { get; init; }

        public required Action Dropped { get; init; }

        public required Writing Writing { get; init; }
    }

    // an envelope at its connection's gate, and what its hand-on came to, once it came
    private sealed record Gated(Waiting Waiting, TransportMessage Message)
    {
        public TaskCompletionSource<HandOff> HandedOff { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }
}
