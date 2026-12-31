using System.Diagnostics;
using System.Globalization;
using System.IO.Pipelines;
using System.Net;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using Bead.Protobuf;
using Google.Protobuf;
using Google.Protobuf.Reflection;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Connections;
using Microsoft.AspNetCore.Connections.Features;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Net.Http.Headers;

namespace Bead.Transcoding.Http;

/// <summary>
/// A gateway of HTTP/JSON transcoding (decision 0037, spec/transcoding.md): an HTTP server that
/// answers each procedure's routes by calling it as one more Bead client of its application's
/// server. It judges a request by the gates of transcoding 10.1 in their order — the HTTP server's
/// hosts, origins, CORS and bounds of spec 15.12, Fetch Metadata —, binds it, reads its body by Bead's
/// mapping, and calls its procedure through one Bead connection drawn for its exchange and closed
/// as its response ends, over the in-memory transport its server takes through a join: every
/// bound, admission, subscription and session of a connection one caller's. A result is 200 in
/// Bead's proto JSON form, a failure a problem of RFC 9457 by where it arose, a stream Server-Sent
/// Events at its reader's pace. It answers on a listener of its own, <see cref="Start"/>, or as an
/// endpoint an ASP.NET Core application maps, <see cref="HttpGatewayEndpoints.MapBeadGateway"/>.
/// </summary>
public sealed class HttpGateway : IAsyncDisposable
{
    // what the transport's refusals are marked with (spec 15.6), which a client tells from a call's answer
    private const string RefusalHeader = "bead-refusal";
    private const string DocumentPath = "/openapi.json";
    private const string EventStreamType = "text/event-stream";

    // the largest JWT a request's header holds with no other block (spec 4.4)
    private const int JwtBytes = 1_004;

    // the code a malformed HTTP/2 request's stream is reset with (RFC 9113 §7)
    private const int ProtocolError = 0x1;

    // the methods in the order an allow names them (transcoding 3.10)
    private static readonly string[] MethodOrder = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

    // the methods a rule of http.proto's names, in upper case
    private static readonly HashSet<string> RuleMethods = new(["GET", "PUT", "POST", "DELETE", "PATCH"], StringComparer.Ordinal);

    // what an exchange's items hold once its body was read whole, an object of the gateway's own
    private static readonly object BodyRead = new();

    // what a socket closed in stages reads of what still comes at once, and drops
    private const int LingerReadBytes = 65_536;

    // how long its stop lets Kestrel write out the answers already whole before it cuts what is left,
    // as the HTTP transport's does: with no time left, Kestrel resets the connection over the last
    // bytes of one. A connection that sent half a head takes it whole
    private static readonly TimeSpan StopGrace = TimeSpan.FromSeconds(1);

    private readonly HttpGatewayOptions _options;
    // its options' KeepAliveTimeout, or their HeadersTimeout where none is given
    private readonly TimeSpan _keepAliveTimeout;
    // the router limits of each exchange's client, judged as it is built
    private readonly RouterLimits _limits;
    private readonly ProxyTrust _proxyTrust;
    private readonly TimeProvider _clock;
    private readonly TimeSpan _heartbeat;
    private readonly List<Served> _served = [];
    private readonly JsonForm _form;
    private readonly HttpBinding _binding;
    private readonly Written? _document;
    private readonly ConditionalWeakTable<HttpContext, DropState> _drops = new();

    // what it holds at once, under its lock: its calls and its streams, in all and by address, and
    // the bytes of body being read
    private readonly Lock _gate = new();
    private readonly Dictionary<string, int> _callsByAddress = [];
    private readonly Dictionary<string, int> _streamsByAddress = [];
    private int _calls;
    private int _streams;
    private long _bodyBytes;

    // every exchange under way, whichever listener brought it, which a stop ends
    private readonly HashSet<UnderWay> _live = [];

    // where it listens: its listener's life, a server's transport's, and what its start bound
    private readonly TransportServerLife _life = new("the gateway", "a gateway listens once");
    private WebApplication? _application;

    /// <summary>
    /// A gateway, not yet listening, its options held: its router limits judged first, by spec
    /// 12.2's order, and under <see cref="GatewayAuthorization.BearerJwt"/>, which presents a JWT,
    /// its floor too, as limits that do not hold together, an <see cref="ArgumentException"/>
    /// (transcoding 10.2); then an entry of its hosts, origins or proxies none
    /// takes, a member that parts from its policy, a route of a method none of <c>http.proto</c>'s, of
    /// a template off its grammar or that ties another of its method, or a notification where its
    /// procedure does not notify, or none
    /// where it does, is an <see cref="ArgumentException"/>; a bound not above 0, or a duration off
    /// its range, an <see cref="ArgumentOutOfRangeException"/>.
    /// </summary>
    public HttpGateway(HttpGatewayOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(options.Transport);
        ArgumentNullException.ThrowIfNull(options.Routes);

        // * its limits before any option of its own: a limit refused as it is built, never on each
        // exchange that builds its client (transcoding 10.2)
        _limits = (options.Limits ?? RouterLimits.Default).Validate();

        if (options.Authorization == GatewayAuthorization.BearerJwt)
        {
            CredentialResolver.AssertLimits(_limits, true);
        }

        var applied = PolicyApplied(options);

        // as HttpPolicy.Of checks a policy, whose bounds may each be absent; a gateway has every one
        HostsAndOrigins.AssertHosts(applied.Hosts, nameof(HttpGatewayOptions.Hosts));
        HostsAndOrigins.AssertOrigins(applied.Origins, nameof(HttpGatewayOptions.Origins));
        _proxyTrust = Bead.TrustedProxies.TrustOf((applied.TrustedProxies, nameof(HttpGatewayOptions.TrustedProxies)), (applied.UnnamedProxies, nameof(HttpGatewayOptions.UnnamedProxies)));
        ServerBounds.AssertCount((nameof(HttpGatewayOptions.BodyBytesBudget), applied.BodyBytesBudget));
        ServerBounds.AssertCount((nameof(HttpGatewayOptions.MaximumBodyBytes), applied.MaximumBodyBytes));
        ServerBounds.AssertCount((nameof(HttpGatewayOptions.MaximumConnections), applied.MaximumConnections));
        ServerBounds.AssertCount((nameof(HttpGatewayOptions.MaximumConnectionsPerAddress), applied.MaximumConnectionsPerAddress));
        ServerBounds.AssertCount((nameof(HttpGatewayOptions.MinimumBodyBytesPerSecond), applied.MinimumBodyBytesPerSecond));
        ServerBounds.AssertCountOrNone((nameof(HttpGatewayOptions.MinimumSendBytesPerSecond), applied.MinimumSendBytesPerSecond));

        var headersTimeout = Clocks.AssertHeldFinite((nameof(HttpGatewayOptions.HeadersTimeout), nameof(HttpGatewayOptions.HeadersTimeout)), applied.HeadersTimeout);

        _keepAliveTimeout = Clocks.AssertHeldFinite((nameof(HttpGatewayOptions.KeepAliveTimeout), nameof(HttpGatewayOptions.KeepAliveTimeout)), applied.KeepAliveTimeout ?? headersTimeout);
        _options = applied with
        {
            Hosts = applied.Hosts is { } hosts ? [.. hosts] : null,
            Origins = [.. applied.Origins ?? []],
            Routes =
            [
                .. applied.Routes.Select((route) =>
                {
                    return route with { FailureStatuses = route.FailureStatuses?.ToDictionary() };
                }),
            ],
            HeadersTimeout = headersTimeout,
            BodyGracePeriod = Clocks.AssertHeldFinite((nameof(HttpGatewayOptions.BodyGracePeriod), nameof(HttpGatewayOptions.BodyGracePeriod)), applied.BodyGracePeriod),
            SendGracePeriod = Clocks.AssertHeldFinite((nameof(HttpGatewayOptions.SendGracePeriod), nameof(HttpGatewayOptions.SendGracePeriod)), applied.SendGracePeriod),
        };
#pragma warning disable RS0030 // the clock given defaults to the platform's, read where the stack starts
        _clock = options.Clock ?? TimeProvider.System;
#pragma warning restore RS0030
        Timeout = Clocks.AssertHeld((nameof(HttpGatewayOptions.Timeout), nameof(HttpGatewayOptions.Timeout)), options.Timeout);
        _heartbeat = Clocks.AssertHeld((nameof(HttpGatewayOptions.Heartbeat), nameof(HttpGatewayOptions.Heartbeat)), options.Heartbeat);

        if (!Enum.IsDefined(options.Authorization))
        {
            throw new ArgumentOutOfRangeException(nameof(options), "a gateway's authorization is elsewhere or bearer-jwt");
        }

        ServerBounds.AssertCount((nameof(HttpGatewayOptions.Window), options.Window));
        ServerBounds.AssertCount((nameof(HttpGatewayOptions.MaximumExchanges), options.MaximumExchanges));
        ServerBounds.AssertCount((nameof(HttpGatewayOptions.MaximumExchangesPerAddress), options.MaximumExchangesPerAddress));
        ServerBounds.AssertCount((nameof(HttpGatewayOptions.MaximumUnsentBytes), options.MaximumUnsentBytes));

        foreach (var route in _options.Routes)
        {
            var name = route.Procedure.ProcedureName;

            foreach (var (code, status) in route.FailureStatuses ?? new Dictionary<ushort, int>())
            {
                // 401, 405, 407 and 426 need a field the gateway does not write, and a client may
                // resend of itself on 408, 417, 421 and 425 (7.8)
                if (!route.Failures.Values.Contains(code) || status is < 400 or > 599 or 401 or 405 or 407 or 408 or 417 or 421 or 425 or 426)
                {
                    throw new ArgumentException(string.Create(CultureInfo.InvariantCulture, $"{name}'s failure statuses take a code of its catalogue and a status of 400 to 599 but 401, 405, 407, 408, 417, 421, 425 and 426: {code} is given {status}"), nameof(options));
                }
            }

            // a notification exactly where its procedure notifies, by the kind its descriptor sets
            if ((route.Notification is null) == (route.Procedure.ProcedureKind == ProcedureKind.Notifies))
            {
                throw new ArgumentException($"{name}'s notification is its route's exactly where it notifies", nameof(options));
            }

            for (var index = 0; index < route.Routes.Count; index += 1)
            {
                var rule = route.Routes[index];

                if (!RuleMethods.Contains(rule.Method) || rule.Template is null)
                {
                    throw new ArgumentException($"{name}'s route is a method of http.proto's and a template", nameof(options));
                }

                HttpTemplate template;

                try
                {
                    template = HttpTemplate.Parse(rule.Template);
                }
                catch (FormatException reason)
                {
                    throw new ArgumentException($"{name}'s route {rule.Method} {rule.Template}: {reason.Message}", nameof(options), reason);
                }

                _served.Add(new Served(route, rule, template));
            }
        }

        // ! two routes of one method that tie are refused as the gateway is built, naming both (3.5): a
        // table is a list, which two tables built apart may join with a tie no builder saw
        for (var index = 0; index < _served.Count; index += 1)
        {
            var one = _served[index];

            if (_served.Take(index).FirstOrDefault((other) =>
            {
                return string.Equals(other.Rule.Method, one.Rule.Method, StringComparison.Ordinal) && other.Template.Ties(one.Template);
            }) is { } tied)
            {
                throw new ArgumentException($"{one.Route.Procedure.ProcedureName}'s route {one.Rule.Method} {one.Rule.Template} ties {tied.Route.Procedure.ProcedureName}'s route {tied.Rule.Method} {tied.Rule.Template}", nameof(options));
            }
        }

        _form = new JsonForm(options.Routes.SelectMany((route) =>
        {
            return new[] { route.Request, route.Result, route.Notification }.Select((payload) =>
            {
                return payload?.Descriptor;
            }).OfType<MessageDescriptor>();
        }));
        _binding = new HttpBinding(_form);

        if (options.Document is { } document)
        {
            var bytes = document.ToArray();

            _document = new Written(bytes, $"\"{Convert.ToHexStringLower(SHA256.HashData(bytes))}\"");
        }
    }

    /// <summary>
    /// What went wrong that no caller can mend, reported, its words never in a problem (spec 9.0): a
    /// result Bead's proto JSON form holds none of, a scheme its server takes none of (transcoding
    /// 7.6), an answer its stock library refuses, a connection it could not draw, what no gate foresaw.
    /// What a listener throws goes no further, and the exchange answers on.
    /// </summary>
    public event Action<Exception>? Error;

    /// <summary>Each application a start builds, as it is built: the tests' way to read what it set on its host.</summary>
    internal event Action<WebApplication>? Built;

    // how long a call waits for its answer, as its options' duration is held (spec 1.4), which the
    // durations' harness reads back
    internal TimeSpan Timeout { get; }

    // the exchanges under way, which the tests wait on: one its answer ended has left
    internal int UnderWayCount
    {
        get
        {
            lock (_gate)
            {
                return _live.Count;
            }
        }
    }

    // what a start awaits before it binds: the tests' way to hold a start as it binds
    internal Func<Task>? Binding { get; set; }

    // what a start awaits once it bound, before it settles: the tests' way to hold it as it listens
    internal Func<Task>? Bound { get; set; }

    /// <summary>
    /// Starts its own listener, as an HTTP transport builds its own, and gives where it listens: an IP
    /// literal, or <c>localhost</c>, both loopbacks. Judged in this order: once disposed, an
    /// <see cref="ObjectDisposedException"/>; an address off those, an <see cref="ArgumentException"/>;
    /// while it listens, starts or stops, an <see cref="InvalidOperationException"/>, as a gateway
    /// listens once. A stop or a dispose that comes as it starts ends it: it fails with an
    /// <see cref="IOException"/>, "the gateway stopped as it started", and listens on none.
    /// </summary>
    public Task<TransportServerAddress> Start(HttpGatewayStartOptions? options = null)
    {
        var start = options ?? new HttpGatewayStartOptions();

        // once disposed, its life refuses it, whatever its address
        if (!_life.IsDisposed)
        {
            try
            {
                HostsAndOrigins.AssertAddress(start.Address, nameof(HttpGatewayStartOptions.Address));
            }
            catch (ArgumentException reason)
            {
                return Task.FromException<TransportServerAddress>(reason);
            }
        }

        return _life.Start((ending) =>
        {
            return Listening((start, ending));
        }, start.CancellationToken);
    }

    // binds its listener, its life's start under way
    private async Task<TransportServerAddress> Listening((HttpGatewayStartOptions Options, CancellationToken Ending) start)
    {
        var (options, ending) = start;

        if (Binding is { } binding)
        {
            await binding();
        }

        var ((application, port), address) = options.Address == Loopbacks.Localhost
            ? await Loopbacks.Bind(
                (listening) =>
                {
                    return Serving(listening, ending);
                },
                new LoopbackBinding { Port = options.Port, FindOpenPort = options.FindOpenPort })
            : (await Serving(([IPAddress.Parse(options.Address)], options.FindOpenPort ? 0 : options.Port), ending), options.Address);

        // * from here it is its stop's to let go of, whatever comes of this start
        _application = application;

        if (Bound is { } held)
        {
            await held();
        }

        return new TransportServerAddress(address, port);
    }

    /// <summary>
    /// Ends every exchange under way, those its application routes to it among them, each call
    /// cancelled and its client's connection cut, or its stream reset over HTTP/2; then stops its own
    /// listener, which takes nothing once the stop began. What the application's own server routes to
    /// the gateway once the stop settled is answered. It settles at once when it listens on none and
    /// none starts; a start it meets fails. Its own listener takes about a second at most, for a
    /// connection that still sends its request's head.
    /// </summary>
    public Task Stop()
    {
        EndLive();

        return _life.Stop(Stopping);
    }

    /// <summary>
    /// Stops it, as <see cref="Stop"/>, and ends it for good: a start after it is an
    /// <see cref="ObjectDisposedException"/>, and a second dispose settles with the first. What the
    /// application's own server routes to the gateway once that settled is answered.
    /// </summary>
    public async ValueTask DisposeAsync()
    {
        EndLive();
        await _life.Dispose(Stopping);
    }

    // its stop's body, once the start it met, if any, ended
    private async Task Stopping()
    {
        // * what that start's listener took meanwhile
        EndLive();

        if (Interlocked.Exchange(ref _application, null) is { } application)
        {
            await application.StopAsync();
            await application.DisposeAsync();
        }
    }

    /// <summary>
    /// Answers one exchange, as its listener or the endpoint an application maps hands it on: each
    /// gate of transcoding 10.1 in its order, then its binding, its reading, and its call.
    /// </summary>
    public Task Answer(HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);

        return Held((context, false));
    }

    // an exchange of its own listener's, which takes nothing once its stop began
    private Task AnswerOwn(HttpContext context)
    {
        return Held((context, true));
    }

    // holds an exchange from its first moment to its last, whichever listener brought it
    private async Task Held((HttpContext Context, bool IsOwn) taken)
    {
        var (context, isOwn) = taken;
        var exchange = new UnderWay(context);

        lock (_gate)
        {
            _live.Add(exchange);
        }

        try
        {
            // ! read once it is among those a stop ends: a stop that missed it there is seen here
            if (isOwn && _life.ReadyState is ReadyState.Closing or ReadyState.Closed)
            {
                context.Abort();

                return;
            }

            await Answering(context);
        }
        finally
        {
            // ! before its host has its context back, which Kestrel uses again: a stop that came late
            // would abort another request
            exchange.End();

            lock (_gate)
            {
                _live.Remove(exchange);
            }
        }
    }

    // ends every exchange under way. ! Each outside the gate: HTTP.sys and TestServer run the
    // application's callbacks within the abort, and one that waits on a thread that hands this gateway
    // a request would wait for good
    private void EndLive()
    {
        List<UnderWay> live;

        lock (_gate)
        {
            live = [.. _live];
        }

        foreach (var exchange in live)
        {
            exchange.Abort();
        }
    }

    // an exchange's answer, its linger behind it included
    private async Task Answering(HttpContext context)
    {
        // a host may recycle its HttpContext; each exchange owns its drop guard
        _drops.Remove(context);
        _drops.Add(context, new DropState());

        try
        {
            await Exchange(context);
        }
        catch (Exception reason) when (reason is IOException or OperationCanceledException)
        {
            // its client went: nothing to write it to
        }
        catch (Exception reason) when (reason is not OutOfMemoryException)
        {
            // ! what no gate foresaw: its exchange ends, never the gateway, and its words are reported
            Report(reason);
            await AnswerUnforeseen(context);
        }

        await Linger(context);
    }

    // what no gate foresaw, answered 500 while its head is unsent, with none of the fields set before
    // it; a head already sent, or a 500 that fails too, aborts its exchange, so no partial response
    // reads as whole
    private async Task AnswerUnforeseen(HttpContext context)
    {
        if (context.Response.HasStarted)
        {
            context.Abort();

            return;
        }

        try
        {
            context.Response.Headers.Clear();
            await Answer(context, HttpProblems.Own(OwnFailure.Failed, ""));
        }
        catch (Exception failed) when (failed is not OutOfMemoryException)
        {
            // its host's failure told once already
            context.Abort();
        }
    }

    // ── The gates, transcoding 10.1 ─────────────────────────────────────────────────────────────

    private async Task Exchange(HttpContext context)
    {
        var request = context.Request;

        // 1. what HTTP refuses of its own, unmarked (spec 15.12): a field Bead does not take or a
        // target past visible ASCII, which Kestrel takes, a Content-Length beside a
        // Transfer-Encoding, or a Transfer-Encoding that lists a coding before its chunked or anything
        // after its first, or that an HTTP/1.0 request carries, its connection closed behind it over
        // HTTP/1.x, and a connection-specific field over HTTP/2, which Kestrel hands on, and an HTTP/2
        // request that names no host, with neither :authority nor host or an empty one, and a Host
        // that is no authority, brackets that hold no IPv6 address among them, which Kestrel hands on
        // too, whatever its hosts, * among them; over HTTP/2 its stream reset
        if (!HasTakenFields(request)
            || !IsVisibleTarget(context)
            || !IsTakenTarget(context)
            || IsLengthBesideTransferEncoding(request)
            || !RequestFields.IsTransferEncodingFramed(request.Protocol, request.Headers.TransferEncoding)
            || HasConnectionSpecificFields(request)
            || RequestFields.NamesNoHostOverHttp2(request.Protocol, request.Headers.Host)
            || !HostsAndOrigins.IsWellFormedHost(request.Headers.Host, (HttpProtocol.IsHttp11(request.Protocol), TargetAuthorityOf(context))))
        {
            if (!ResetMalformed(context))
            {
                await RefuseAsHttp(context, StatusCodes.Status400BadRequest);
            }

            return;
        }

        // * last of them, an Expect other than 100-continue alone (spec 15.12): 417, unmarked, before
        // any 100, on its own server as mounted; over HTTP/2 its stream ended and reset NO_ERROR by
        // Kestrel, its session kept (RFC 9113 §8.1), never reset PROTOCOL_ERROR
        if (RequestFields.IsExpectationFailed(request.Protocol, request.Headers.Expect))
        {
            await RefuseAsHttp(context, StatusCodes.Status417ExpectationFailed);

            return;
        }

        var authority = HostsAndOrigins.AuthorityOf(request.Headers.Host, TargetAuthorityOf(context));

        // 2. a host it does not take
        if (!HostsAndOrigins.IsTakenHost(authority, _options.Hosts))
        {
            await Refuse(context, (StatusCodes.Status403Forbidden, "host-refused", "a host it does not take"));

            return;
        }

        var target = RawTargetOf(context);
        var question = target.IndexOf('?', StringComparison.Ordinal);
        var path = question < 0 ? target : target[..question];
        var document = path == DocumentPath ? _document : null;
        var matched = document is null ? Matched(path) : [];

        // 3. a path no route matches
        if (document is null && matched.Count == 0)
        {
            await Refuse(context, (StatusCodes.Status404NotFound, "path-unknown", "a path no route matches"));

            return;
        }

        var origin = HeaderOf(request, HeaderNames.Origin);
        var own = HostsAndOrigins.OwnAuthorityOf(authority, _options.Hosts);

        // 4. an origin neither its own nor listed
        if (!HostsAndOrigins.IsTakenOrigin(origin, (own, _options.Origins)))
        {
            await Refuse(context, (StatusCodes.Status403Forbidden, "origin-refused", "an origin neither its own nor listed"));

            return;
        }

        // * every answer a page of an origin it lists can read carries it, a refusal's too
        if (HostsAndOrigins.IsListedOrigin(origin, _options.Origins))
        {
            context.Response.Headers.AccessControlAllowOrigin = origin;
            context.Response.Headers.AccessControlExposeHeaders = "*";

            // 6. a preflight from an origin it lists: the methods its path's routes take
            if (IsMethod(request, "OPTIONS") && request.Headers.ContainsKey(HeaderNames.AccessControlRequestMethod))
            {
                await Preflight(context, document is null ? MethodsOf(matched) : ["GET", "HEAD"]);

                return;
            }
        }

        // 5. a request with no Origin from a page of another site, but a navigation to what reads
        var site = HeaderOf(request, "sec-fetch-site");

        if (origin is null && site is "same-site" or "cross-site" && !IsNavigationTaken(context, (document is not null, matched)))
        {
            await Refuse(context, (StatusCodes.Status403Forbidden, "origin-refused", "a request from a page of another site that shows no origin"));

            return;
        }

        var method = IsMethod(request, "HEAD") ? "GET" : request.Method;

        if (document is not null)
        {
            if (method != "GET")
            {
                await Refuse(context, (StatusCodes.Status405MethodNotAllowed, "method-refused", "a method the document takes none of"), new Dictionary<string, string> { ["allow"] = "GET, HEAD" });
            }
            else if (HasBody(request))
            {
                await Refuse(context, (StatusCodes.Status400BadRequest, "malformed", "content to the document"));
            }
            else
            {
                await ServeDocument(context, document);
            }

            return;
        }

        // 7. a method no route of its path takes
        if (!matched.TryGetValue(method, out var served))
        {
            await Refuse(context, (StatusCodes.Status405MethodNotAllowed, "method-refused", "a method no route of its path takes"), new Dictionary<string, string> { ["allow"] = string.Join(", ", MethodsOf(matched)) });

            return;
        }

        await Exchange(context, (served, target));
    }

    private async Task Exchange(HttpContext context, (Served Served, string Target) call)
    {
        var (served, target) = call;
        var request = context.Request;

        // 8. a body of a type that is not its route's, or to a route that takes none
        if (served.Rule.Body is null)
        {
            if (HasBody(request))
            {
                await Refuse(context, (StatusCodes.Status400BadRequest, "malformed", "content to a route that takes none"));

                return;
            }
        }
        else if (!IsTypeTaken(request, served.Route.Request.Encoding))
        {
            // * of no type, or of another, whether a body comes or none, as spec 15.6 refuses a POST of no type
            await Refuse(context, (StatusCodes.Status415UnsupportedMediaType, "type-refused", $"this route's body is {MediaTypeOf(served.Route.Request.Encoding)}, unencoded"));

            return;
        }

        // 9. two authorization fields, a Bearer followed by neither a space nor its end, a length past
        // its bound, its bounds, a stream's reconnection
        var isBearerJwt = _options.Authorization == GatewayAuthorization.BearerJwt;

        // under bearer-jwt, each 400 of its authorization field carries its challenge with
        // error="invalid_request" after it (RFC 6750 §3.1)
        var challenged = isBearerJwt
            ? new Dictionary<string, string> { ["www-authenticate"] = HttpProblems.ChallengeOf(_options.Challenge, "invalid_request") }
            : null;

        if (request.Headers.Authorization.Count > 1)
        {
            await Refuse(context, (StatusCodes.Status400BadRequest, "malformed", "two authorization fields"), challenged);

            return;
        }

        if (isBearerJwt && BearerOf(HostsAndOrigins.CredentialOf(request.Headers.Authorization)).IsMalformed)
        {
            await Refuse(context, (StatusCodes.Status400BadRequest, "malformed", "Bearer followed by neither a space nor the field's end"), challenged);

            return;
        }

        if (request.ContentLength > _options.MaximumBodyBytes)
        {
            await Refuse(context, (StatusCodes.Status413PayloadTooLarge, "too-large", string.Create(CultureInfo.InvariantCulture, $"a body declared past maximumBodyBytes {_options.MaximumBodyBytes}")));

            return;
        }

        // what its stream notifies, where it is one
        var notified = served.Route.Notification is { } payload && AcceptsStream(request) ? payload : null;
        var isStream = notified is not null;
        var address = AddressOf(context) ?? "local";

        if (Hold((address, isStream)) is { } bound)
        {
            await Refuse(context, (StatusCodes.Status503ServiceUnavailable, "busy", bound), new Dictionary<string, string> { ["retry-after"] = "1" });

            return;
        }

        try
        {
            if (isStream && request.Headers.ContainsKey("last-event-id"))
            {
                await Nothing(context);

                return;
            }

            // 10. its body as it comes, none of it read before by the server it is mounted on,
            // judged before its first byte is awaited
            if (IsBodyTaken(context))
            {
                // ! a failure of its own: its words reported, never in the problem; over HTTP/1, its
                // connection closed, since what is left of the body is never read (RFC 9112 §9.3)
                Report(new InvalidOperationException("a body read before the gateway took its request"));
                CloseBehind(context);
                await Answer(context, HttpProblems.Own(OwnFailure.Failed, ""));

                return;
            }

            byte[] body;
            Refused? refused;

            // ! the buffer it is read into, up to twice its size, is let go of here: a call may wait and a
            // stream may last, and the budget of the bodies being read no longer counts it
            using (var read = new MemoryStream())
            {
                refused = await BodyOf(context, read);
                body = refused is null ? read.ToArray() : [];
            }

            if (refused is null)
            {
                context.Items[BodyRead] = BodyRead;
            }

            if (refused is { IsHttp: true } framing)
            {
                // * a body HTTP cannot frame is refused as HTTP refuses it, unmarked (10.1, step 1)
                await RefuseAsHttp(context, framing.Status);

                return;
            }

            if (refused is { } end)
            {
                await Refuse(context, end, end.Status == StatusCodes.Status503ServiceUnavailable ? new Dictionary<string, string> { ["retry-after"] = "1" } : null);

                return;
            }

            // 11. its binding, its reading, then its call
            await Call(context, (served, target, body, notified, address));
        }
        finally
        {
            Release((address, isStream));
        }
    }

    // whether a navigation from another site with no origin is taken (10.1, step 5): a GET that no
    // object or embed makes, as web.dev's resource isolation policy takes one, to the document, to a
    // default route's GET, or to a get rule of a method marked NO_SIDE_EFFECTS
    private static bool IsNavigationTaken(HttpContext context, (bool IsDocument, Dictionary<string, Served> Matched) asked)
    {
        var request = context.Request;

        if (HeaderOf(request, "sec-fetch-mode") != "navigate" || !IsMethod(request, "GET") || HeaderOf(request, "sec-fetch-dest") is "object" or "embed")
        {
            return false;
        }

        if (asked.IsDocument)
        {
            return true;
        }

        return asked.Matched.TryGetValue("GET", out var served) && served.Route.NoSideEffects;
    }

    // whether a request's method is the one named: a method is case-sensitive (RFC 9110 §9.1)
    private static bool IsMethod(HttpRequest request, string method)
    {
        return string.Equals(request.Method, method, StringComparison.Ordinal);
    }

    // each method's route that answers a raw path, by 3.5's precedence among that method's; HEAD as GET
    private Dictionary<string, Served> Matched(string path)
    {
        var matched = new Dictionary<string, Served>(StringComparer.Ordinal);

        if (HttpPath.Of(path) is not { } split)
        {
            return matched;
        }

        foreach (var group in _served.GroupBy((served) =>
        {
            return served.Rule.Method;
        }, StringComparer.Ordinal))
        {
            var candidates = group.Where((served) =>
            {
                return served.Template.Matches(split);
            }).ToList();

            if (HttpTemplate.Answering([.. candidates.Select((served) =>
            {
                return served.Template;
            })], split) is { } index)
            {
                matched[group.Key] = candidates[index];
            }
        }

        return matched;
    }

    private static List<string> MethodsOf(Dictionary<string, Served> matched)
    {
        return [.. MethodOrder.Where((method) =>
        {
            return matched.ContainsKey(method == "HEAD" ? "GET" : method);
        })];
    }

    // whether a request's accept names text/event-stream itself, of a weight above 0 and at least
    // the weight it gives application/json, by its most specific range (8.1, RFC 9110 §12.5.1)
    private static bool AcceptsStream(HttpRequest request)
    {
        double? stream = null;
        (int Specificity, double Weight) json = (-1, 0);

        foreach (var line in request.Headers.Accept)
        {
            foreach (var range in (line ?? "").Split(','))
            {
                var parts = range.Split(';');
                var type = parts[0].Trim().ToLowerInvariant();
                var weight = 1.0;

                foreach (var parameter in parts.Skip(1))
                {
                    var pair = parameter.Split('=', 2);

                    // * a weight off the qvalue grammar is as none given, 1; of two it reads, the last stands
                    if (pair.Length == 2 && pair[0].Trim().Equals("q", StringComparison.OrdinalIgnoreCase) && IsQValue(pair[1].Trim()))
                    {
                        weight = double.Parse(pair[1].Trim(), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture);
                    }
                }

                // the first range of the type itself stands, as the first of a specificity does
                if (type == EventStreamType)
                {
                    stream ??= weight;
                }

                var specificity = type switch
                {
                    "application/json" => 2,
                    "application/*" => 1,
                    "*/*" => 0,
                    _ => -1,
                };

                if (specificity > json.Specificity)
                {
                    json = (specificity, weight);
                }
            }
        }

        return stream is > 0 and var weighed && weighed >= json.Weight;
    }

    // whether a weight is as RFC 9110 §12.4.2's qvalue writes it: 0 or 1, then up to three decimals,
    // only zeros after a 1
    private static bool IsQValue(string text)
    {
        if (text.Length is 0 or > 5 || (text[0] != '0' && text[0] != '1'))
        {
            return false;
        }

        if (text.Length == 1)
        {
            return true;
        }

        if (text[1] != '.')
        {
            return false;
        }

        for (var index = 2; index < text.Length; index += 1)
        {
            if (text[0] == '0' ? !char.IsAsciiDigit(text[index]) : text[index] != '0')
            {
                return false;
            }
        }

        return true;
    }

    // whether a body's type is its route's, its type compared case-insensitively, no parameter but a
    // charset of utf-8, and its body sent as it is, as spec 15.12 reads its content-encoding (5.1)
    private static bool IsTypeTaken(HttpRequest request, HttpEncoding encoding)
    {
        if (!FieldLines.IsUnencoded(request.Headers.ContentEncoding))
        {
            return false;
        }

        if (request.Headers.ContentType.Count != 1)
        {
            return false;
        }

        var parts = request.Headers.ContentType.ToString().Split(';');

        if (!parts[0].Trim().Equals(MediaTypeOf(encoding), StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        return parts.Skip(1).All((parameter) =>
        {
            var pair = parameter.Split('=', 2);

            // a value as a token or a quoted string (RFC 9110 §5.6.6)
            return pair.Length == 2
                && pair[0].Trim().Equals("charset", StringComparison.OrdinalIgnoreCase)
                && (pair[1].Trim().Equals("utf-8", StringComparison.OrdinalIgnoreCase) || pair[1].Trim().Equals("\"utf-8\"", StringComparison.OrdinalIgnoreCase));
        });
    }

    private static string MediaTypeOf(HttpEncoding encoding)
    {
        return encoding switch
        {
            HttpEncoding.Text => "text/plain",
            HttpEncoding.Raw => "application/octet-stream",
            _ => "application/json",
        };
    }

    // a call or a stream held against its bounds, in all and by its caller's address (10.3): none,
    // or the words of the bound it is past, every caller's before its address's
    private string? Hold((string Address, bool IsStream) held)
    {
        lock (_gate)
        {
            var (byAddress, all, maximum, perAddress) = held.IsStream
                ? (_streamsByAddress, _streams, _options.MaximumConnections, _options.MaximumConnectionsPerAddress)
                : (_callsByAddress, _calls, _options.MaximumExchanges, _options.MaximumExchangesPerAddress);
            var ofAddress = byAddress.GetValueOrDefault(held.Address);

            if (all >= maximum)
            {
                return held.IsStream ? "the streams under way hold maximumConnections" : "the calls under way hold maximumExchanges";
            }

            if (ofAddress >= perAddress)
            {
                return held.IsStream ? "the streams of its address hold maximumConnectionsPerAddress" : "the calls of its address hold maximumExchangesPerAddress";
            }

            byAddress[held.Address] = ofAddress + 1;

            if (held.IsStream)
            {
                _streams += 1;
            }
            else
            {
                _calls += 1;
            }

            return null;
        }
    }

    private void Release((string Address, bool IsStream) held)
    {
        lock (_gate)
        {
            var byAddress = held.IsStream ? _streamsByAddress : _callsByAddress;
            var left = byAddress.GetValueOrDefault(held.Address) - 1;

            if (left > 0)
            {
                byAddress[held.Address] = left;
            }
            else
            {
                byAddress.Remove(held.Address);
            }

            if (held.IsStream)
            {
                _streams -= 1;
            }
            else
            {
                _calls -= 1;
            }
        }
    }

    // ── Its body, as it comes ───────────────────────────────────────────────────────────────────

    // the body read whole, counted against the limit and the budget as it comes, and held to its
    // rate once its grace passed, on the gateway's clock (spec 15.12); how it is refused, or null
    private async Task<Refused?> BodyOf(HttpContext context, MemoryStream body)
    {
        // * a body its server buffered, read from its start
        if (context.Request.Body.CanSeek)
        {
            context.Request.Body.Position = 0;
        }

        var headAt = _clock.GetTimestamp();
        if (context.Request.ContentLength == 0)
        {
            // ! a request that declares no body is sent no 100 (spec 15.12). Kestrel sends
            // one as an HTTP/2 read waits on an open stream while its fields hold Expect
            context.Request.Headers.Remove("Expect");
        }

        var reader = context.Request.BodyReader;
        long charged = 0;
        var isTooSlow = false;
        ITimer? rate = null;

        try
        {
            while (true)
            {
                var coming = reader.ReadAsync(context.RequestAborted);

                if (!coming.IsCompleted && rate is null)
                {
                    rate = _clock.CreateTimer(
                        (_) =>
                        {
                            Volatile.Write(ref isTooSlow, true);
                            reader.CancelPendingRead();
                        },
                        null,
                        DueOf((charged, headAt)),
                        System.Threading.Timeout.InfiniteTimeSpan);
                }

                ReadResult result;

                try
                {
                    result = await coming;
                }
                catch (InvalidOperationException) when (IsTrailerKestrels(context.Request, reader))
                {
                    // ! an application's own Kestrel, which decodes a trailer as its options say, throws
                    // here on one it cannot, by default an octet that is no UTF-8: the request's fault
                    return new Refused(StatusCodes.Status400BadRequest, "", "") { IsHttp = true };
                }

                var pieces = result.Buffer;

                if (result.IsCanceled)
                {
                    reader.AdvanceTo(pieces.Start);

                    if (Volatile.Read(ref isTooSlow))
                    {
                        return new Refused(StatusCodes.Status408RequestTimeout, "too-slow", "a body slower than minimumBodyBytesPerSecond");
                    }

                    // cancelled by what the gateway is mounted in: a body of nothing
                    body.SetLength(0);

                    return null;
                }

                var count = pieces.Length;

                charged += count;

                bool isOverBudget;

                lock (_gate)
                {
                    _bodyBytes += count;
                    isOverBudget = _bodyBytes > _options.BodyBytesBudget;
                }

                if (charged > _options.MaximumBodyBytes)
                {
                    reader.AdvanceTo(pieces.End);

                    return new Refused(StatusCodes.Status413PayloadTooLarge, "too-large", string.Create(CultureInfo.InvariantCulture, $"a body past maximumBodyBytes {_options.MaximumBodyBytes}"));
                }

                if (isOverBudget)
                {
                    reader.AdvanceTo(pieces.End);

                    return new Refused(StatusCodes.Status503ServiceUnavailable, "busy", "the bodies under way hold bodyBytesBudget");
                }

                rate?.Change(DueOf((charged, headAt)), System.Threading.Timeout.InfiniteTimeSpan);

                foreach (var piece in pieces)
                {
                    body.Write(piece.Span);
                }

                reader.AdvanceTo(pieces.End);

                if (result.IsCompleted)
                {
                    break;
                }
            }
        }
        catch (Microsoft.AspNetCore.Http.BadHttpRequestException reason)
        {
            return new Refused(reason.StatusCode, "", "") { IsHttp = true };
        }
        catch (IOException) when (!context.RequestAborted.IsCancellationRequested)
        {
            // ! a framing Kestrel fails as an I/O fault with its client still there, a chunk size past
            // what it holds, an int's: refused 400 as HTTP refuses it (RFC 9112 §7.1), never the 200
            // Kestrel writes of a request left unanswered (spec 15.12)
            return new Refused(StatusCodes.Status400BadRequest, "", "") { IsHttp = true };
        }
        finally
        {
            rate?.Dispose();

            lock (_gate)
            {
                _bodyBytes -= charged;
            }
        }

        return null;
    }

    // when a body that brought `charged` since its head is due: the longer of its grace and its
    // bytes at the rate, from its head's reading
    private TimeSpan DueOf((long Charged, long HeadAt) brought)
    {
        var allowed = TimeSpan.FromSeconds((double)brought.Charged / _options.MinimumBodyBytesPerSecond);
        var due = (allowed > _options.BodyGracePeriod ? allowed : _options.BodyGracePeriod) - _clock.GetElapsedTime(brought.HeadAt);

        return due > TimeSpan.Zero ? due : TimeSpan.Zero;
    }

    // ── The call, transcoding 2 and 9 ───────────────────────────────────────────────────────────

    private async Task Call(HttpContext context, (Served Served, string Target, byte[] Body, HttpPayload? Notified, string Address) call)
    {
        var (served, target, body, notified, address) = call;
        var route = served.Route;
        var problems = new ProblemContext
        {
            Arose = FailureArising.Gateway,
            Encoding = route.Request.Encoding,
            Challenge = _options.Challenge,
            ProblemTypes = _options.ProblemTypes,
            Failures = route.Failures,
            FailureStatuses = route.FailureStatuses,
            Request = route.Request.Descriptor,
            Rule = served.Rule,
        };

        // its credential, as its option says it presents one (2.4)
        var given = HostsAndOrigins.CredentialOf(context.Request.Headers.Authorization);
        Credential? credential = null;

        if (given is not null)
        {
            if (_options.Authorization == GatewayAuthorization.Elsewhere)
            {
                credential = Credential.Elsewhere(given);
            }
            else if (BearerOf(given).Token is { } token)
            {
                if (Encoding.ASCII.GetByteCount(token) > JwtBytes)
                {
                    await Answer(context, HttpProblems.Own(OwnFailure.Jwt, string.Create(CultureInfo.InvariantCulture, $"a token past {JwtBytes} bytes")));

                    return;
                }

                credential = Credential.Jwt(token);
            }
        }

        // * invalid_token only to a credential of the auth-scheme its challenge names (7.6.8)
        var scheme = credential is null || given is null ? "" : HttpProblems.AuthSchemeOf(given);

        problems = problems with
        {
            Credential = scheme.Length > 0 && scheme.Equals(HttpProblems.AuthSchemeOf(_options.Challenge), StringComparison.OrdinalIgnoreCase),
        };

        // its request's payload: a proto request bound and read by Bead's mapping, any other as it came
        ReadOnlyMemory<byte> payload;

        try
        {
            payload = PayloadOf((served, target, body));
        }
        catch (JsonFormException refused)
        {
            // * the mapping's own words of the client's own request, fixed in transcoding.json, and
            // where the request carried what it refuses, cut, never in its words (7.4)
            // ! a detail of the side's own words: the mapping's own, fixed in transcoding.json
            await Answer(context, HttpProblems.Of(Failure.OfProtocol(ProtocolCode.PayloadUndecodable, refused.Message), problems with { Place = refused.Place }));

            return;
        }

        // * one Bead connection for this exchange, closed as its response ends, or as its client goes
        await using var transport = new MemoryTransportClient(new MemoryTransportClientOptions { Clock = _clock });

        try
        {
            await transport.Connect(
                new MemoryTransportClientConnectOptions { Server = _options.Transport, Address = address, Port = context.Connection.RemotePort, CancellationToken = context.RequestAborted });
        }
        catch (Exception reason) when (reason is ConnectException or TimeoutException)
        {
            // ! a connection its server would not draw, in time or at all, its code alone; any other
            // failure is what no gate foresaw. The in-memory transport's words tell of the gateway's
            // inside, never its client's request
            Report(reason);
            await Answer(context, HttpProblems.Of(Failure.OfProtocol(ProtocolCode.DestinationUnreachable), problems with { Arose = FailureArising.Client }));

            return;
        }

        // its client declares no resolver: a command its server sends is answered SERVICE_UNKNOWN
        // (transcoding 2.6), and holds by the router limits the gateway is given. Its notifications'
        // callbacks run on a scheduler of the exchange's own, which a stream's end follows
        var callbacks = new SerialScheduler();
        using var router = new RouterClient(transport, new RouterClientOptions { Clock = _clock, Limits = _limits, ResolverScheduler = callbacks });

        using var aborted = context.RequestAborted.Register(() =>
        {
            _ = transport.CloseConnection();
        });
        var options = new ResolvedRequestOptions { Timeout = Timeout, Credential = credential };

        if (notified is not null)
        {
            await Stream(context, (route, notified, router, payload, options, problems, callbacks));

            return;
        }

        RouterResult result;

        try
        {
            result = await router.Request(payload, new RouterRequest(route.Procedure, options));
        }
        catch (Exception reason) when (FailureOf(reason, problems) is { } problem)
        {
            if (!context.RequestAborted.IsCancellationRequested)
            {
                await Answer(context, problem);
            }

            return;
        }

        await AnswerResult(context, (served, result.Payload, problems));
    }

    // a proto request bound by its route and read by Bead's mapping; a json, text or raw one as it
    // came, which no query binds
    private ReadOnlyMemory<byte> PayloadOf((Served Served, string Target, byte[] Body) request)
    {
        var (served, target, body) = request;
        var question = target.IndexOf('?', StringComparison.Ordinal);
        var query = question < 0 ? null : target[(question + 1)..];

        if (served.Route.Request.Descriptor is not { } descriptor)
        {
            if (query is not null && query.Split('&').Any((sequence) =>
            {
                return sequence.Length > 0;
            }))
            {
                throw new JsonFormException("a query beside a body of the whole request");
            }

            return body;
        }

        // the path matched already: its variables decoded, a value that does not decode refused at its own
        var message = _binding.Bind(descriptor, new BindingOptions
        {
            Variables = served.Template.ValuesOf(HttpPath.Of(question < 0 ? target : target[..question]) ?? throw new UnreachableException()),
            Query = query,
            Body = served.Rule.Body is null ? null : new ReadOnlyMemory<byte>(body),
            RouteBody = served.Rule.Body,
            IsPatch = string.Equals(served.Rule.Method, "PATCH", StringComparison.Ordinal),
        });

        return message.ToByteArray();
    }

    // a call's failure as its problem, by where it arose (7.5): none for what no answer is owed
    private HttpProblem? FailureOf(Exception reason, ProblemContext problems)
    {
        switch (reason)
        {
            case TimeoutException:
                Report(reason);

                return HttpProblems.Own(OwnFailure.Timeout, string.Create(CultureInfo.InvariantCulture, $"no answer within {(long)Timeout.TotalMilliseconds} ms"));
            case FailureException failure:
                var arose = failure.Origin != FailureOrigin.Local
                    ? FailureArising.Server
                    : failure.Header is ResultHeader or NotificationHeader ? FailureArising.Answer : FailureArising.Client;
                var isScheme = failure.Code == (ushort)ProtocolCode.CredentialUnsupported && failure.Scope == FailureScope.Protocol;

                if (isScheme)
                {
                    Report(new InvalidOperationException($"the server takes none of the scheme this gateway presents: {failure.Detail}", failure));
                }

                var problem = HttpProblems.Of(failure.Failure, problems with { Arose = arose });

                // * every failure it answers 500 or above is reported but its application's:
                // PROCEDURE_FAILED, its server's report of it, and one of its catalogue, whose
                // definitions chose the status (7.6)
                if (problem.Status >= 500 && !isScheme && failure.Scope == FailureScope.Protocol && failure.Code != (ushort)ProtocolCode.ProcedureFailed)
                {
                    Report(failure);
                }

                return problem;
            case DisconnectException:
            case ConnectException:
                Report(reason);

                return HttpProblems.Own(OwnFailure.Closed, "the connection closed");
            default:
                return null;
        }
    }

    // a result in its route's form (6.1): a proto result in Bead's proto JSON form, its response
    // body's field where its route names one; any other as it came
    private async Task AnswerResult(HttpContext context, (Served Served, ReadOnlyMemory<byte> Payload, ProblemContext Problems) answered)
    {
        var (served, payload, problems) = answered;
        var result = served.Route.Result;

        if (result.Descriptor is not { } descriptor)
        {
            var type = result.Encoding == HttpEncoding.Text ? "text/plain;charset=utf-8" : MediaTypeOf(result.Encoding);

            // * a text one read as spec 17.4 reads it, on a call as on a stream: what refuses it is the answer's
            if (result.Encoding == HttpEncoding.Text)
            {
                try
                {
                    Payloads.ReadText(payload);
                }
                catch (FormatException reason)
                {
                    await Answer(context, AnswerRefused(new UndecodedAnswerException(reason), problems));

                    return;
                }
            }

            await WriteWhole(context, (StatusCodes.Status200OK, type, payload));

            return;
        }

        byte[] written;

        try
        {
            var message = Decoded(descriptor, payload);

            written = served.Rule.ResponseBody is { } field ? _form.WriteField(message, field) : _form.Write(message);
        }
        catch (Exception reason) when (reason is JsonFormException or UndecodedAnswerException)
        {
            await Answer(context, AnswerRefused(reason, problems));

            return;
        }

        await WriteWhole(context, (StatusCodes.Status200OK, "application/json", written));
    }

    // ! the server's answer read: a proto result or notification through the runtime reader, as
    // spec 17.9 reads a payload and its client's codec reads one, a required field unset among what
    // it refuses (17.9.7); what refuses it is the answer's, never the gateway's (7.5, item 2), and
    // EventDataOf reads a text one so too
    private static IMessage Decoded(MessageDescriptor descriptor, ReadOnlyMemory<byte> bytes)
    {
        try
        {
            return ProtoCodecs.Read(descriptor, bytes);
        }
        catch (FormatException reason)
        {
            throw new UndecodedAnswerException(reason);
        }
    }

    // a result or a notification as an event's data (8.4): a proto one read, then written in Bead's
    // proto JSON form; a text one read as UTF-8 (spec 17.4); a json or a raw one as it came
    private ReadOnlyMemory<byte> EventDataOf(HttpPayload payload, ReadOnlyMemory<byte> bytes)
    {
        if (payload.Descriptor is { } descriptor)
        {
            return _form.Write(Decoded(descriptor, bytes));
        }

        if (payload.Encoding == HttpEncoding.Text)
        {
            try
            {
                return Payloads.WriteJsonString(Payloads.ReadText(bytes));
            }
            catch (FormatException reason)
            {
                throw new UndecodedAnswerException(reason);
            }
        }

        return _form.EventDataOf(payload, bytes);
    }

    // what refused the server's answer, reported: Bead's mapping, of a result it holds no form of,
    // 500 in its own words, fixed in transcoding.json (5.7); or its stock library, 502, its code
    // alone, none of the library's words (spec 9.0)
    private HttpProblem AnswerRefused(Exception reason, ProblemContext problems)
    {
        if (reason is JsonFormException unwritable)
        {
            Report(unwritable);

            // ! a detail of the side's own words: the mapping's own, fixed in transcoding.json
            return HttpProblems.Own(OwnFailure.Unwritable, unwritable.Message);
        }

        Report(reason.InnerException ?? reason);

        return HttpProblems.Of(Failure.OfProtocol(ProtocolCode.PayloadUndecodable), problems with { Arose = FailureArising.Answer });
    }

    // ── A stream, transcoding 8 ─────────────────────────────────────────────────────────────────

    private async Task Stream(HttpContext context, (HttpRoute Route, HttpPayload Notified, RouterClient Router, ReadOnlyMemory<byte> Payload, ResolvedRequestOptions Options, ProblemContext Problems, SerialScheduler Callbacks) call)
    {
        var drop = _drops.GetValue(context, (_) => { return new DropState(); });
        var (route, notified, _, _, _, problems, callbacks) = call;
        var response = context.Response;
        var ended = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        // ! its call settled: its result handed to its events, or its failure answered; a failure that
        // ends its subscription waits on it, since the router tells a drop right behind the result
        // before this exchange has written that result
        var settled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        // ! one shot, armed again by every write: a comment goes a heartbeat after the last write,
        // and none while writes go (transcoding 8.7)
        ITimer? heartbeat = null;

        void Beat()
        {
            heartbeat?.Change(_heartbeat, System.Threading.Timeout.InfiniteTimeSpan);
        }

        // each write after the one before it, once its response took it, the response's head with the first
        async Task Write(ReadOnlyMemory<byte> bytes)
        {
            // ! its exchange over, its context is its host's again, maybe the next exchange's: the
            // failure that ends a stream whose client left comes here late
            if (drop.IsOver)
            {
                return;
            }

            Beat();

            if (!response.HasStarted)
            {
                response.StatusCode = StatusCodes.Status200OK;
                Stamp(response);
                response.ContentType = EventStreamType;
            }

            await WritePaced(context, (bytes, drop));
        }

        var events = new HttpEvents(Write);

        using var beating = _heartbeat == System.Threading.Timeout.InfiniteTimeSpan
            ? null
            : _clock.CreateTimer(
                (_) =>
                {
                    _ = Heartbeat(events);
                    Beat();
                },
                null,
                System.Threading.Timeout.InfiniteTimeSpan,
                System.Threading.Timeout.InfiniteTimeSpan);

        heartbeat = beating;

        var notification = new StreamNotification((route.Procedure, notified), (events, this, problems, (settled.Task, callbacks), ended));

        try
        {
            await Streaming(call, (context, events, notification, settled, ended));
        }
        finally
        {
            drop.Over();
            settled.TrySetResult();
        }
    }

    private async Task Streaming((HttpRoute Route, HttpPayload Notified, RouterClient Router, ReadOnlyMemory<byte> Payload, ResolvedRequestOptions Options, ProblemContext Problems, SerialScheduler Callbacks) call, (HttpContext Context, HttpEvents Events, StreamNotification Notification, TaskCompletionSource Settled, TaskCompletionSource Ended) stream)
    {
        var (route, _, router, payload, options, problems, _) = call;
        var (context, events, notification, settled, ended) = stream;

        await router.RegisterNotification(notification);

        RouterResult result;

        try
        {
            result = await Subscribing(router, (payload, new RouterRequest(route.Procedure, options) { Subscribes = notification }));
        }
        catch (Exception reason) when (FailureOf(reason, problems) is { } problem)
        {
            // * nothing of a stream written before its answer: its failure is a call's (8.2)
            events.Failure(problem.Body, out _);

            if (!context.RequestAborted.IsCancellationRequested)
            {
                await Answer(context, problem);
            }

            return;
        }

        ReadOnlyMemory<byte> data;

        try
        {
            data = EventDataOf(route.Result, result.Payload);
        }
        catch (Exception reason) when (reason is JsonFormException or UndecodedAnswerException)
        {
            var problem = AnswerRefused(reason, problems);

            events.Failure(problem.Body, out _);
            await Answer(context, problem);

            return;
        }

        // * a HEAD that asks a stream: its GET's head, with no content, and its response ends there
        // (8.1). Nothing written yet: its exchange's connection closes and its place is freed as this
        // returns, before its server writes that head, so its next request finds both gone
        if (IsMethod(context.Request, "HEAD"))
        {
            // ! ended before its result, so the notifications it held and any that come write nothing
            events.Failure(ReadOnlyMemory<byte>.Empty, out _);
            settled.TrySetResult();
            context.Response.StatusCode = StatusCodes.Status200OK;
            Stamp(context.Response);
            context.Response.ContentType = EventStreamType;

            return;
        }

        // * the result and the notifications held enqueued at once, the failure that ends them after
        var written = events.Result(data);

        settled.TrySetResult();
        await written;

        var gone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        using var going = context.RequestAborted.Register(() =>
        {
            gone.TrySetResult();
        });

        // its end: the failure that ends its subscription, written as its last event, or its client gone
        await Task.WhenAny(ended.Task, gone.Task);
    }

    // the call that subscribes a stream
    private static async Task<RouterResult> Subscribing(RouterClient router, (ReadOnlyMemory<byte> Payload, RouterRequest Request) call)
    {
        try
        {
            return await router.Request(call.Payload, call.Request);
        }
        catch (InvalidOperationException) when (call.Request.Subscribes is { } notification && !router.HasNotification(notification))
        {
            // ! a router refuses as a programmer's error the call for a notification it holds no more: registered
            // right ahead of it, this one went with its connection
            throw new DisconnectException("the connection closed before the answer");
        }
    }

    private static async Task Heartbeat(HttpEvents events)
    {
        try
        {
            await events.Heartbeat();
        }
        catch (Exception reason) when (reason is IOException or OperationCanceledException)
        {
            // its client went: its stream ends with it
        }
    }

    // ── Answers ─────────────────────────────────────────────────────────────────────────────────

    // a problem, as a call's failure: its status, its fields, its body, unmarked
    private Task Answer(HttpContext context, HttpProblem problem)
    {
        foreach (var (name, value) in problem.Fields)
        {
            context.Response.Headers[name] = value;
        }

        return WriteWhole(context, (problem.Status, HttpProblems.MediaType, problem.Body));
    }

    // a refusal of the gateway's own (7.7): marked, its body a problem of about:blank, its words
    private Task Refuse(HttpContext context, Refused refused, Dictionary<string, string>? fields = null)
    {
        foreach (var (name, value) in fields ?? [])
        {
            context.Response.Headers[name] = value;
        }

        context.Response.Headers[RefusalHeader] = refused.Reason;

        return WriteWhole(context, (refused.Status, HttpProblems.MediaType, HttpProblems.Refusal(refused.Status, refused.Words)));
    }

    private Task Refuse(HttpContext context, (int Status, string Reason, string Words) refused, Dictionary<string, string>? fields = null)
    {
        return Refuse(context, new Refused(refused.Status, refused.Reason, refused.Words), fields);
    }

    // a stream's request that carries Last-Event-ID: 204, no call (8.3)
    private static async Task Nothing(HttpContext context)
    {
        context.Response.StatusCode = StatusCodes.Status204NoContent;
        Stamp(context.Response);
        CloseBehindUnread(context);
        await Complete(context);
    }

    private static async Task Preflight(HttpContext context, List<string> methods)
    {
        var asked = string.Join(", ", context.Request.Headers.AccessControlRequestHeaders.AsEnumerable());
        string[] allowed = asked.Length == 0 ? ["authorization", "*"] : ["authorization", asked, "*"];
        var response = context.Response;

        response.StatusCode = StatusCodes.Status204NoContent;
        Stamp(response);
        response.Headers.AccessControlAllowMethods = string.Join(", ", methods);
        response.Headers.AccessControlAllowHeaders = string.Join(", ", allowed);
        response.Headers.AccessControlMaxAge = "7200";
        CloseBehindUnread(context);
        await Complete(context);
    }

    // the document its builder wrote, as it is (11.1): a strong tag of its sha256, and 304 to one that holds it
    private async Task ServeDocument(HttpContext context, Written document)
    {
        var response = context.Response;
        var asked = HeaderOf(context.Request, HeaderNames.IfNoneMatch);
        var isHeld = asked is not null && asked.Split(',').Any((tag) =>
        {
            var trimmed = tag.Trim();

            return trimmed == "*" || (trimmed.StartsWith("W/", StringComparison.Ordinal) ? trimmed[2..] : trimmed) == document.Tag;
        });

        response.Headers.XContentTypeOptions = "nosniff";
        response.Headers.Vary = "Origin";
        response.Headers.CacheControl = "no-cache";
        response.Headers.ETag = document.Tag;

        if (isHeld)
        {
            response.StatusCode = StatusCodes.Status304NotModified;
            await response.CompleteAsync();

            return;
        }

        response.StatusCode = StatusCodes.Status200OK;
        response.ContentType = "application/json";
        response.ContentLength = document.Bytes.Length;

        if (!IsMethod(context.Request, "HEAD"))
        {
            await WriteSlices(context, document.Bytes);
        }

        await response.CompleteAsync();
    }

    // a response whole: its status, the fields every answer carries, its type and its length, then
    // its body, but to a HEAD
    private async Task WriteWhole(HttpContext context, (int Status, string ContentType, ReadOnlyMemory<byte> Body) answer)
    {
        var response = context.Response;

        if (response.HasStarted)
        {
            return;
        }

        response.StatusCode = answer.Status;
        Stamp(response);
        response.ContentType = answer.ContentType;
        response.ContentLength = answer.Body.Length;
        CloseBehindUnread(context);

        if (!IsMethod(context.Request, "HEAD") && answer.Body.Length > 0)
        {
            await WriteSlices(context, answer.Body);
        }

        await Complete(context);
    }

    // a whole body handed to the pace in slices of at most 64 KiB
    private async Task WriteSlices(HttpContext context, ReadOnlyMemory<byte> bytes)
    {
        var drop = _drops.GetValue(context, (_) => { return new DropState(); });
        const int Slice = 64 * 1024;
        for (var offset = 0; offset < bytes.Length; offset += Slice)
        {
            await WritePaced(context, (bytes.Slice(offset, Math.Min(Slice, bytes.Length - offset)), drop));
        }
    }

    // whether this exchange has told its one drop, even when a host recycles its context
    private sealed class DropState
    {
        private readonly Lock _own = new();
        // one report shared by every write of the exchange
        private int _told;
        private bool _isOver;

        // whether its exchange returned: a write after that is a timer's late one, never a host's bug
        public bool IsOver
        {
            get
            {
                lock (_own)
                {
                    return _isOver;
                }
            }
        }

        public bool Take()
        {
            return Interlocked.Exchange(ref _told, 1) == 0;
        }

        // ! a stream's exchange returns while a drop of its writes still runs, and its host then
        // disposes of the context or gives it to the next request
        public void Abort(HttpContext context)
        {
            lock (_own)
            {
                if (!_isOver)
                {
                    context.Abort();
                }
            }
        }

        public void Over()
        {
            lock (_own)
            {
                _isOver = true;
            }
        }
    }

    // a drop belongs to the exchange that still owns the context, reported once before its abort
    private void DropWriter(HttpContext context, (DropState State, string Detail) drop)
    {
        FailWriter(context, (drop.State, new IOException(drop.Detail)));
    }

    // a writer's failure, a drop's or a host's write that threw, reported once before its abort
    private void FailWriter(HttpContext context, (DropState State, Exception Reason) failure)
    {
        if (_drops.TryGetValue(context, out var current) && current == failure.State && failure.State.Take())
        {
            Report(failure.Reason);
            failure.State.Abort(context);
        }
    }

    // ! an answer written at its pace (spec 15.12), on the real clock, since what it bounds is the
    // platform's socket: its socket still holding it past the longer of its grace and its bytes at
    // the rate, its exchange is aborted
    private async Task WritePaced(HttpContext context, (ReadOnlyMemory<byte> Bytes, DropState State) write)
    {
        var (bytes, drop) = write;
        if (!_drops.TryGetValue(context, out var current) || current != drop) { return; }
        context.RequestAborted.ThrowIfCancellationRequested();
        var writer = context.Response.BodyWriter;
        // a host exposes its queued bytes here; Kestrel exposes only those not yet flushed
        var pending = writer.CanGetUnflushedBytes ? writer.UnflushedBytes : 0;
        if (bytes.Length > _options.MaximumUnsentBytes - pending)
        {
            var detail = string.Create(CultureInfo.InvariantCulture, $"the response is dropped: maximumUnsentBytes {FailureException.ByteCountOf(_options.MaximumUnsentBytes)}");
            DropWriter(context, (drop, detail));
            throw new IOException(detail);
        }
        long unsent = bytes.Length;

        void Late()
        {
            if (Interlocked.Read(ref unsent) > 0)
            {
                DropWriter(context, (drop, string.Create(CultureInfo.InvariantCulture, $"the response is dropped: minimumSendBytesPerSecond {_options.MinimumSendBytesPerSecond} after sendGracePeriod {_options.SendGracePeriod.TotalMilliseconds}ms")));
            }
        }

        long Unsent()
        {
            return Interlocked.Read(ref unsent);
        }

        var pace = new SendPace((Late, Unsent), new SendPaceOptions { MinimumSendBytesPerSecond = _options.MinimumSendBytesPerSecond, SendGracePeriod = _options.SendGracePeriod, Queue = QueueOf(context) });

        pace.Hand(bytes.Length);
        var body = context.Response.Body;
        var aborted = context.RequestAborted;

        try
        {
            await body.WriteAsync(bytes, aborted);
            await body.FlushAsync(aborted);
        }
        catch (Exception reason) when (reason is not (IOException or OperationCanceledException or OutOfMemoryException))
        {
            // ! a host's write that throws is no client gone but what no gate foresaw (7.6): reported
            // once and its exchange aborted, and the writes behind it go nowhere, as a client gone's
            if (!drop.IsOver)
            {
                FailWriter(context, (drop, reason));
            }

            throw new IOException(reason.Message, reason);
        }
        finally
        {
            Interlocked.Exchange(ref unsent, 0);

            // ! a drop its timer began reads the request, which Kestrel disposes of as the exchange
            // returns: a timer that throws there ends the process. A stream's exchange returns
            // without waiting for this, and DropState keeps the drop off its context
            await pace.End();
        }
    }

    // the answers its connection carries: over HTTP/1.1 Kestrel serves one at a time
    private static SendQueue? QueueOf(HttpContext context)
    {
        return context.Features.Get<IConnectionItemsFeature>() is { } connection ? SendQueue.Of(connection) : null;
    }

    // what every response a gateway writes carries but its document's (6.2)
    private static void Stamp(HttpResponse response)
    {
        response.Headers.CacheControl = "no-store";
        response.Headers.XContentTypeOptions = "nosniff";
        response.Headers.Vary = "Origin";
    }

    // what HTTP refuses of its own: its status, unmarked, none of the gateway's fields, its socket closed behind it
    private static async Task RefuseAsHttp(HttpContext context, int status)
    {
        if (!context.Response.HasStarted)
        {
            context.Response.StatusCode = status;
            context.Response.Headers.Connection = "close";
        }

        await Complete(context);
    }

    // a malformed HTTP/2 request's end: its stream reset, PROTOCOL_ERROR, nothing written (RFC 9113 §8.1.1)
    private static bool ResetMalformed(HttpContext context)
    {
        if (HttpProtocol.IsHttp2(context.Request.Protocol) && context.Features.Get<IHttpResetFeature>() is { } reset)
        {
            reset.Reset(ProtocolError);

            return true;
        }

        return false;
    }

    private static void CloseBehind(HttpContext context)
    {
        if (!HttpProtocol.IsHttp2(context.Request.Protocol) && !HttpProtocol.IsHttp3(context.Request.Protocol))
        {
            context.Response.Headers.Connection = "close";
        }
    }

    // * an answer that leaves a body its request declares unread closes its connection behind it,
    // whatever of that body came; one whose request declares none keeps it (spec 15.12)
    private static void CloseBehindUnread(HttpContext context)
    {
        if (HasBody(context.Request) && !context.Items.ContainsKey(BodyRead))
        {
            CloseBehind(context);
        }
    }

    // whether an exchange's end leaves its body still to come behind a close: over HTTP/1, its
    // socket then closes in stages, its server reading on behind its end (RFC 9112 §9.6)
    private static bool IsLingering(HttpContext context)
    {
        return !HttpProtocol.IsHttp2(context.Request.Protocol)
            && !HttpProtocol.IsHttp3(context.Request.Protocol)
            && HasBody(context.Request)
            && context.Response.Headers.Connection.ToString() == "close";
    }

    // ! an end written whole: completed; or, its body still coming behind a close, flushed alone,
    // which a completion would follow at once with its socket's close, a reset that erases the end
    // its client has not read yet; Answer reads on behind it before it closes
    private static async Task Complete(HttpContext context)
    {
        var response = context.Response;

        if (IsLingering(context))
        {
            // its length written, as a completion writes it of an end with no body
            if (!response.HasStarted && response.ContentLength is null)
            {
                response.ContentLength = 0;
            }

            await response.StartAsync(context.RequestAborted);
            await response.Body.FlushAsync(context.RequestAborted);

            return;
        }

        await response.CompleteAsync();
    }

    // ! an answer written before its body is whole closes its socket in stages (spec 15.12; RFC
    // 9112 §9.6): what still comes is read and dropped until its client closes or 2 seconds pass,
    // on the real clock, since what it waits on is the network's, so a reset never erases an answer
    // its client has not read yet. A body read whole ends at once. Kestrel's connection has no
    // half-close, and a shutdown of its socket races the answer Kestrel still sends: its write side
    // ends with its close, never first
    private static async Task Linger(HttpContext context)
    {
        if (!IsLingering(context))
        {
            return;
        }

        using var lingering = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted);
        var dropped = new byte[LingerReadBytes];

        lingering.CancelAfter(ServerBounds.Linger);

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

    // ── Fields ──────────────────────────────────────────────────────────────────────────────────

    // a header as the request gives it, its lines joined in their order by ", " (spec 15.12); none
    // when absent, which is not empty
    private static string? HeaderOf(HttpRequest request, string name)
    {
        return FieldLines.JoinedOf(request.Headers[name]);
    }

    // an authorization field, its OWS removed, as bearer-jwt reads it (2.4): its auth-scheme its
    // first token (RFC 9110 §11.1), and after Bearer, 1*SP alone (RFC 9110 §11.4), then its token as
    // it stands, a tab first among it, which its server alone judges a token68 or not; Bearer
    // alone, or another auth-scheme, presents none
    private static BearerReading BearerOf(string? given)
    {
        var scheme = given is null ? "" : HttpProblems.AuthSchemeOf(given);

        if (given is null || scheme.Length == given.Length || !scheme.Equals("Bearer", StringComparison.OrdinalIgnoreCase))
        {
            return new BearerReading(null, false);
        }

        if (given[scheme.Length] != ' ')
        {
            return new BearerReading(null, true);
        }

        return new BearerReading(given[scheme.Length..].TrimStart(' '), false);
    }

    // whether the server it is mounted on read a body before it, wholly or in part (transcoding
    // 10.1, step 10): a seekable one it buffered is read from its start, and one its server tells
    // begun is taken; a host that tells nothing reads as untouched
    // ! a stream of a middleware's own in the body's place, not seekable, is taken: its server's
    // body was read, whatever the stream holds
    private static bool IsBodyTaken(HttpContext context)
    {
        if (context.Request.Body.CanSeek)
        {
            return false;
        }

        return context.Features.Get<IHttpMaxRequestBodySizeFeature>()?.IsReadOnly == true;
    }

    // whether a read that fails may fail by the request's trailer: a chunked body's, through Kestrel's
    // own reader
    // ! a middleware's stream in the body's place is read through another, and throws the same type for
    // the application's own faults, a synchronous read say: those are told, and answered 500. So is a
    // trailer Kestrel cannot decode under such a stream: the type is all that is read of a failure
    private static bool IsTrailerKestrels(HttpRequest request, PipeReader reader)
    {
        return request.Headers.TransferEncoding.Count > 0 && reader.GetType().Assembly == typeof(KestrelServerOptions).Assembly;
    }

    private static bool HasBody(HttpRequest request)
    {
        return request.ContentLength is > 0 || request.Headers.ContainsKey(HeaderNames.TransferEncoding);
    }

    private static bool HasTakenFields(HttpRequest request)
    {
        return request.Headers.All((field) =>
        {
            return field.Value.All((value) =>
            {
                return HostsAndOrigins.IsTakenField(field.Key, value ?? "");
            });
        });
    }

    private static bool IsHttp1(HttpRequest request)
    {
        return HttpProtocol.IsHttp10(request.Protocol) || HttpProtocol.IsHttp11(request.Protocol);
    }

    // a Content-Length beside a Transfer-Encoding over HTTP/1.x, which Kestrel hands on as an
    // X-Content-Length
    private static bool IsLengthBesideTransferEncoding(HttpRequest request)
    {
        return IsHttp1(request) && RequestFields.HasLengthBesideTransferEncoding(request.Headers.TransferEncoding, request.Headers["X-Content-Length"]);
    }

    // a connection-specific field over HTTP/2, which makes a request malformed (RFC 9113 §8.2.2)
    private static bool HasConnectionSpecificFields(HttpRequest request)
    {
        return HttpProtocol.IsHttp2(request.Protocol) && RequestFields.ConnectionSpecific.Any(request.Headers.ContainsKey);
    }

    private static bool IsVisibleTarget(HttpContext context)
    {
        return HostsAndOrigins.IsVisibleTarget(context.Features.Get<IHttpRequestFeature>()?.RawTarget);
    }

    private static bool IsTakenTarget(HttpContext context)
    {
        return !IsHttp1(context.Request) || HostsAndOrigins.IsTakenTarget(context.Features.Get<IHttpRequestFeature>()?.RawTarget);
    }

    private static string? TargetAuthorityOf(HttpContext context)
    {
        return IsHttp1(context.Request) ? HostsAndOrigins.TargetAuthorityOf(context.Features.Get<IHttpRequestFeature>()?.RawTarget) : null;
    }

    // a request's target as it came (3.6): an absolute-form target's path and query, its authority
    // aside (spec 15.12)
    // ! never Request.Path, which decodes it, but where the server gives no RawTarget: ASP.NET Core's
    // test server gives an empty one
    private static string RawTargetOf(HttpContext context)
    {
        var raw = context.Features.Get<IHttpRequestFeature>()?.RawTarget is { Length: > 0 } target ? target : (context.Request.Path + context.Request.QueryString).ToString();

        return HostsAndOrigins.TargetRestOf(raw);
    }

    private string? AddressOf(HttpContext context)
    {
        if (context.Connection.RemoteIpAddress is not { } remote)
        {
            return null;
        }

        var forwarded = context.Request.Headers["x-forwarded-for"];

        return Bead.TrustedProxies.ClientAddressOf(remote, (FieldLines.JoinedOf(forwarded), _proxyTrust));
    }

    // each error listener within a guard that drops what it throws, the listeners after it told:
    // the exchange answers on (spec 15.1)
    private void Report(Exception reason)
    {
        ListenerGuard.TellError(Error, reason);
    }

    // its options, each member its policy gives taken from it: one given in it and beside it refused
    private static HttpGatewayOptions PolicyApplied(HttpGatewayOptions options)
    {
        if (options.Policy is not { } policy)
        {
            return options;
        }

        return options with
        {
            Policy = null,
            Hosts = HttpPolicy.Taken(nameof(HttpGatewayOptions.Hosts), (options.Hosts, options.IsGiven(HttpPolicyMembers.Hosts), policy.Hosts)),
            Origins = HttpPolicy.Taken(nameof(HttpGatewayOptions.Origins), (options.Origins, options.IsGiven(HttpPolicyMembers.Origins), policy.Origins)) ?? [],
            TrustedProxies = HttpPolicy.Taken(nameof(HttpGatewayOptions.TrustedProxies), (options.TrustedProxies, options.IsGiven(HttpPolicyMembers.TrustedProxies), policy.TrustedProxies)),
            UnnamedProxies = HttpPolicy.Taken(nameof(HttpGatewayOptions.UnnamedProxies), (options.UnnamedProxies, options.IsGiven(HttpPolicyMembers.UnnamedProxies), policy.UnnamedProxies)),
            BodyBytesBudget = HttpPolicy.Taken(nameof(HttpGatewayOptions.BodyBytesBudget), (options.BodyBytesBudget, options.IsGiven(HttpPolicyMembers.BodyBytesBudget), policy.BodyBytesBudget)),
            MaximumBodyBytes = HttpPolicy.Taken(nameof(HttpGatewayOptions.MaximumBodyBytes), (options.MaximumBodyBytes, options.IsGiven(HttpPolicyMembers.MaximumBodyBytes), policy.MaximumBodyBytes)),
            HeadersTimeout = HttpPolicy.Taken(nameof(HttpGatewayOptions.HeadersTimeout), (options.HeadersTimeout, options.IsGiven(HttpPolicyMembers.HeadersTimeout), policy.HeadersTimeout)),
            KeepAliveTimeout = HttpPolicy.Taken(nameof(HttpGatewayOptions.KeepAliveTimeout), (options.KeepAliveTimeout, policy.KeepAliveTimeout)),
            MinimumBodyBytesPerSecond = HttpPolicy.Taken(nameof(HttpGatewayOptions.MinimumBodyBytesPerSecond), (options.MinimumBodyBytesPerSecond, options.IsGiven(HttpPolicyMembers.MinimumBodyBytesPerSecond), policy.MinimumBodyBytesPerSecond)),
            BodyGracePeriod = HttpPolicy.Taken(nameof(HttpGatewayOptions.BodyGracePeriod), (options.BodyGracePeriod, options.IsGiven(HttpPolicyMembers.BodyGracePeriod), policy.BodyGracePeriod)),
            MinimumSendBytesPerSecond = HttpPolicy.Taken(nameof(HttpGatewayOptions.MinimumSendBytesPerSecond), (options.MinimumSendBytesPerSecond, options.IsGiven(HttpPolicyMembers.MinimumSendBytesPerSecond), policy.MinimumSendBytesPerSecond)),
            SendGracePeriod = HttpPolicy.Taken(nameof(HttpGatewayOptions.SendGracePeriod), (options.SendGracePeriod, options.IsGiven(HttpPolicyMembers.SendGracePeriod), policy.SendGracePeriod)),
            MaximumConnections = HttpPolicy.Taken(nameof(HttpGatewayOptions.MaximumConnections), (options.MaximumConnections, options.IsGiven(HttpPolicyMembers.MaximumConnections), policy.MaximumConnections)),
            MaximumConnectionsPerAddress = HttpPolicy.Taken(nameof(HttpGatewayOptions.MaximumConnectionsPerAddress), (options.MaximumConnectionsPerAddress, options.IsGiven(HttpPolicyMembers.MaximumConnectionsPerAddress), policy.MaximumConnectionsPerAddress)),
        };
    }

    // hands Kestrel a socket of its own listener once its first head begins (spec 15.12)
    private ConnectionDelegate AwaitingHead(ConnectionDelegate next)
    {
        return async (connection) =>
        {
#pragma warning disable RS0030 // the platform's clock, as Kestrel's own limits run on it
            if (await FirstHead.HasBegun(connection, (TimeProvider.System, _options.HeadersTimeout)))
#pragma warning restore RS0030
            {
                await next(connection);
            }
        };
    }

    // builds a slim application on the addresses and the port given and starts it, as an HTTP
    // transport builds its own, and gives the port it listens on
    private async Task<(WebApplication Application, int Port)> Serving((IReadOnlyList<IPAddress> Addresses, int Port) listening, CancellationToken cancellationToken)
    {
        WebApplication? application = null;

        try
        {
            var builder = WebApplication.CreateSlimBuilder();

            builder.Services.AddSingleton<IHostLifetime, QuietHostLifetime>();
            builder.Logging.ClearProviders();
            builder.Services.Configure<HostOptions>((host) =>
            {
                host.ShutdownTimeout = StopGrace;
            });
            builder.WebHost.ConfigureKestrel((kestrel) =>
            {
                kestrel.AddServerHeader = false;
                kestrel.RequestHeaderEncodingSelector = RequestFields.EncodingOf;

                // * an origin server MUST take an absolute-form target's authority over its Host (RFC 9112 §3.2.2)
                kestrel.AllowHostHeaderOverride = true;

                // the gateway counts each body against its own limit and budget, and holds it to its own rate
                kestrel.Limits.MaxRequestBodySize = null;
                kestrel.Limits.MinRequestBodyDataRate = null;
                kestrel.Limits.MinResponseDataRate = null;
                kestrel.Limits.RequestHeadersTimeout = _options.HeadersTimeout;

                // * a socket kept past an answer is closed without a word (spec 15.12)
                kestrel.Limits.KeepAliveTimeout = _keepAliveTimeout;

                foreach (var address in listening.Addresses)
                {
                    kestrel.Listen(address, listening.Port, (listen) =>
                    {
                        listen.Use(AwaitingHead);
                    });
                }
            });
            application = builder.Build();
            Built?.Invoke(application);
            application.Run(AnswerOwn);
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

    // an exchange under way: what a stop aborts, until it ended
    private sealed class UnderWay(HttpContext context)
    {
        private readonly Lock _own = new();
        private bool _isEnded;

        public void Abort()
        {
            lock (_own)
            {
                if (!_isEnded)
                {
                    context.Abort();
                }
            }
        }

        public void End()
        {
            lock (_own)
            {
                _isEnded = true;
            }
        }
    }

    // a route served: its procedure, its rule and its template, parsed once
    private sealed record Served(HttpRoute Route, HttpRouteTemplate Rule, HttpTemplate Template);

    // the document its builder wrote, and its strong tag
    private sealed record Written(byte[] Bytes, string Tag);

    // an authorization field under bearer-jwt: the token it presents, or none; and whether Bearer is
    // followed by neither a space nor its end, which step 9 refuses
    private sealed record BearerReading(string? Token, bool IsMalformed);

    // a refusal of the gateway's own: its status, its mark and its words; or what HTTP refuses of its
    // own, its status alone
    private sealed record Refused(int Status, string Reason, string Words)
    {
        public bool IsHttp { get; init; }
    }

    // the server's answer its stock library refused, that refusal inside it
    private sealed class UndecodedAnswerException(Exception refusal) : Exception("the server's answer does not decode", refusal);

    // the notification of one stream's subscription, paced: each credited once the event before it
    // was taken by its response (8.8), and the failure that ends it written as its last event
    private sealed class StreamNotification((Procedure Procedure, HttpPayload Payload) notified, (HttpEvents Events, HttpGateway Gateway, ProblemContext Problems, (Task Settled, SerialScheduler Callbacks) After, TaskCompletionSource Ended) stream) : INotificationLike
    {
        // whether its end began: what comes after it is written no more, touched on the callbacks' scheduler alone
        private bool _isEnding;

        public Procedure Procedure
        {
            get
            {
                return notified.Procedure;
            }
        }

        public int? Window
        {
            get
            {
                return stream.Gateway._options.Window;
            }
        }

        public async Task<IReadOnlyList<Exception>> Trigger(ReadOnlyMemory<byte> payload)
        {
            // its own end begun, or its stream's ended without it, as a HEAD's ends at its head
            if (_isEnding || stream.Events.IsEnded)
            {
                return [];
            }

            ReadOnlyMemory<byte> data;

            try
            {
                data = stream.Gateway.EventDataOf(notified.Payload, payload);
            }
            catch (Exception reason) when (reason is JsonFormException or UndecodedAnswerException)
            {
                End(stream.Gateway.AnswerRefused(reason, stream.Problems).Body);

                return [];
            }

            // * enqueued in the turn it came, so the stream keeps the order the notifications came in
            await stream.Events.Notification(data);

            return [];
        }

        // ! told on the router's own loop, which runs ahead of the callbacks of the notifications
        // that came before it: ended after them, on their scheduler
        public void Drop(Failure? failure)
        {
            var problem = failure is null
                ? HttpProblems.Own(OwnFailure.Closed, "the connection closed").Body
                : HttpProblems.Of(failure, stream.Problems with { Arose = FailureArising.Server }).Body;

            stream.After.Callbacks.Post(() =>
            {
                End(problem);
            });
        }

        // ! once its call settled, after its result and the notifications held, never before them;
        // one that waits on it waits on the callbacks' scheduler, so the first of two ends is written
        private void End(ReadOnlyMemory<byte> problem)
        {
            _isEnding = true;

            if (stream.After.Settled.IsCompleted)
            {
                Ending(problem);

                return;
            }

            stream.After.Settled.ContinueWith(
                (_) =>
                {
                    Ending(problem);
                },
                CancellationToken.None,
                TaskContinuationOptions.DenyChildAttach,
                stream.After.Callbacks);
        }

        private void Ending(ReadOnlyMemory<byte> problem)
        {
            if (!stream.Events.Failure(problem, out var written))
            {
                return;
            }

            written.ContinueWith(
                (done) =>
                {
                    // read: a write that failed as its client left is no unobserved exception
                    _ = done.Exception;
                    stream.Ended.TrySetResult();
                },
                CancellationToken.None,
                TaskContinuationOptions.ExecuteSynchronously,
                TaskScheduler.Default);
        }
    }
}

/// <summary>A gateway mapped on an ASP.NET Core application of its own.</summary>
public static class HttpGatewayEndpoints
{
    /// <summary>
    /// Maps <paramref name="gateway"/> as the endpoint that answers what no other endpoint of the
    /// application answers: its routes, its document, and its 404 to any other path.
    /// </summary>
    /// <remarks>
    /// The application's Kestrel decodes the fields of a request before the gateway judges them, and
    /// by default refuses 400 one that holds an octet that is no UTF-8. An application that gives
    /// Kestrel a <c>RequestHeaderEncodingSelector</c> answers <see langword="null"/> for
    /// <c>Content-Length</c>: under an encoding given for it, Kestrel takes a control character beside
    /// the digits, or cuts the connection past twenty of them.
    /// </remarks>
    public static IEndpointConventionBuilder MapBeadGateway(this IEndpointRouteBuilder endpoints, HttpGateway gateway)
    {
        ArgumentNullException.ThrowIfNull(endpoints);
        ArgumentNullException.ThrowIfNull(gateway);

        // ! the pattern said: MapFallback's own leaves out a path whose last segment has a dot, the
        // gateway's document among them
        return endpoints.MapFallback("{*path}", gateway.Answer);
    }
}
