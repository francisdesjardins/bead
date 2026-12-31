using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Bead.Tests;
using Bead.Transcoding.Http;
using Bead.Transcoding.V1;
using Bead.Transport.Http.Tests;
using Google.Protobuf;
using Google.Protobuf.Reflection;
using Google.Protobuf.WellKnownTypes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Time.Testing;
using static Bead.Transcoding.Tests.TranscodingFile;

namespace Bead.Transcoding.Tests;

/// <summary>
/// <see cref="HttpGateway"/>: a gateway of the Transcoding service in process, its server joined,
/// called over a real socket: one Bead connection per exchange, the credential it presents, the
/// gates of Fetch Metadata and CORS, a stream's reconnection, an abort, a command, the document, the
/// bounds of calls and streams apart, and what it reports, none of its words in a problem
/// (transcoding 2 to 11, spec 9.0). The twins of the TypeScript side's
/// <c>http-gateway.test.ts</c>.
/// </summary>
public sealed class HttpGatewayTests
{

    [Fact]
    public async Task Answers_a_route_on_its_own_listener_with_its_result_one_connection_an_exchange()
    {
        var fixture = await Started();
        var handles = new List<string>();
        fixture.Service.Memory.Connection += (handle) => { lock (handles) { handles.Add(handle); } };
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, "/api/Transcoding/text") { Content = new StringContent("hi", Encoding.UTF8, "text/plain") };
            using var answered = await fixture.Client.SendAsync(request, Cancelled);
            Assert.Equal(HttpStatusCode.OK, answered.StatusCode);
            Assert.Equal("hi", await answered.Content.ReadAsStringAsync(Cancelled));
            Assert.Equal("text/plain;charset=utf-8", answered.Content.Headers.ContentType!.ToString().Replace(" ", "", StringComparison.Ordinal));
            Assert.Equal("no-store", answered.Headers.CacheControl!.ToString());
            Assert.Equal("Origin", Assert.Single(answered.Headers.Vary));
            Assert.Equal("nosniff", Assert.Single(answered.Headers.GetValues("x-content-type-options")));
            Assert.StartsWith("type=MEMORY;ip=127.0.0.1;", Assert.Single(handles), StringComparison.Ordinal);
            await Until(() => { return fixture.Service.Memory.ConnectionHandles.Count == 0; });
        }
        finally { await Stopped(fixture); }
    }

    [Fact]
    public async Task Refuses_by_its_gates_in_their_order_each_marked()
    {
        var fixture = await Started();
        var calls = 0;
        fixture.Service.Memory.Connection += (_) => { Interlocked.Increment(ref calls); };
        try
        {
            foreach (var (method, path, host, body, type, status, refusal, allow) in new[]
            {
                ("GET", "/v1/watch", "elsewhere.test", (string?)null, (string?)null, 403, "host-refused", (string?)null),
                ("GET", "/missing", "", null, null, 404, "path-unknown", null),
                ("GET", "/api/Transcoding/text", "", null, null, 405, "method-refused", "POST"),
                ("POST", "/openapi.json", "", null, null, 405, "method-refused", "GET, HEAD"),
                ("POST", "/api/Transcoding/text", "", "{}", "application/json", 415, "type-refused", null),
                ("GET", "/v1/watch", "", "{}", "application/json", 400, "malformed", null),
            })
            {
                using var request = new HttpRequestMessage(new HttpMethod(method), path);
                if (host.Length > 0) { request.Headers.Host = host; }
                if (body is not null) { request.Content = new StringContent(body, Encoding.UTF8, type!); }
                using var answered = await fixture.Client.SendAsync(request, Cancelled);
                Assert.Equal(status, (int)answered.StatusCode);
                Assert.Equal(refusal, Assert.Single(answered.Headers.GetValues("bead-refusal")));
                Assert.Equal(allow, answered.Content.Headers.Allow.Count == 0 ? null : string.Join(", ", answered.Content.Headers.Allow));
                Assert.Equal("application/problem+json", answered.Content.Headers.ContentType!.MediaType);
            }
            Assert.Equal(0, Volatile.Read(ref calls));
        }
        finally { await Stopped(fixture); }
    }

    [Fact]
    public async Task Serves_its_document_with_its_tag_a_304_to_a_request_that_holds_it_and_its_head_to_a_HEAD()
    {
        var fixture = await Started();
        try
        {
            using var served = await fixture.Client.GetAsync(new Uri("/openapi.json", UriKind.Relative), Cancelled);
            var tag = $"\"{Convert.ToHexStringLower(SHA256.HashData(Document))}\"";
            Assert.Equal(HttpStatusCode.OK, served.StatusCode);
            Assert.Equal(Document, await served.Content.ReadAsByteArrayAsync(Cancelled));
            Assert.Equal(tag, served.Headers.ETag!.ToString());
            Assert.Equal("no-cache", served.Headers.CacheControl!.ToString());
            using var request = new HttpRequestMessage(HttpMethod.Get, "/openapi.json");
            request.Headers.TryAddWithoutValidation("if-none-match", "\"other\", W/" + tag);
            using var matched = await fixture.Client.SendAsync(request, Cancelled);
            Assert.Equal(HttpStatusCode.NotModified, matched.StatusCode);
            Assert.Empty(await matched.Content.ReadAsByteArrayAsync(Cancelled));
            using var headRequest = new HttpRequestMessage(HttpMethod.Head, "/openapi.json");
            using var head = await fixture.Client.SendAsync(headRequest, Cancelled);
            Assert.Equal(HttpStatusCode.OK, head.StatusCode);
            Assert.Equal(Document.Length, head.Content.Headers.ContentLength);
            Assert.Empty(await head.Content.ReadAsByteArrayAsync(Cancelled));
        }
        finally { await Stopped(fixture); }
    }

    [Fact]
    public async Task Refuses_a_window_of_0_a_member_given_in_its_policy_and_beside_it_and_two_routes_that_tie()
    {
        await using var service = await TranscodingService.Start();
        var options = Exchanges.OptionsOf(service.Memory, null);
        Assert.Throws<ArgumentOutOfRangeException>(() => { return new HttpGateway(options with { Window = 0 }); });
        var policy = HttpPolicy.Of(new HttpPolicyOptions { Hosts = ["a.test"] });
        var duplicate = Assert.Throws<ArgumentException>(() => { return new HttpGateway(options with { Policy = policy, Hosts = ["b.test"] }); });
        Assert.Equal("Hosts is given in the policy and beside it: give it once (Parameter 'Hosts')", duplicate.Message);
        var tie = Assert.Throws<ArgumentException>(() => { return new HttpGateway(options with { Routes = [.. options.Routes, options.Routes[0]] }); });
        Assert.Equal("echo's route POST /api/Transcoding/echo ties echo's route POST /api/Transcoding/echo (Parameter 'options')", tie.Message);
    }

    [Fact]
    public async Task Listens_once_until_it_stops_and_never_once_disposed()
    {
        var fixture = await Started();
        var options = new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled };
        try
        {
            var twice = await Assert.ThrowsAsync<InvalidOperationException>(() => { return fixture.Gateway.Start(options); });
            Assert.Equal("a gateway listens once", twice.Message);
            await fixture.Gateway.Stop();
            var address = await fixture.Gateway.Start(options);
            using var client = new HttpClient();
            using var served = await client.GetAsync(new Uri($"http://127.0.0.1:{address.Port}/openapi.json"), Cancelled);
            Assert.Equal(HttpStatusCode.OK, served.StatusCode);
            await fixture.Gateway.DisposeAsync();
            await Assert.ThrowsAsync<ObjectDisposedException>(() => { return fixture.Gateway.Start(options); });
        }
        finally { await Stopped(fixture); }
    }

    [Fact]
    public async Task Fails_a_start_its_stop_or_its_dispose_met_and_listens_on_none_once_that_settles()
    {
        await using var service = await TranscodingService.Start();

        foreach (var how in new[] { "stop", "dispose" })
        {
            var (gateway, held) = HeldGatewayOf(service);

            // ! its port probed once it let it go: one below the ephemeral range, which no other test's
            // bind of port 0 takes meanwhile
            var port = NonEphemeralPorts.Drawn();
            var starting = gateway.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", Port = port, CancellationToken = Cancelled });

            await held.Binding.Task.WaitAsync(Patience, Cancelled);

            var ending = EndedBy(gateway, how);

            await Task.Delay(TimeSpan.FromMilliseconds(20), Cancelled);

            // * it waits for the start that binds
            Assert.False(ending.IsCompleted, how);
            Assert.False(starting.IsCompleted, how);
            held.Bound.SetResult();
            await ending.WaitAsync(Patience, Cancelled);
            await AssertNoneListens(port);

            var failed = await Assert.ThrowsAsync<IOException>(() =>
            {
                return starting.WaitAsync(Patience, Cancelled);
            });

            Assert.Equal("the gateway stopped as it started", failed.Message);

            // * past Kestrel's one-second heartbeat: a listener that came back is seen
            await Task.Delay(TimeSpan.FromMilliseconds(2_500), Cancelled);
            await AssertNoneListens(port);
            await gateway.DisposeAsync();
        }
    }

    [Fact]
    public async Task Settles_a_second_dispose_with_the_first()
    {
        await using var service = await TranscodingService.Start();
        var (gateway, held) = HeldGatewayOf(service);
        var starting = gateway.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled });

        await held.Binding.Task.WaitAsync(Patience, Cancelled);

        var first = gateway.DisposeAsync().AsTask();
        var second = gateway.DisposeAsync().AsTask();

        await Task.Delay(TimeSpan.FromMilliseconds(20), Cancelled);

        // the first held by the start that binds
        Assert.False(first.IsCompleted);
        Assert.False(second.IsCompleted);
        held.Bound.SetResult();
        await Task.WhenAll(first, second).WaitAsync(Patience, Cancelled);
        await Assert.ThrowsAsync<IOException>(() =>
        {
            return starting.WaitAsync(Patience, Cancelled);
        });
    }

    [Fact]
    public async Task Takes_nothing_on_its_own_listener_once_its_stop_began()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var bound = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var port = NonEphemeralPorts.Drawn();
        var calls = 0;

        // one connection a call
        service.Memory.Connection += (_) => { Interlocked.Increment(ref calls); };
        gateway.Bound = () =>
        {
            bound.SetResult();

            return released.Task;
        };

        var starting = gateway.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", Port = port, CancellationToken = Cancelled });

        await bound.Task.WaitAsync(Patience, Cancelled);

        using var before = await Opened(port, []);
        var ending = gateway.Stop();

        try
        {
            using var after = await Opened(port, []);
            var call = Encoding.ASCII.GetBytes($"POST /api/Transcoding/echo HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{{}}");

            foreach (var socket in new[] { before, after })
            {
                await socket.SendAsync(call, Cancelled);
                Assert.Equal("", await ReadToCut(socket));
            }

            // * past Kestrel's one-second heartbeat: a call made late is counted
            await Task.Delay(TimeSpan.FromMilliseconds(2_500), Cancelled);
            Assert.Equal(0, Volatile.Read(ref calls));
        }
        finally
        {
            // ! its stop waits for the start held
            released.SetResult();
            await ending.WaitAsync(Patience, Cancelled);
        }

        await Assert.ThrowsAsync<IOException>(() =>
        {
            return starting.WaitAsync(Patience, Cancelled);
        });
    }

    [Theory]
    [InlineData("stop")]
    [InlineData("dispose")]
    public async Task Ends_at_its_stop_each_exchange_its_application_routes_to_it_its_listener_never_started(string how)
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var (application, port) = await MountedBehindReader(gateway);

        try
        {
            var calls = 0;

            // one connection a call
            service.Memory.Connection += (_) => { Interlocked.Increment(ref calls); };

            using var underWay = await UnderWayOn(port, (gateway, service));

            await EndedBy(gateway, how).WaitAsync(Patience, Cancelled);
            await Task.Delay(TimeSpan.FromMilliseconds(900), Cancelled);

            try
            {
                await underWay.Late.SendAsync("}"u8.ToArray(), Cancelled);
            }
            catch (SocketException)
            {
                // its connection was cut
            }

            await AssertCut(underWay);
            await Until(() => { return service.Cancelled == 1; });
            // * past Kestrel's one-second heartbeat: a call of the late body would be made by now
            await Task.Delay(TimeSpan.FromMilliseconds(2_500), Cancelled);
            Assert.Equal(2, Volatile.Read(ref calls));

            // its application's listener goes on, and what it routes to the gateway is answered
            var after = await Over(port, ("/api/Transcoding/echo", ["connection: close"]));

            Assert.Equal((200, "{}"), (after.Status, after.Body));
        }
        finally
        {
            await application.StopAsync(Cancelled);
            await application.DisposeAsync();
        }
    }

    [Fact]
    public async Task Resets_over_HTTP_2_at_its_stop_the_stream_of_each_exchange_its_application_routes_to_it_INTERNAL_ERROR()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var (application, port) = await MountedBehindReader(gateway, HttpProtocols.Http2);

        try
        {
            using var client = new HttpClient
            {
                BaseAddress = new Uri($"http://127.0.0.1:{port}"),
                DefaultRequestVersion = HttpVersion.Version20,
                DefaultVersionPolicy = HttpVersionPolicy.RequestVersionExact,
            };
            using var hang = Json("/api/Transcoding/hang", "{}");
            using var watch = Json("/api/Transcoding/watch", "{}");

            foreach (var request in new[] { hang, watch })
            {
                request.Version = HttpVersion.Version20;
                request.VersionPolicy = HttpVersionPolicy.RequestVersionExact;
            }

            watch.Headers.Add("accept", "text/event-stream");

            var call = client.SendAsync(hang, Cancelled);
            using var answered = await client.SendAsync(watch, HttpCompletionOption.ResponseHeadersRead, Cancelled);
            await using var stream = await answered.Content.ReadAsStreamAsync(Cancelled);
            var read = new byte[4_096];
            var text = "";

            while (!text.Contains("event: result\nid: 1\n", StringComparison.Ordinal))
            {
                var count = await stream.ReadAsync(read, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

                Assert.True(count > 0, text);
                text += Encoding.UTF8.GetString(read, 0, count);
            }

            await Until(() => { return service.Hanging == 1; });
            await gateway.Stop().WaitAsync(Patience, Cancelled);

            // * each read fails: NO_ERROR would end it as a whole answer does
            Assert.Equal(0x2, ResetOf(await Assert.ThrowsAnyAsync<Exception>(() => { return call.WaitAsync(Patience, Cancelled); })));
            Assert.Equal(0x2, ResetOf(await Assert.ThrowsAnyAsync<Exception>(async () =>
            {
                while (await stream.ReadAsync(read, Cancelled).AsTask().WaitAsync(Patience, Cancelled) > 0)
                {
                    // what was still on its way
                }
            })));
        }
        finally
        {
            await application.StopAsync(Cancelled);
            await application.DisposeAsync();
        }
    }

    [Theory]
    [InlineData("stop")]
    [InlineData("dispose")]
    public async Task Ends_at_its_stop_each_exchange_under_way_on_its_own_listener_and_half_a_head_an_answer_already_whole_still_read_whole(string how)
    {
        var document = new string('a', 200);
        var started = await Started((options) => { return options with { Document = Encoding.ASCII.GetBytes(document) }; });

        try
        {
            using var underWay = await UnderWayOn(started.Port, (started.Gateway, started.Service));
            using var half = await Opened(started.Port, "POST /api/Transcoding/echo HTTP/1.1\r\nhost: 127"u8.ToArray());
            using var whole = await Opened(started.Port, Encoding.ASCII.GetBytes($"GET /openapi.json HTTP/1.1\r\nhost: 127.0.0.1:{started.Port}\r\n\r\n"));

            // its answer waits in its client's socket, unread, and left the gateway whole
            Assert.True(whole.Poll(Patience, SelectMode.SelectRead));
            await Until(() => { return started.Gateway.UnderWayCount == 3; });

            var since = TimeProvider.System.GetTimestamp();

            await EndedBy(started.Gateway, how).WaitAsync(Patience, Cancelled);
            Assert.InRange(TimeProvider.System.GetElapsedTime(since), TimeSpan.Zero, TimeSpan.FromSeconds(5));
            await AssertCut(underWay);
            Assert.Equal("", await ReadToCut(half));
            await Task.Delay(TimeSpan.FromMilliseconds(200), Cancelled);

            var read = await ReadToCut(whole);

            Assert.StartsWith("HTTP/1.1 200 OK\r\n", read, StringComparison.Ordinal);
            Assert.Equal(document, read[(read.IndexOf("\r\n\r\n", StringComparison.Ordinal) + 4)..]);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.7; transcoding 10.2
    [Fact]
    public async Task Ends_at_its_stop_an_HTTP_1_1_connection_whose_client_reads_nothing_of_its_answer()
    {
        // * at its default pace it has hours to be taken
        var document = Enumerable.Repeat((byte)' ', 16 * 1_048_576).ToArray();
        var started = await Started((options) => { return options with { Document = document }; });
        using var stalled = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { ReceiveBufferSize = 1024 };

        try
        {
            await stalled.ConnectAsync(IPAddress.Loopback, started.Port, Cancelled);
            await stalled.SendAsync(Encoding.ASCII.GetBytes($"GET /openapi.json HTTP/1.1\r\nhost: 127.0.0.1:{started.Port}\r\n\r\n"), Cancelled);
            Assert.True(stalled.Poll(Patience, SelectMode.SelectRead));
            await Task.Delay(TimeSpan.FromMilliseconds(300), Cancelled);
            Assert.Equal(1, started.Gateway.UnderWayCount);
            await started.Gateway.Stop().WaitAsync(Patience, Cancelled);

            var since = TimeProvider.System.GetTimestamp();

            // * reading would free the socket: a write fails once its server let it go
            await Assert.ThrowsAnyAsync<SocketException>(async () =>
            {
                while (TimeProvider.System.GetElapsedTime(since) < TimeSpan.FromSeconds(4))
                {
                    await stalled.SendAsync("x"u8.ToArray(), Cancelled);
                    await Task.Delay(TimeSpan.FromMilliseconds(20), Cancelled);
                }
            });
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Refuses_a_second_start_while_its_first_binds_a_gateway_listens_once()
    {
        await using var service = await TranscodingService.Start();
        var (gateway, held) = HeldGatewayOf(service);
        var options = new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled };
        var starting = gateway.Start(options);

        await held.Binding.Task.WaitAsync(Patience, Cancelled);

        var twice = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return gateway.Start(options).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal("a gateway listens once", twice.Message);
        held.Bound.SetResult();

        var address = await starting.WaitAsync(Patience, Cancelled);
        using var client = new HttpClient();
        using var served = await client.GetAsync(new Uri($"http://127.0.0.1:{address.Port}/openapi.json"), Cancelled);

        Assert.Equal(HttpStatusCode.OK, served.StatusCode);
        Assert.Equal(1, held.Bindings);
        await gateway.DisposeAsync();
    }

    [Fact]
    public async Task Judges_a_start_s_disposal_then_its_address_then_whether_it_listens()
    {
        await using var service = await TranscodingService.Start();
        var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var options = new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled };
        var elsewhere = options with { Address = "example.test" };
        const string AddressRefusal = "a server listens on an IP address, or on localhost, both loopbacks, not \"example.test\" (Parameter 'Address')";

        await gateway.Start(options);

        // listening: its address judged first
        Assert.Equal(AddressRefusal, (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return gateway.Start(elsewhere);
        })).Message);
        Assert.Equal("a gateway listens once", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return gateway.Start(options);
        })).Message);
        await gateway.DisposeAsync();

        // disposed: its disposal judged first
        Assert.Equal("the gateway is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return gateway.Start(elsewhere);
        })).Message);
    }

    [Fact]
    public async Task Reads_a_body_whole_its_charge_given_back()
    {
        var fixture = await Started((options) => { return options with { MaximumBodyBytes = 16, BodyBytesBudget = 4, MinimumBodyBytesPerSecond = 240 }; });
        try
        {
            for (var index = 0; index < 2; index++)
            {
                var answered = await Exchanged(fixture.Port, OctetsOf(fixture.Port, new OwnCase(["POST /api/Transcoding/raw HTTP/1.1", "content-type: application/octet-stream", "transfer-encoding: chunked"], 200, "") { Body = "2\r\nab\r\n2\r\ncd\r\n0\r\n\r\n" }));
                Assert.Equal((200, "abcd"), (answered.Status, answered.Body));
            }
        }
        finally { await Stopped(fixture); }
    }


    [Fact]
    public async Task Refuses_a_body_past_its_bound_past_the_budget_behind_its_rate_or_failed()
    {
        foreach (var (maximum, budget, rate, status, refusal) in new[] { (3, 1024, 240, 413, "too-large"), (16, 3, 240, 503, "busy"), (16, 1024, 240, 408, "too-slow") })
        {
            var fixture = await Started((options) => { return options with { MaximumBodyBytes = maximum, BodyBytesBudget = budget, MinimumBodyBytesPerSecond = rate, BodyGracePeriod = TimeSpan.FromMilliseconds(50) }; });
            try
            {
                var slow = status == 408;
                var octets = OctetsOf(fixture.Port, new OwnCase(["POST /api/Transcoding/raw HTTP/1.1", "content-type: application/octet-stream", slow ? "content-length: 10" : "transfer-encoding: chunked"], status, "") { Body = slow ? "" : "2\r\nab\r\n2\r\ncd\r\n0\r\n\r\n" });
                if (slow) { octets = [.. octets, (byte)'a']; }
                var answered = await Exchanged(fixture.Port, octets);
                Assert.Equal((status, refusal), (answered.Status, answered.Fields.GetValueOrDefault("bead-refusal")));
                using var request = new HttpRequestMessage(HttpMethod.Post, "/api/Transcoding/raw") { Content = new ByteArrayContent("ab"u8.ToArray()) };
                request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                using var next = await fixture.Client.SendAsync(request, Cancelled);
                Assert.Equal(HttpStatusCode.OK, next.StatusCode);
                Assert.Equal("ab", await next.Content.ReadAsStringAsync(Cancelled));
            }
            finally { await Stopped(fixture); }
        }
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { BodyBytesBudget = 3 });
        var failed = PaceContext("answer", Cancelled);
        failed.Features.Get<IHttpRequestFeature>()!.RawTarget = "/api/Transcoding/raw";
        failed.Request.ContentType = "application/octet-stream";
        failed.Request.ContentLength = 4;
        using var broken = new FailedGatewayBody();
        failed.Request.Body = broken;
        using var failedResponse = new MemoryStream();
        failed.Response.Body = failedResponse;
        await gateway.Answer(failed).WaitAsync(Patience, Cancelled);
        Assert.Equal(1, broken.BytesRead);
        Assert.True(broken.HasFailed);
        Assert.Empty(service.Memory.ConnectionHandles);
        var whole = PaceContext("answer", Cancelled);
        whole.Features.Get<IHttpRequestFeature>()!.RawTarget = "/api/Transcoding/raw";
        whole.Request.ContentType = "application/octet-stream";
        whole.Request.ContentLength = 3;
        using var input = new MemoryStream("abc"u8.ToArray());
        using var output = new MemoryStream();
        whole.Request.Body = input;
        whole.Response.Body = output;
        await gateway.Answer(whole).WaitAsync(Patience, Cancelled);
        Assert.Equal(200, whole.Response.StatusCode);
        Assert.Equal("abc", Encoding.UTF8.GetString(output.ToArray()));
    }

    private sealed class FailedGatewayBody() : MemoryStream("abcd"u8.ToArray())
    {
        private bool _read;
        public int BytesRead { get; private set; }
        public bool HasFailed { get; private set; }

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (buffer.IsEmpty) { return base.ReadAsync(buffer, cancellationToken); }
            if (_read)
            {
                HasFailed = true;
                throw new IOException("the request body failed");
            }
            _read = true;
            var count = base.Read(buffer.Span[..1]);
            BytesRead += count;
            return ValueTask.FromResult(count);
        }
    }

    private sealed class HeldAfterOneByte() : MemoryStream("abcd"u8.ToArray())
    {
        private bool _read;
        public TaskCompletionSource Reading { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (buffer.IsEmpty) { return await base.ReadAsync(buffer, cancellationToken); }
            if (!_read)
            {
                _read = true;
                return await base.ReadAsync(buffer[..1], cancellationToken);
            }
            Reading.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            return 0;
        }
    }

    [Fact]
    public async Task Reads_a_held_body_past_its_grace_while_its_bytes_keep_its_rate_until_its_exchange_ends()
    {
        await using var service = await TranscodingService.Start();
        var clock = new FakeTimeProvider();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { MaximumBodyBytes = 16, BodyBytesBudget = 1024, MinimumBodyBytesPerSecond = 1, BodyGracePeriod = TimeSpan.FromMilliseconds(50), Clock = clock });
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        using var body = new HeldAfterOneByte();
        using var response = new MemoryStream();
        var context = PaceContext("answer", cancelling.Token);
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/api/Transcoding/raw";
        context.Request.ContentType = "application/octet-stream";
        context.Request.ContentLength = 4;
        context.Request.Body = body;
        context.Response.Body = response;
        var reported = ReportedBy(gateway);
        var serving = gateway.Answer(context);
        try
        {
            await body.Reading.Task.WaitAsync(Patience, Cancelled);
            clock.Advance(TimeSpan.FromMilliseconds(200));
            Assert.False(serving.IsCompleted);
            Assert.True(response.Length == 0, $"status {context.Response.StatusCode}: {Encoding.UTF8.GetString(response.ToArray())}; {string.Join(';', reported)}");
            Assert.Empty(service.Memory.ConnectionHandles);
            await cancelling.CancelAsync();
            await serving.WaitAsync(Patience, Cancelled);
            Assert.Empty(reported);
            // its exchange ended, never refused as too slow
            Assert.Equal((0L, StatusCodes.Status200OK), (response.Length, context.Response.StatusCode));
        }
        finally
        {
            await cancelling.CancelAsync();
            await serving.WaitAsync(Patience, Cancelled);
        }
    }


    [Fact]
    public async Task Answers_a_mounted_HEAD_that_asks_a_stream_with_an_ended_body_and_frees_its_place()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { MaximumConnectionsPerAddress = 1, Heartbeat = Timeout.InfiniteTimeSpan });
        static DefaultHttpContext Asking(string method, CancellationToken token)
        {
            var context = new DefaultHttpContext();
            context.Request.Method = method;
            context.Request.Protocol = "HTTP/1.1";
            context.Request.Host = new HostString("127.0.0.1");
            context.Request.Headers.Accept = "text/event-stream";
            context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/v1/watch";
            context.RequestAborted = token;
            return context;
        }
        var head = Asking("HEAD", Cancelled);
        using var headBody = new MemoryStream();
        head.Response.Body = headBody;
        await gateway.Answer(head).WaitAsync(Patience, Cancelled);
        Assert.Equal(200, head.Response.StatusCode);
        Assert.Equal("text/event-stream", head.Response.ContentType);
        Assert.Null(head.Response.ContentLength);
        Assert.Empty(headBody.ToArray());
        await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        using var body = new HeldResponseBody();
        var stream = Asking("GET", cancelling.Token);
        stream.Response.Body = body;
        var serving = gateway.Answer(stream);
        try
        {
            await body.Writing.Task.WaitAsync(Patience, Cancelled);
            Assert.Equal(200, stream.Response.StatusCode);
            Assert.Equal("text/event-stream", stream.Response.ContentType);
            Assert.Single(service.Memory.ConnectionHandles);
        }
        finally
        {
            body.Released.TrySetResult();
            await cancelling.CancelAsync();
            await serving.WaitAsync(Patience, Cancelled);
        }
        await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });
    }

    [Fact]
    public async Task Answers_a_refused_HEAD_subscription_with_an_empty_problem_response_and_frees_its_place()
    {
        await using var memory = new MemoryTransportServer();
        await memory.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(memory, null) with
        {
            Heartbeat = Timeout.InfiniteTimeSpan,
            MaximumExchanges = 1,
            MaximumConnectionsPerAddress = 1,
        });
        var reported = ReportedBy(gateway);
        var requests = 0;
        memory.Message += (message, connectionHandle) =>
        {
            var envelope = EnvelopeCodec.ReadEnvelope(message.Bytes.Span, new EnvelopeReadOptions { Side = RouterSide.Server });
            if (envelope?.Header is RequestHeader header)
            {
                Interlocked.Increment(ref requests);
                var failure = new Envelope { Header = new FailureHeader { CallId = header.CallId }, Failure = Failure.OfProtocol(ProtocolCode.SessionRequired) };
                _ = memory.Send(new TransportMessage(EnvelopeCodec.WriteEnvelope(failure), false), connectionHandle);
            }
        };
        var address = await gateway.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled });
        using var client = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{address.Port}") };
        const string Problem = "{\"code\":32,\"scope\":\"protocol\",\"status\":401,\"title\":\"SESSION_REQUIRED\",\"type\":\"tag:francisdesjardins.ca,2026:bead/SESSION_REQUIRED\"}";

        foreach (var method in new[] { HttpMethod.Head, HttpMethod.Head, HttpMethod.Get })
        {
            using var request = new HttpRequestMessage(method, "/v1/watch");
            request.Headers.Accept.ParseAdd("text/event-stream");
            using var answered = await client.SendAsync(request, Cancelled);
            Assert.Equal(HttpStatusCode.Unauthorized, answered.StatusCode);
            Assert.Equal("application/problem+json", answered.Content.Headers.ContentType?.MediaType);
            Assert.False(answered.Headers.Contains("bead-refusal"));
            Assert.Equal(Encoding.UTF8.GetByteCount(Problem), answered.Content.Headers.ContentLength);
            Assert.Equal(method == HttpMethod.Head ? "" : Problem, await answered.Content.ReadAsStringAsync(Cancelled));
        }
        Assert.Equal(3, requests);
        Assert.Empty(reported);
        await Until(() => { return memory.ConnectionHandles.Count == 0; });
    }


    [Fact]
    public async Task Drops_on_its_own_listener_a_response_its_reader_stalls_past_its_deadline_reported()
    {
        var document = Enumerable.Repeat((byte)' ', 16 * 1_048_576).ToArray();
        var fixture = await Started((options) => { return options with { Document = document, MinimumSendBytesPerSecond = 100_000_000, SendGracePeriod = TimeSpan.FromMilliseconds(1) }; });
        var reported = ReportedBy(fixture.Gateway);
        using var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { ReceiveBufferSize = 1024 };
        try
        {
            await socket.ConnectAsync(IPAddress.Loopback, fixture.Port, Cancelled);
            await socket.SendAsync(Encoding.ASCII.GetBytes($"GET /openapi.json HTTP/1.1\r\nhost: 127.0.0.1:{fixture.Port}\r\n\r\n"), Cancelled);
            await Until(() => { lock (reported) { return reported.Count != 0; } });
            Assert.Equal(["the response is dropped: minimumSendBytesPerSecond 100000000 after sendGracePeriod 1ms"], reported);
            var received = 0;
            var buffer = new byte[65536];
            try
            {
                for (; ; )
                {
                    var count = await socket.ReceiveAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
                    if (count == 0) { break; }
                    received += count;
                }
            }
            catch (SocketException) { }
            Assert.True(received < document.Length, $"{received} bytes of {document.Length}");
        }
        finally { await Stopped(fixture); }
    }

    private const string Origin = "https://app.example";

    [Fact]
    public async Task Refuses_lowercase_methods_on_a_route_and_the_document_405_method_refused()
    {
        var started = await Started();
        var drawn = 0;

        started.Service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };

        try
        {
            foreach (var (method, path, allow) in new[]
            {
                ("get", "/v1/books/2", "GET, HEAD"),
                ("head", "/v1/books/2", "GET, HEAD"),
                ("post", "/api/Transcoding/echo", "POST"),
                ("options", "/v1/books/2", "GET, HEAD"),
                ("get", "/openapi.json", "GET, HEAD"),
                ("head", "/openapi.json", "GET, HEAD"),
                ("options", "/openapi.json", "GET, HEAD"),
            })
            {
                var answered = await Exchanged(started.Port, OctetsOf(started.Port, new OwnCase(
                    [$"{method} {path} HTTP/1.1", $"origin: {Origin}", "access-control-request-method: GET"], 405, "")));

                Assert.Equal((405, "method-refused"), (answered.Status, answered.Fields.GetValueOrDefault("bead-refusal")));
                Assert.Equal(allow, answered.Fields.GetValueOrDefault("allow"));
                Assert.Equal(Origin, answered.Fields.GetValueOrDefault("access-control-allow-origin"));
                Assert.False(answered.Fields.ContainsKey("access-control-allow-methods"));
                using var problem = JsonDocument.Parse(answered.Body);

                Assert.Equal(405, problem.RootElement.GetProperty("status").GetInt32());
                Assert.Equal("Method Not Allowed", problem.RootElement.GetProperty("title").GetString());
            }
            Assert.Equal(0, Volatile.Read(ref drawn));
        }
        finally
        {
            await Stopped(started);
        }
    }

    // transcoding 2.3
    [Fact]
    public async Task Serves_a_mounted_route_without_a_remote_endpoint()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var peers = new List<(string Address, int Port)>();
        var reported = ReportedBy(gateway);
        service.Memory.Connection += (_) =>
        {
            foreach (var peer in service.Memory.Clients)
            {
                peers.Add((peer.Address, peer.Port));
            }
        };
        var context = new DefaultHttpContext();
        context.Request.Method = "GET";
        context.Request.Protocol = "HTTP/1.1";
        context.Request.Path = "/v1/books/2";
        context.Request.Host = new HostString("127.0.0.1");
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/v1/books/2";
        Assert.Null(context.Connection.RemoteIpAddress);
        using var body = new MemoryStream();
        context.Response.Body = body;

        await gateway.Answer(context).WaitAsync(Patience, Cancelled);

        Assert.Equal(StatusCodes.Status200OK, context.Response.StatusCode);
        Assert.Equal("application/json", context.Response.ContentType);
        Assert.Equal("{\"name\":\"2\",\"title\":\"A tale\"}", Encoding.UTF8.GetString(body.ToArray()));
        Assert.Equal([("local", 0)], peers);
        await Until(() => { return service.Memory.Clients.Count == 0; });
        Assert.Empty(reported);
    }

    [Fact]
    public async Task Hands_each_exchange_s_client_address_and_socket_port_to_its_transport_after_its_proxy_policy()
    {
        foreach (var (address, trustedProxies, unnamedProxies) in new (string, string[], int)[]
        {
            ("127.0.0.1", [], 0),
            ("203.0.113.9", ["127.0.0.1"], 0),
            ("203.0.113.9", [], 1),
        })
        {
            await using var service = await TranscodingService.Start();
            await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with
            {
                TrustedProxies = trustedProxies,
                UnnamedProxies = unnamedProxies,
            });
            var peers = new List<(string Address, int Port)>();

            service.Memory.Connection += (_) =>
            {
                foreach (var peer in service.Memory.Clients)
                {
                    peers.Add((peer.Address, peer.Port));
                }
            };

            var context = new DefaultHttpContext();

            context.Connection.RemoteIpAddress = IPAddress.Loopback;
            context.Connection.RemotePort = 43210;
            context.Request.Method = "GET";
            context.Request.Protocol = "HTTP/1.1";
            context.Request.Host = new HostString("127.0.0.1");
            context.Request.Headers["x-forwarded-for"] = "203.0.113.9:54321";
            context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/v1/books/2";
            using var body = new MemoryStream();

            context.Response.Body = body;
            await gateway.Answer(context).WaitAsync(Patience, Cancelled);

            // * a forwarded port never replaces the exchange's socket port.
            Assert.Equal(StatusCodes.Status200OK, context.Response.StatusCode);
            Assert.Equal("{\"name\":\"2\",\"title\":\"A tale\"}", Encoding.UTF8.GetString(body.ToArray()));
            Assert.Equal([(address, 43210)], peers);
            await Until(() => { return service.Memory.Clients.Count == 0; });
        }
    }

    [Fact]
    public async Task Answers_a_call_whose_peer_closes_before_its_result_with_502_and_releases_its_place()
    {
        await using var memory = new MemoryTransportServer();
        await memory.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(memory, null) with
        {
            MaximumExchanges = 1,
        });
        var reported = ReportedBy(gateway);
        var requests = 0;

        memory.Message += (message, connectionHandle) =>
        {
            var envelope = EnvelopeCodec.ReadEnvelope(message.Bytes.Span, new EnvelopeReadOptions { Side = RouterSide.Server });

            if (envelope?.Header is RequestHeader)
            {
                Interlocked.Increment(ref requests);
                _ = memory.CloseConnection(connectionHandle);
            }
        };
        var address = await gateway.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled });
        using var client = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{address.Port}") };

        for (var index = 0; index < 2; index++)
        {
            using var request = Json("/api/Transcoding/echo", "{}");
            using var answered = await client.SendAsync(request, Cancelled);

            Assert.Equal(HttpStatusCode.BadGateway, answered.StatusCode);
            Assert.Equal("application/problem+json", answered.Content.Headers.ContentType?.MediaType);
            Assert.Equal("{\"detail\":\"the connection closed\",\"status\":502,\"title\":\"Bad Gateway\",\"type\":\"about:blank\"}", await answered.Content.ReadAsStringAsync(Cancelled));
            Assert.False(answered.Headers.Contains("bead-refusal"));
            await Until(() => { return memory.ConnectionHandles.Count == 0; });
        }

        Assert.Equal(2, requests);
        Assert.Equal(2, reported.Count);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Fails_as_closed_a_stream_whose_connection_closes_between_its_registration_and_its_call(bool isLeft)
    {
        await using var memory = new MemoryTransportServer();
        await memory.Start();
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var connectionHandle = "";
        var steps = new Steps
        {
            Ahead = async () =>
            {
                if (isLeft)
                {
                    await cancelling.CancelAsync();
                }
                else
                {
                    await memory.CloseConnection(connectionHandle);
                    // its client is told in a turn of its own, which nothing here hears
                    await Task.Delay(TimeSpan.FromMilliseconds(50), CancellationToken.None);
                }
            },
        };

        // ! the step armed is the registration's end, unless it ended before it was awaited: the request then
        // goes, and its server closes on it
        memory.Connection += (handle) =>
        {
            connectionHandle = handle;
        };
        memory.Message += (message, handle) =>
        {
            _ = memory.CloseConnection(handle);
        };
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(memory, null) with { Clock = new HeartbeatClock(steps.Arm) });
        var reported = ReportedBy(gateway);
        var context = PaceContext("event", cancelling.Token);
        using var body = new MemoryStream();

        context.Response.Body = body;
        await Task.Run(() =>
        {
            SynchronizationContext.SetSynchronizationContext(steps);

            return gateway.Answer(context);
        }, Cancelled).WaitAsync(Patience, Cancelled);

        Assert.Equal(["the connection closed before the answer"], reported);

        if (!isLeft)
        {
            Assert.Equal(StatusCodes.Status502BadGateway, context.Response.StatusCode);
            Assert.Equal("{\"detail\":\"the connection closed\",\"status\":502,\"title\":\"Bad Gateway\",\"type\":\"about:blank\"}", Encoding.UTF8.GetString(body.ToArray()));
        }
    }

    // each step of an exchange on the thread pool, what is given run ahead of the first once armed
    private sealed class Steps : SynchronizationContext
    {
        private int _armed;

        public required Func<Task> Ahead { get; init; }

        public void Arm()
        {
            Volatile.Write(ref _armed, 1);
        }

        public override void Post(SendOrPostCallback d, object? state)
        {
            _ = Task.Run(async () =>
            {
                if (Interlocked.Exchange(ref _armed, 0) == 1)
                {
                    await Ahead();
                }

                SetSynchronizationContext(this);
                d(state);
            });
        }
    }

    // tells the timer of a stream's heartbeat, made unarmed as the stream begins, right ahead of its registration
    private sealed class HeartbeatClock(Action made) : TimeProvider
    {
        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            if (dueTime == Timeout.InfiniteTimeSpan)
            {
                made();
            }

            return base.CreateTimer(callback, state, dueTime, period);
        }
    }

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    // the problem of a call that needs a session and presented no credential
    private const string NoCredential = "{\"code\":32,\"detail\":\"the call runs in no session\",\"scope\":\"protocol\",\"status\":401,\"title\":\"SESSION_REQUIRED\",\"type\":\"tag:francisdesjardins.ca,2026:bead/SESSION_REQUIRED\"}";

    // what a server that stops reading takes at most of what one socket pipelines: its platform's
    // buffers and the loopback's are far below it
    private const long MostTaken = 64L * 1024 * 1024;

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    // a gateway of the service on a free port, built of the file's defaults and the changes given,
    // and a client of it
    private static async Task<Fixture> Started(Func<HttpGatewayOptions, HttpGatewayOptions>? change = null)
    {
        var service = await TranscodingService.Start();
        var options = Exchanges.OptionsOf(service.Memory, null);
        var gateway = new HttpGateway(change is null ? options : change(options));
        var address = await gateway.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled });
        var client = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{address.Port}") };

        return new Fixture(service, gateway, client, address.Port);
    }

    // a gateway of the service whose starts bind only once the test lets them: each start tells it
    // binds, then waits
    private static (HttpGateway Gateway, HeldBinding Held) HeldGatewayOf(TranscodingService service)
    {
        var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var held = new HeldBinding();

        gateway.Binding = () =>
        {
            held.Bindings += 1;
            held.Binding.TrySetResult();

            return held.Bound.Task;
        };

        return (gateway, held);
    }

    // three exchanges under way at a gateway, each on a socket of its own: a call that waits, a stream
    // with one event sent, and a request whose body has one byte to come, its 100 read
    private static async Task<UnderWay> UnderWayOn(int port, (HttpGateway Gateway, TranscodingService Service) of)
    {
        byte[] Asked((string Path, string Field, string Body) asked)
        {
            return Encoding.ASCII.GetBytes($"POST /api/Transcoding/{asked.Path} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\ncontent-type: application/json\r\ncontent-length: 2\r\n{asked.Field}\r\n{asked.Body}");
        }

        var call = await Opened(port, Asked(("hang", "", "{}")));
        var stream = await Opened(port, Asked(("watch", "accept: text/event-stream\r\n", "{}")));
        var late = await Opened(port, Asked(("echo", "expect: 100-continue\r\n", "")));

        await ReadUntil(stream, "event: result\nid: 1\n");
        await ReadUntil(late, "HTTP/1.1 100 Continue\r\n\r\n");
        await late.SendAsync("{"u8.ToArray(), Cancelled);
        await Until(() => { return of.Service.Hanging == 1 && of.Gateway.UnderWayCount == 3; });

        return new UnderWay(call, stream, late);
    }

    private static Task EndedBy(HttpGateway gateway, string how)
    {
        return how == "stop" ? gateway.Stop() : gateway.DisposeAsync().AsTask();
    }

    // each exchange of UnderWayOn ended unanswered, its connection closed: no last chunk of the
    // stream's, and no event of a failure
    private static async Task AssertCut(UnderWay underWay)
    {
        Assert.Equal("", await ReadToCut(underWay.Call));
        Assert.Equal("", await ReadToCut(underWay.Late));

        var stream = await ReadToCut(underWay.Stream);

        Assert.DoesNotContain("event: failure", stream, StringComparison.Ordinal);
        Assert.False(stream.EndsWith("0\r\n\r\n", StringComparison.Ordinal), stream);
    }

    // a connection to the port refused
    private static async Task AssertNoneListens(int port)
    {
        using var tcp = new TcpClient();

        await Assert.ThrowsAnyAsync<SocketException>(() =>
        {
            return tcp.ConnectAsync(IPAddress.Loopback, port, Cancelled).AsTask();
        });
    }

    // what a socket still brings, to its close or its reset
    private static async Task<string> ReadToCut(Socket socket)
    {
        var came = new List<byte>();
        var buffer = new byte[4_096];

        try
        {
            while (await socket.ReceiveAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled) is > 0 and var count)
            {
                came.AddRange(buffer.AsSpan(0, count));
            }
        }
        catch (SocketException)
        {
            // reset
        }

        return Encoding.UTF8.GetString([.. came]);
    }

    // the code an HTTP/2 stream was reset with, as its client's failure tells it
    private static long? ResetOf(Exception failure)
    {
        for (var reason = failure; reason is not null; reason = reason.InnerException)
        {
            if (reason is HttpProtocolException reset)
            {
                return reset.ErrorCode;
            }
        }

        return null;
    }

    private static async Task Stopped(Fixture started)
    {
        started.Client.Dispose();
        await started.Gateway.DisposeAsync();
        await started.Service.DisposeAsync();
    }

    private static HttpRequestMessage Json(string path, string body)
    {
        return new HttpRequestMessage(HttpMethod.Post, path) { Content = new StringContent(body, Encoding.UTF8, new MediaTypeHeaderValue("application/json")) };
    }

    // the messages of every error the gateway reports, as it reports them
    private static List<string> ReportedBy(HttpGateway gateway)
    {
        var reported = new List<string>();

        gateway.Error += (reason) =>
        {
            lock (reported)
            {
                reported.Add(reason.Message);
            }
        };

        return reported;
    }

    private static async Task Until(Func<bool> condition)
    {
        var since = TimeProvider.System.GetTimestamp();

        while (!condition())
        {
            if (TimeProvider.System.GetElapsedTime(since) > Patience)
            {
                throw new TimeoutException("what the test waits on never came");
            }

            await Task.Delay(TimeSpan.FromMilliseconds(5), TimeProvider.System, Cancelled);
        }
    }

    [Fact]
    public async Task Draws_one_Bead_connection_per_exchange_and_closes_it_as_its_response_ends()
    {
        var started = await Started();
        var drawn = new List<string>();
        var closed = new List<string>();

        started.Service.Memory.Connection += (handle) =>
        {
            lock (drawn)
            {
                drawn.Add(handle);
            }
        };
        started.Service.Memory.Close += (_, handle) =>
        {
            lock (closed)
            {
                closed.Add(handle);
            }
        };

        try
        {
            var bodies = await Task.WhenAll(Enumerable.Range(1, 2).Select(async (value) =>
            {
                using var answered = await started.Client.SendAsync(Json("/api/Transcoding/echo", $"{{\"anInt32\":{value}}}"), Cancelled);

                return await answered.Content.ReadAsStringAsync(Cancelled);
            }));

            Assert.Equal(["{\"anInt32\":1}", "{\"anInt32\":2}"], bodies.Order(StringComparer.Ordinal));
            await Until(() =>
            {
                lock (closed)
                {
                    return closed.Count == 2;
                }
            });

            // * two exchanges, two connections, each of its caller's address, each closed
            Assert.Equal(2, drawn.Count);
            Assert.Equal(2, drawn.Distinct().Count());
            Assert.All(drawn, (handle) =>
            {
                Assert.StartsWith("type=MEMORY;ip=127.0.0.1;", handle, StringComparison.Ordinal);
            });
            Assert.Equal(drawn.Order(StringComparer.Ordinal), closed.Order(StringComparer.Ordinal));

            // a refusal of its own, or a body its reading refuses, draws none
            using var unread = await started.Client.SendAsync(Json("/api/Transcoding/echo", "{\"nope\":1}"), Cancelled);
            using var unknown = await started.Client.GetAsync(new Uri("/nope", UriKind.Relative), Cancelled);

            Assert.Equal((HttpStatusCode.BadRequest, HttpStatusCode.NotFound), (unread.StatusCode, unknown.StatusCode));
            Assert.Equal(2, drawn.Count);
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Gives_each_exchange_s_client_the_router_limits_it_is_given()
    {
        var limited = await Started((options) =>
        {
            return options with { Limits = new RouterLimits { MaximumPayloadBytes = 16 } };
        });
        var unlimited = await Started();
        var past = $"{{\"aString\":\"{new string('a', 40)}\"}}";

        try
        {
            // a request within its client's bound goes
            using var within = await limited.Client.SendAsync(Json("/api/Transcoding/echo", "{\"aString\":\"a\"}"), Cancelled);

            Assert.Equal((HttpStatusCode.OK, "{\"aString\":\"a\"}"), (within.StatusCode, await within.Content.ReadAsStringAsync(Cancelled)));

            // * one past it refused by its exchange's own client before it goes, each exchange alike
            for (var count = 1; count <= 2; count += 1)
            {
                using var refused = await limited.Client.SendAsync(Json("/api/Transcoding/echo", past), Cancelled);
                using var problem = JsonDocument.Parse(await refused.Content.ReadAsStringAsync(Cancelled));

                Assert.Equal(HttpStatusCode.RequestEntityTooLarge, refused.StatusCode);
                Assert.Equal(
                    (34, "PAYLOAD_TOO_LARGE", "a payload is 16 bytes at most, not 42"),
                    (problem.RootElement.GetProperty("code").GetInt32(), problem.RootElement.GetProperty("title").GetString(), problem.RootElement.GetProperty("detail").GetString()));
            }

            // a gateway given none holds by the defaults
            using var echoed = await unlimited.Client.SendAsync(Json("/api/Transcoding/echo", past), Cancelled);

            Assert.Equal((HttpStatusCode.OK, past), (echoed.StatusCode, await echoed.Content.ReadAsStringAsync(Cancelled)));
        }
        finally
        {
            await Stopped(limited);
            await Stopped(unlimited);
        }
    }

    [Fact]
    public async Task Presents_the_Authorization_field_ELSEWHERE_or_as_a_JWT_under_bearer_jwt()
    {
        var elsewhere = await Started();
        var jwt = await Started((options) =>
        {
            return options with { Authorization = GatewayAuthorization.BearerJwt };
        });

        static HttpRequestMessage WhoAmI(string? authorization)
        {
            var request = Json("/api/Transcoding/whoAmI", "{}");

            if (authorization is not null)
            {
                request.Headers.TryAddWithoutValidation("authorization", authorization);
            }

            return request;
        }

        try
        {
            using var who = await elsewhere.Client.SendAsync(WhoAmI(" Bearer good "), Cancelled);

            Assert.Equal((HttpStatusCode.OK, "{\"session\":\"ada\"}"), (who.StatusCode, await who.Content.ReadAsStringAsync(Cancelled)));

            using var none = await elsewhere.Client.SendAsync(WhoAmI(null), Cancelled);
            using var bad = await elsewhere.Client.SendAsync(WhoAmI("Bearer bad"), Cancelled);

            Assert.Equal((HttpStatusCode.Unauthorized, "Bearer"), (none.StatusCode, none.Headers.WwwAuthenticate.ToString()));
            Assert.Equal((HttpStatusCode.Unauthorized, "Bearer error=\"invalid_token\""), (bad.StatusCode, bad.Headers.WwwAuthenticate.ToString()));

            // under bearer-jwt, a token presented as a JWT, which a server with no JWT verifier refuses
            var reported = ReportedBy(jwt.Gateway);
            using var unsupported = await jwt.Client.SendAsync(WhoAmI("bearer a.b.c"), Cancelled);

            Assert.Equal(HttpStatusCode.InternalServerError, unsupported.StatusCode);

            using (var problem = JsonDocument.Parse(await unsupported.Content.ReadAsStringAsync(Cancelled)))
            {
                Assert.Equal((36, "CREDENTIAL_UNSUPPORTED"), (problem.RootElement.GetProperty("code").GetInt32(), problem.RootElement.GetProperty("title").GetString()));
            }

            Assert.StartsWith("the server takes none of the scheme this gateway presents: ", Assert.Single(reported), StringComparison.Ordinal);

            // another auth-scheme presents none: the challenge alone, and the problem of no credential
            using var scheme = await jwt.Client.SendAsync(WhoAmI("Basic YTpi"), Cancelled);

            Assert.Equal((HttpStatusCode.Unauthorized, "Bearer"), (scheme.StatusCode, scheme.Headers.WwwAuthenticate.ToString()));
            Assert.Equal(NoCredential, await scheme.Content.ReadAsStringAsync(Cancelled));

            // a token its request's block holds, 1,004 bytes, and one past it
            using var held = await jwt.Client.SendAsync(WhoAmI($"Bearer {new string('a', 1_004)}"), Cancelled);
            using var past = await jwt.Client.SendAsync(WhoAmI($"Bearer {new string('a', 1_005)}"), Cancelled);

            Assert.Equal((HttpStatusCode.InternalServerError, HttpStatusCode.RequestHeaderFieldsTooLarge), (held.StatusCode, past.StatusCode));
        }
        finally
        {
            await Stopped(elsewhere);
            await Stopped(jwt);
        }
    }

    // transcoding 10.1.9; RFC 9110 §11.4: `auth-scheme [ 1*SP ( token68 / #auth-param ) ]`; RFC 6750 §3.1
    [Fact]
    public async Task Refuses_400_Bearer_followed_by_neither_a_space_nor_its_end_under_bearer_jwt_before_its_body_with_invalid_request()
    {
        const string Words = "Bearer followed by neither a space nor the field's end";
        var jwt = await Started((options) =>
        {
            return options with { Authorization = GatewayAuthorization.BearerJwt };
        });
        var realm = await Started((options) =>
        {
            return options with { Authorization = GatewayAuthorization.BearerJwt, Challenge = "Bearer realm=\"bead\"" };
        });
        var elsewhere = await Started();

        try
        {
            // a tab, or any character but a space, right after Bearer
            foreach (var authorization in new[] { "Bearer\ta.b.c", "Bearer/abc", "Bearer,abc" })
            {
                var (status, fields, body) = await WhoAmIOver(jwt.Port, [$"authorization: {authorization}"]);

                Assert.Equal((400, "malformed", "Bearer error=\"invalid_request\""), (status, fields.GetValueOrDefault("bead-refusal"), fields.GetValueOrDefault("www-authenticate")));
                Assert.Equal(Words, DetailOf(body));
            }

            // * before its body: a length declared and one byte of it sent, answered at once
            using (var socket = await Opened(jwt.Port, Encoding.ASCII.GetBytes($"POST /api/Transcoding/echo HTTP/1.1\r\nhost: 127.0.0.1:{jwt.Port}\r\ncontent-type: application/json\r\nauthorization: Bearer/abc\r\ncontent-length: 100000\r\n\r\n{{")))
            {
                var since = TimeProvider.System.GetTimestamp();
                var came = await ReadUntil(socket, "}");
                var within = TimeProvider.System.GetElapsedTime(since);

                Assert.StartsWith("HTTP/1.1 400 ", came, StringComparison.Ordinal);
                Assert.Contains(Words, came, StringComparison.Ordinal);
                Assert.True(within < TimeSpan.FromSeconds(1), $"answered in {within.TotalMilliseconds} ms");
            }

            // two authorization fields: with the challenge under bearer-jwt, with none under elsewhere
            string[] twice = ["authorization: Bearer good", "authorization: Bearer good"];
            var underJwt = await WhoAmIOver(jwt.Port, twice);
            var underElsewhere = await WhoAmIOver(elsewhere.Port, twice);

            Assert.Equal((400, "malformed", "Bearer error=\"invalid_request\""), (underJwt.Status, underJwt.Fields.GetValueOrDefault("bead-refusal"), underJwt.Fields.GetValueOrDefault("www-authenticate")));
            Assert.Equal((400, "malformed", null), (underElsewhere.Status, underElsewhere.Fields.GetValueOrDefault("bead-refusal"), underElsewhere.Fields.GetValueOrDefault("www-authenticate")));

            // its error after a challenge that holds parameters, after `, `
            var underRealm = await WhoAmIOver(realm.Port, ["authorization: Bearer\ta.b.c"]);

            Assert.Equal((400, "Bearer realm=\"bead\", error=\"invalid_request\""), (underRealm.Status, underRealm.Fields.GetValueOrDefault("www-authenticate")));

            // after Bearer's spaces, its token as it stands, a tab first among it, which a server
            // with no JWT verifier refuses
            foreach (var authorization in new[] { "Bearer \ta.b.c", "Bearer  a.b.c" })
            {
                var (status, _, body) = await WhoAmIOver(jwt.Port, [$"authorization: {authorization}"]);

                using var problem = JsonDocument.Parse(body);

                Assert.Equal((500, 36), (status, problem.RootElement.GetProperty("code").GetInt32()));
            }
        }
        finally
        {
            await Stopped(jwt);
            await Stopped(realm);
            await Stopped(elsewhere);
        }
    }

    // transcoding 2.4.2; RFC 6750 §3.1: a request that attempted no Bearer credential
    [Fact]
    public async Task Presents_no_credential_under_bearer_jwt_for_another_auth_scheme_or_Bearer_alone_so_a_procedure_that_needs_none_runs()
    {
        var jwt = await Started((options) =>
        {
            return options with { Authorization = GatewayAuthorization.BearerJwt };
        });

        try
        {
            foreach (var authorization in new[] { "Basic YTpi", "Basic\tYTpi", "Bearerabc", "Bearer.abc", "=abc", "Bearer", "Bearer   " })
            {
                var echoed = await Over(jwt.Port, ("/api/Transcoding/echo", [$"authorization: {authorization}"]));
                var (status, fields, body) = await WhoAmIOver(jwt.Port, [$"authorization: {authorization}"]);

                Assert.Equal((200, "{}"), (echoed.Status, echoed.Body));
                Assert.Equal((401, "Bearer", NoCredential), (status, fields.GetValueOrDefault("www-authenticate"), body));
            }
        }
        finally
        {
            await Stopped(jwt);
        }
    }

    // transcoding 7.6.8; RFC 6750 §3.1
    [Fact]
    public async Task Tells_invalid_token_only_to_a_credential_of_the_auth_scheme_its_challenge_names()
    {
        var elsewhere = await Started();
        var realm = await Started((options) =>
        {
            return options with { Challenge = "Bearer realm=\"bead\"" };
        });

        try
        {
            foreach (var (started, authorization, challenge) in new (Fixture Started, string Authorization, string Challenge)[]
            {
                (elsewhere, "Bearer bad", "Bearer error=\"invalid_token\""),
                (elsewhere, "bearer bad", "Bearer error=\"invalid_token\""),
                (elsewhere, "Basic YTpi", "Bearer"),
                (elsewhere, "Bearerabc", "Bearer"),
                (realm, "Basic YTpi", "Bearer realm=\"bead\""),
                (realm, "Bearer bad", "Bearer realm=\"bead\", error=\"invalid_token\""),
            })
            {
                var (status, fields, _) = await WhoAmIOver(started.Port, [$"authorization: {authorization}"]);

                Assert.Equal((401, challenge), (status, fields.GetValueOrDefault("www-authenticate")));
            }
        }
        finally
        {
            await Stopped(elsewhere);
            await Stopped(realm);
        }
    }

    [Fact]
    public async Task Refuses_a_request_with_no_Origin_from_a_page_of_another_site_and_a_navigation_to_an_unmarked_get_rule()
    {
        var started = await Started();

        static HttpRequestMessage Fetched(string path, (string? Site, string? Mode, string? Origin) metadata)
        {
            var request = new HttpRequestMessage(HttpMethod.Get, path);

            foreach (var (name, value) in new[] { ("sec-fetch-site", metadata.Site), ("sec-fetch-mode", metadata.Mode), ("origin", metadata.Origin) })
            {
                if (value is not null)
                {
                    request.Headers.TryAddWithoutValidation(name, value);
                }
            }

            return request;
        }

        try
        {
            // a navigation to what reads alone: the document, and a GET on a method marked NO_SIDE_EFFECTS
            using var document = await started.Client.SendAsync(Fetched("/openapi.json", ("cross-site", "navigate", null)), Cancelled);
            using var marked = await started.Client.SendAsync(Fetched("/v1/books/2", ("cross-site", "navigate", null)), Cancelled);

            Assert.Equal((HttpStatusCode.OK, HttpStatusCode.OK), (document.StatusCode, marked.StatusCode));

            // * an <img> of another site: no Origin, refused; a navigation to a get rule of a method
            // not marked NO_SIDE_EFFECTS: refused
            foreach (var (path, site, mode) in new[]
            {
                ("/v1/books/2", "cross-site", "no-cors"),
                ("/v1/shelves/s/books", "cross-site", "navigate"),
                ("/v1/shelves/s/books", "same-site", "navigate"),
                ("/v1/operations", "same-site", "navigate"),
            })
            {
                using var refused = await started.Client.SendAsync(Fetched(path, (site, mode, null)), Cancelled);

                Assert.Equal((HttpStatusCode.Forbidden, "origin-refused"), (refused.StatusCode, refused.Headers.GetValues("bead-refusal").Single()));
            }

            // its own origin's, and one from no browser, taken; an origin shown is judged by its own gate
            using var own = await started.Client.SendAsync(Fetched("/v1/shelves/s/books", ("same-origin", "no-cors", null)), Cancelled);
            using var browserless = await started.Client.SendAsync(Fetched("/v1/shelves/s/books", (null, null, null)), Cancelled);
            using var shown = await started.Client.SendAsync(Fetched("/v1/shelves/s/books", ("cross-site", "no-cors", Origin)), Cancelled);

            Assert.Equal((HttpStatusCode.OK, HttpStatusCode.OK, HttpStatusCode.OK), (own.StatusCode, browserless.StatusCode, shown.StatusCode));
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Refuses_a_HEAD_navigation_and_one_an_object_or_an_embed_makes_from_another_site_to_a_route_and_to_the_document()
    {
        var started = await Started();

        static HttpRequestMessage Navigated(HttpMethod method, (string Path, string? Destination) to)
        {
            var request = new HttpRequestMessage(method, to.Path);

            request.Headers.TryAddWithoutValidation("sec-fetch-site", "cross-site");
            request.Headers.TryAddWithoutValidation("sec-fetch-mode", "navigate");

            if (to.Destination is { } destination)
            {
                request.Headers.TryAddWithoutValidation("sec-fetch-dest", destination);
            }

            return request;
        }

        try
        {
            // a GET of a method marked NO_SIDE_EFFECTS, and the document
            foreach (var path in new[] { "/v1/books/2", "/openapi.json" })
            {
                // * a GET a page or a frame navigates to, taken, as web.dev's resource isolation policy takes one
                foreach (var destination in new[] { null, "document", "iframe" })
                {
                    using var taken = await started.Client.SendAsync(Navigated(HttpMethod.Get, (path, destination)), Cancelled);

                    Assert.Equal((path, destination, HttpStatusCode.OK), (path, destination, taken.StatusCode));
                }

                // a HEAD navigation, and a GET an object or an embed makes, refused
                foreach (var (method, destination) in new[] { (HttpMethod.Head, (string?)null), (HttpMethod.Head, "document"), (HttpMethod.Get, "object"), (HttpMethod.Get, "embed") })
                {
                    using var refused = await started.Client.SendAsync(Navigated(method, (path, destination)), Cancelled);

                    Assert.Equal(
                        (path, method, destination, HttpStatusCode.Forbidden, "origin-refused"),
                        (path, method, destination, refused.StatusCode, refused.Headers.GetValues("bead-refusal").Single()));
                }

                // a HEAD from no page of another site, taken
                using var own = await started.Client.SendAsync(new HttpRequestMessage(HttpMethod.Head, path), Cancelled);

                Assert.Equal((path, HttpStatusCode.OK), (path, own.StatusCode));
            }
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Answers_a_stream_s_request_that_carries_Last_Event_ID_with_204_and_no_call()
    {
        var started = await Started();
        var drawn = 0;

        started.Service.Memory.Connection += (_) =>
        {
            Interlocked.Increment(ref drawn);
        };

        try
        {
            var reconnection = Json("/api/Transcoding/ticks", "{\"from\":2}");

            reconnection.Headers.Accept.ParseAdd("text/event-stream");
            reconnection.Headers.TryAddWithoutValidation("last-event-id", "3");

            using var answered = await started.Client.SendAsync(reconnection, Cancelled);

            Assert.Equal(HttpStatusCode.NoContent, answered.StatusCode);
            Assert.Empty(await answered.Content.ReadAsByteArrayAsync(Cancelled));
            Assert.Null(answered.Content.Headers.ContentType);
            Assert.Equal(0, Volatile.Read(ref drawn));

            // the same request, no stream asked: a call, which subscribes nothing
            var call = Json("/api/Transcoding/ticks", "{\"from\":2}");

            call.Headers.TryAddWithoutValidation("last-event-id", "3");

            using var result = await started.Client.SendAsync(call, Cancelled);

            Assert.Equal((HttpStatusCode.OK, "{\"ticks\":2}"), (result.StatusCode, await result.Content.ReadAsStringAsync(Cancelled)));
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Answers_a_failed_stream_request_as_a_problem_before_writing_any_event()
    {
        var started = await Started((options) =>
        {
            return options with
            {
                MaximumConnections = 1,
                Routes = [.. options.Routes.Select((route) =>
                {
                    return route.Procedure == TranscodingProcedures.Watch.Procedure
                        ? route with { Procedure = route.Procedure with { ProcedureId = 99 } }
                        : route;
                })],
            };
        });
        var reported = ReportedBy(started.Gateway);
        var drawn = 0;
        var closed = 0;

        started.Service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };
        started.Service.Memory.Close += (_, _) => { Interlocked.Increment(ref closed); };

        try
        {
            for (var count = 1; count <= 2; count += 1)
            {
                using var request = Json("/api/Transcoding/watch", "{}");

                request.Headers.TryAddWithoutValidation("accept", "text/event-stream");

                using var answered = await started.Client.SendAsync(request, Cancelled);

                Assert.Equal(HttpStatusCode.NotImplemented, answered.StatusCode);
                Assert.Equal("application/problem+json", answered.Content.Headers.ContentType!.MediaType);
                Assert.Equal("{\"code\":19,\"detail\":\"no procedure 99 in service 1\",\"scope\":\"protocol\",\"status\":501,\"title\":\"PROCEDURE_UNKNOWN\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PROCEDURE_UNKNOWN\"}", await answered.Content.ReadAsStringAsync(Cancelled));
                Assert.False(answered.Headers.Contains("bead-refusal"));
                await Until(() => { return Volatile.Read(ref closed) == count; });
                Assert.Equal(count, Volatile.Read(ref drawn));
                Assert.Equal(count, reported.Count);
            }
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Answers_a_HEAD_that_asks_a_stream_at_its_head_frees_its_place_and_answers_its_socket_on()
    {
        // * on its own listener, and mounted on an application's server: each holds one stream an address
        static HttpGatewayOptions OneStream(HttpGatewayOptions options)
        {
            return options with { MaximumConnectionsPerAddress = 1 };
        }

        var started = await Started(OneStream);
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(OneStream(Exchanges.OptionsOf(service.Memory, null)));
        var (application, port) = await MountedBehindReader(gateway);

        try
        {
            foreach (var (where, at, memory) in new[] { ("its own listener", started.Port, started.Service.Memory), ("mounted", port, service.Memory) })
            {
                var drawn = 0;
                var closed = 0;

                memory.Connection += (_) => { Interlocked.Increment(ref drawn); };
                memory.Close += (_, _) => { Interlocked.Increment(ref closed); };

                using var socket = await Opened(at, Encoding.ASCII.GetBytes($"HEAD /v1/watch HTTP/1.1\r\nhost: 127.0.0.1:{at}\r\naccept: text/event-stream\r\n\r\n"));
                var head = await ReadUntil(socket, "\r\n\r\n");
                var lines = head[..head.IndexOf("\r\n\r\n", StringComparison.Ordinal)].Split("\r\n");
                var fields = lines.Skip(1).ToDictionary(
                    (field) =>
                    {
                        return field[..field.IndexOf(':', StringComparison.Ordinal)].Trim();
                    },
                    (field) =>
                    {
                        return field[(field.IndexOf(':', StringComparison.Ordinal) + 1)..].Trim();
                    },
                    StringComparer.OrdinalIgnoreCase);

                // its GET's head, its call made: 200 text/event-stream and 6.2's fields, with no content
                Assert.Equal((where, "HTTP/1.1 200 OK"), (where, lines[0]));
                Assert.Equal(
                    (where, "text/event-stream", "no-store", "nosniff", "Origin"),
                    (where, fields.GetValueOrDefault("content-type"), fields.GetValueOrDefault("cache-control"), fields.GetValueOrDefault("x-content-type-options"), fields.GetValueOrDefault("vary")));
                Assert.False(fields.ContainsKey("content-length"), where);
                Assert.False(fields.ContainsKey("transfer-encoding"), where);
                Assert.EndsWith("\r\n\r\n", head, StringComparison.Ordinal);
                Assert.Equal(1, Volatile.Read(ref drawn));

                // * its exchange's connection closed with its response, and its subscription with it
                await Until(() => { return Volatile.Read(ref closed) == 1; });

                // its response ended at its head, and its place freed: the next request on its socket, a
                // GET that opens the same stream, answered
                await socket.SendAsync(Encoding.ASCII.GetBytes($"GET /v1/watch HTTP/1.1\r\nhost: 127.0.0.1:{at}\r\naccept: text/event-stream\r\nconnection: close\r\n\r\n"), Cancelled);

                var stream = await ReadUntil(socket, "event: result\nid: 1\ndata: {}\n\n");

                Assert.StartsWith("HTTP/1.1 200 OK\r\n", stream, StringComparison.Ordinal);
                Assert.Contains("text/event-stream", stream, StringComparison.OrdinalIgnoreCase);
            }
        }
        finally
        {
            await application.StopAsync(Cancelled);
            await application.DisposeAsync();
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Answers_a_preflight_with_the_methods_its_URL_s_routes_take()
    {
        var started = await Started();

        static HttpRequestMessage Preflight(string path)
        {
            var request = new HttpRequestMessage(HttpMethod.Options, path);

            request.Headers.TryAddWithoutValidation("origin", Origin);
            request.Headers.TryAddWithoutValidation("access-control-request-method", "PATCH");
            request.Headers.TryAddWithoutValidation("access-control-request-headers", "content-type");

            return request;
        }

        try
        {
            using var book = await started.Client.SendAsync(Preflight("/v1/shelves/1/books/2"), Cancelled);
            using var echo = await started.Client.SendAsync(Preflight("/api/Transcoding/echo"), Cancelled);

            Assert.Equal(HttpStatusCode.NoContent, book.StatusCode);
            Assert.Equal("GET, HEAD, PATCH", book.Headers.GetValues("access-control-allow-methods").Single());
            Assert.Equal("authorization, content-type, *", book.Headers.GetValues("access-control-allow-headers").Single());
            Assert.Equal(Origin, book.Headers.GetValues("access-control-allow-origin").Single());
            Assert.Equal("7200", book.Headers.GetValues("access-control-max-age").Single());
            Assert.Equal("POST", echo.Headers.GetValues("access-control-allow-methods").Single());

            foreach (var (path, methods) in new[]
            {
                ("/v1/shelves/1/books/2:archive", "POST"),
                ("/api/Transcoding/getOperation", "GET, HEAD, POST"),
                ("/openapi.json", "GET, HEAD"),
            })
            {
                using var answered = await started.Client.SendAsync(Preflight(path), Cancelled);

                Assert.Equal(methods, answered.Headers.GetValues("access-control-allow-methods").Single());
            }

            // from an origin it does not name, refused before any preflight
            var other = new HttpRequestMessage(HttpMethod.Options, "/api/Transcoding/echo");

            other.Headers.TryAddWithoutValidation("origin", "https://other.example");
            other.Headers.TryAddWithoutValidation("access-control-request-method", "POST");

            using var refused = await started.Client.SendAsync(other, Cancelled);

            Assert.Equal(HttpStatusCode.Forbidden, refused.StatusCode);
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Cancels_the_call_of_a_request_aborted()
    {
        var started = await Started();

        try
        {
            using var aborting = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
            var hanging = started.Client.SendAsync(Json("/api/Transcoding/hang", "{}"), aborting.Token);

            await Until(() =>
            {
                return started.Service.Hanging == 1;
            });
            await aborting.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return hanging;
            });

            // * its connection closed, its server ended its call as cancelled, its resolver told
            using var cancels = await started.Client.GetAsync(new Uri("/api/Transcoding/cancels?atLeast=1", UriKind.Relative), Cancelled);

            Assert.Equal("{\"count\":1}", await cancels.Content.ReadAsStringAsync(Cancelled));
        }
        finally
        {
            await Stopped(started);
        }

        // and a call past its timeout ends cancelled too, answered 504
        var timed = await Started((options) =>
        {
            return options with { Timeout = TimeSpan.FromMilliseconds(50) };
        });

        try
        {
            using var answered = await timed.Client.SendAsync(Json("/api/Transcoding/hang", "{}"), Cancelled);

            Assert.Equal(HttpStatusCode.GatewayTimeout, answered.StatusCode);
            await Until(() =>
            {
                return timed.Service.Cancelled == 1;
            });
        }
        finally
        {
            await Stopped(timed);
        }
    }

    [Fact]
    public async Task Answers_a_command_to_an_exchange_s_connection_SERVICE_UNKNOWN()
    {
        var started = await Started();

        try
        {
            using var asked = await started.Client.SendAsync(Json("/api/Transcoding/ask", "{}"), Cancelled);

            Assert.Equal((HttpStatusCode.OK, "{\"code\":18}"), (asked.StatusCode, await asked.Content.ReadAsStringAsync(Cancelled)));
            Assert.Equal(["no service 1"], started.Service.Refused);
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Serves_the_document_beadc_wrote_byte_for_byte()
    {
        var started = await Started();

        try
        {
            using var served = await started.Client.GetAsync(new Uri("/openapi.json", UriKind.Relative), Cancelled);
            var bytes = await served.Content.ReadAsByteArrayAsync(Cancelled);

            // * the file beadc wrote, which its route table embeds as it is; the TypeScript output
            // writes no file of it apart
            Assert.Equal(Document, bytes);
            Assert.Equal(HttpRoutes.OpenApiDocument.ToArray(), bytes);
            Assert.Equal("no-cache", served.Headers.CacheControl?.ToString());
            Assert.Equal("application/json", served.Content.Headers.ContentType?.ToString());
            Assert.Equal($"\"{Convert.ToHexStringLower(SHA256.HashData(Document))}\"", served.Headers.ETag?.ToString());

            var again = new HttpRequestMessage(HttpMethod.Get, "/openapi.json");

            again.Headers.TryAddWithoutValidation("if-none-match", served.Headers.ETag!.ToString());

            using var held = await started.Client.SendAsync(again, Cancelled);

            Assert.Equal(HttpStatusCode.NotModified, held.StatusCode);

            using var posted = await started.Client.SendAsync(Json("/openapi.json", "{}"), Cancelled);

            Assert.Equal("GET, HEAD", string.Join(", ", posted.Content.Headers.Allow));
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Holds_each_caller_s_calls_and_streams_to_bounds_of_their_own()
    {
        var started = await Started((options) =>
        {
            return options with { MaximumExchangesPerAddress = 1, MaximumConnectionsPerAddress = 1 };
        });

        HttpRequestMessage Watch()
        {
            var request = Json("/api/Transcoding/watch", "{}");

            request.Headers.Accept.ParseAdd("text/event-stream");

            return request;
        }

        try
        {
            // * a stream holds one of its address's streams, and none of its calls
            using var stream = await started.Client.SendAsync(Watch(), HttpCompletionOption.ResponseHeadersRead, Cancelled);
            using var second = await started.Client.SendAsync(Watch(), HttpCompletionOption.ResponseHeadersRead, Cancelled);
            using var call = await started.Client.SendAsync(Json("/api/Transcoding/echo", "{}"), Cancelled);

            Assert.Equal((HttpStatusCode.OK, HttpStatusCode.ServiceUnavailable, HttpStatusCode.OK), (stream.StatusCode, second.StatusCode, call.StatusCode));
            Assert.Equal(("busy", "1"), (second.Headers.GetValues("bead-refusal").Single(), second.Headers.RetryAfter?.ToString()));

            // a call that hangs holds its address's one call, and a stream still opens beside none
            using var aborting = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
            var hanging = started.Client.SendAsync(Json("/api/Transcoding/hang", "{}"), aborting.Token);

            await Until(() =>
            {
                return started.Service.Hanging == 1;
            });

            using var refused = await started.Client.SendAsync(Json("/api/Transcoding/echo", "{}"), Cancelled);

            Assert.Equal(HttpStatusCode.ServiceUnavailable, refused.StatusCode);
            Assert.Equal(("busy", "1"), (refused.Headers.GetValues("bead-refusal").Single(), refused.Headers.RetryAfter?.ToString()));

            // both freed as their exchanges end
            await aborting.CancelAsync();
            stream.Dispose();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return hanging;
            });
            await Until(() =>
            {
                return started.Service.Cancelled == 1;
            });

            var freed = HttpStatusCode.ServiceUnavailable;

            for (var since = TimeProvider.System.GetTimestamp(); freed != HttpStatusCode.OK && TimeProvider.System.GetElapsedTime(since) < Patience;)
            {
                using var echoed = await started.Client.SendAsync(Json("/api/Transcoding/echo", "{}"), Cancelled);

                freed = echoed.StatusCode;
            }

            Assert.Equal(HttpStatusCode.OK, freed);
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Answers_a_result_the_stock_library_refuses_502_reported_none_of_its_words_in_the_problem()
    {
        // * raw's route told its result is an Edges: the bytes its server echoes, `x`, a varint cut short
        var started = await Started((options) =>
        {
            return options with
            {
                Routes = [.. options.Routes.Select((route) =>
                {
                    return route.Procedure == TranscodingProcedures.Raw.Procedure ? route with { Result = HttpPayload.Of(Edges.Descriptor) } : route;
                })],
            };
        });
        var reported = ReportedBy(started.Gateway);

        try
        {
            var raw = new HttpRequestMessage(HttpMethod.Post, "/api/Transcoding/raw") { Content = new ByteArrayContent("x"u8.ToArray()) };

            raw.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");

            using var answered = await started.Client.SendAsync(raw, Cancelled);
            var body = await answered.Content.ReadAsStringAsync(Cancelled);

            Assert.Equal(HttpStatusCode.BadGateway, answered.StatusCode);
            Assert.Equal("{\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}", body);
            Assert.DoesNotContain(Assert.Single(reported), body, StringComparison.Ordinal);

            // and one whose records its codec refuses first (spec 17.9.5): `at`, a message, as a varint
            var recorded = new HttpRequestMessage(HttpMethod.Post, "/api/Transcoding/raw") { Content = new ByteArrayContent([0x08, 0x00]) };

            recorded.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");

            using var refused = await started.Client.SendAsync(recorded, Cancelled);

            Assert.Equal((HttpStatusCode.BadGateway, body), (refused.StatusCode, await refused.Content.ReadAsStringAsync(Cancelled)));
            Assert.Equal(2, reported.Count);
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Answers_503_DESTINATION_UNREACHABLE_when_its_connection_cannot_be_drawn_reported_none_of_its_words_in_the_problem()
    {
        var started = await Started();
        var reported = ReportedBy(started.Gateway);

        try
        {
            await started.Service.Memory.Stop();

            using var answered = await started.Client.SendAsync(Json("/api/Transcoding/echo", "{}"), Cancelled);

            Assert.Equal(HttpStatusCode.ServiceUnavailable, answered.StatusCode);
            Assert.Equal("1", answered.Headers.RetryAfter?.ToString());
            Assert.Equal("{\"code\":17,\"scope\":\"protocol\",\"status\":503,\"title\":\"DESTINATION_UNREACHABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/DESTINATION_UNREACHABLE\"}", await answered.Content.ReadAsStringAsync(Cancelled));
            Assert.EndsWith(", not open", Assert.Single(reported), StringComparison.Ordinal);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // transcoding 7.6.26
    [Fact]
    public async Task Refuses_500_a_body_read_before_it_by_the_server_it_is_mounted_on_reported_its_call_never_made()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with
        {
            BodyGracePeriod = TimeSpan.FromMilliseconds(100),
            MaximumExchangesPerAddress = 1,
        });
        var told = new List<string>();
        var parted = new List<string>();
        var calls = 0;

        gateway.Error += (reason) =>
        {
            lock (told)
            {
                told.Add($"{reason.GetType().Name}: {reason.Message}");
            }
        };
        service.Memory.Connection += (_) => { Interlocked.Increment(ref calls); };

        var (application, port) = await MountedBehindReader(gateway);

        try
        {
            using var client = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{port}") };

            foreach (var reader in new[] { "taken", "peek", "completed", "examine" })
            {
                foreach (var (framing, fields, body) in new[]
                {
                    ("JSON, content-length", new[] { "content-length: 13" }, "{\"anInt32\":1}"),
                    ("JSON, chunked", ["transfer-encoding: chunked"], "d\r\n{\"anInt32\":1}\r\n0\r\n\r\n"),
                    ("chunked, empty", ["transfer-encoding: chunked"], "0\r\n\r\n"),
                })
                {
                    var cell = $"{reader}, {framing}";
                    var before = (Calls: Volatile.Read(ref calls), Told: told.Count);
                    var octets = EchoOctetsOf(port, ([.. fields, $"x-reader: {reader}"], body));
                    var answered = await Exchanged(port, octets);

                    // ! the address's one place is released as the call before it ends, which its client
                    // may see answered first: a 503 busy is tried again after its retry-after, as a client
                    // does by RFC 9110 §10.2.3
                    for (var tried = 0; tried < 3 && answered.Status == 503 && answered.Fields.GetValueOrDefault("bead-refusal") == "busy"; tried++)
                    {
                        await Task.Delay(TimeSpan.FromSeconds(1), Cancelled);
                        answered = await Exchanged(port, octets);
                    }

                    var made = Volatile.Read(ref calls) - before.Calls;
                    List<string> reported;

                    lock (told)
                    {
                        reported = told[before.Told..];
                    }

                    // * its place released: the address's one call answers
                    using var next = await client.SendAsync(Json("/api/Transcoding/echo", "{}"), Cancelled);

                    parted.AddRange(new[]
                    {
                        answered.Status == 500 ? "" : $"status {answered.Status}",
                        answered.Fields.GetValueOrDefault("bead-refusal") is { } reason ? $"bead-refusal {reason}" : "",
                        answered.Body == "{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}" ? "" : $"body {answered.Body}",
                        answered.Fields.GetValueOrDefault("connection") == "close" ? "" : $"connection {answered.Fields.GetValueOrDefault("connection")}",
                        reported is ["InvalidOperationException: a body read before the gateway took its request"] ? "" : $"reported [{string.Join(", ", reported)}]",
                        made == 0 ? "" : $"{made} call(s)",
                        next.StatusCode == HttpStatusCode.OK ? "" : $"next {(int)next.StatusCode}",
                    }.Where((part) =>
                    {
                        return part.Length > 0;
                    }).Select((part) =>
                    {
                        return $"{cell}: {part}";
                    }));
                }
            }

            Assert.Empty(parted);
        }
        finally
        {
            await application.StopAsync(Cancelled);
            await application.DisposeAsync();
        }
    }

    // transcoding 7.6.26
    [Fact]
    public async Task Refuses_500_over_HTTP_2_a_body_read_before_it_reported_with_no_connection_field_its_session_serving_the_next()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var told = new ConcurrentQueue<string>();

        gateway.Error += (reason) => { told.Enqueue(reason.Message); };

        var (application, port) = await MountedBehindReader(gateway, HttpProtocols.Http2);

        try
        {
            using var client = new HttpClient
            {
                BaseAddress = new Uri($"http://127.0.0.1:{port}"),
                DefaultRequestVersion = HttpVersion.Version20,
                DefaultVersionPolicy = HttpVersionPolicy.RequestVersionExact,
            };
            using var read = Json("/api/Transcoding/echo", "{\"anInt32\":1}");

            read.Version = HttpVersion.Version20;
            read.VersionPolicy = HttpVersionPolicy.RequestVersionExact;
            read.Headers.Add("x-reader", "taken");

            using var refused = await client.SendAsync(read, Cancelled);

            Assert.Equal(HttpStatusCode.InternalServerError, refused.StatusCode);
            Assert.Empty(refused.Headers.Connection);
            Assert.Equal("{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}", await refused.Content.ReadAsStringAsync(Cancelled));
            Assert.Equal(["a body read before the gateway took its request"], told);

            using var untouched = Json("/api/Transcoding/echo", "{\"anInt32\":1}");

            untouched.Version = HttpVersion.Version20;
            untouched.VersionPolicy = HttpVersionPolicy.RequestVersionExact;

            using var next = await client.SendAsync(untouched, Cancelled);

            Assert.Equal(HttpStatusCode.OK, next.StatusCode);
        }
        finally
        {
            await application.StopAsync(Cancelled);
            await application.DisposeAsync();
        }
    }

    // transcoding 10.1.10
    [Fact]
    public async Task Reads_a_body_that_came_empty_as_empty_whatever_read_it_before()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with
        {
            BodyGracePeriod = TimeSpan.FromMilliseconds(100),
            MaximumExchangesPerAddress = 1,
        });
        var reported = ReportedBy(gateway);
        var parted = new List<string>();
        var (application, port) = await MountedBehindReader(gateway);

        try
        {
            string[] fields = ["content-length: 0", "connection: close"];
            var untouched = await Exchanged(port, EchoOctetsOf(port, (fields, "")));

            Assert.Equal((400, "application/problem+json"), (untouched.Status, untouched.Fields.GetValueOrDefault("content-type")));

            // * a chunked body that came empty, untouched, read as the empty body: only a body its
            // server tells begun is taken
            var chunked = await Exchanged(port, EchoOctetsOf(port, (["transfer-encoding: chunked", "connection: close"], "0\r\n\r\n")));

            Assert.Equal((untouched.Status, null, untouched.Body), (chunked.Status, chunked.Fields.GetValueOrDefault("bead-refusal"), chunked.Body));

            foreach (var reader in new[] { "taken", "peek", "examine" })
            {
                var answered = await Exchanged(port, EchoOctetsOf(port, ([.. fields, $"x-reader: {reader}"], "")));
                var seen = (answered.Status, Reason: answered.Fields.GetValueOrDefault("bead-refusal"), answered.Body);

                if (seen != (untouched.Status, null, untouched.Body))
                {
                    parted.Add($"{reader}, content-length: 0: {seen}");
                }
            }

            Assert.Empty(parted);
            Assert.Empty(reported);
        }
        finally
        {
            await application.StopAsync(Cancelled);
            await application.DisposeAsync();
        }
    }

    [Fact]
    public async Task Reads_as_empty_a_body_whose_read_the_server_it_is_mounted_on_cancelled_never_as_one_too_slow()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var reported = ReportedBy(gateway);
        var (application, port) = await MountedBehindReader(gateway);

        try
        {
            var empty = await Exchanged(port, EchoOctetsOf(port, (["content-length: 0", "connection: close"], "")));
            var cancelled = await Exchanged(port, EchoOctetsOf(port, (["content-length: 13", "connection: close", "x-reader: cancelled"], "{\"anInt32\":1}")));

            Assert.Equal((400, null, empty.Body), (cancelled.Status, cancelled.Fields.GetValueOrDefault("bead-refusal"), cancelled.Body));
            Assert.Empty(reported);
        }
        finally
        {
            await application.StopAsync(Cancelled);
            await application.DisposeAsync();
        }
    }

    [Fact]
    public async Task Reads_from_its_start_a_body_the_server_it_is_mounted_on_buffered()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var reported = ReportedBy(gateway);
        var parted = new List<string>();
        var calls = 0;

        service.Memory.Connection += (_) => { Interlocked.Increment(ref calls); };

        var (application, port) = await MountedBehindReader(gateway);

        try
        {
            foreach (var reader in new[] { "buffered", "buffered-partial", "buffered-pipe", "replaced" })
            {
                foreach (var (framing, fields, body) in new[]
                {
                    ("content-length", new[] { "content-length: 13" }, "{\"anInt32\":1}"),
                    ("chunked", ["transfer-encoding: chunked"], "d\r\n{\"anInt32\":1}\r\n0\r\n\r\n"),
                })
                {
                    var before = Volatile.Read(ref calls);
                    var answered = await Exchanged(port, EchoOctetsOf(port, ([.. fields, "connection: close", $"x-reader: {reader}"], body)));
                    var made = Volatile.Read(ref calls) - before;

                    if ((answered.Status, answered.Body, made) != (200, "{\"anInt32\":1}", 1))
                    {
                        parted.Add($"{reader}, {framing}: {answered.Status} {answered.Body}, {made} call(s)");
                    }
                }
            }

            Assert.Empty(parted);
            Assert.Empty(reported);
        }
        finally
        {
            await application.StopAsync(Cancelled);
            await application.DisposeAsync();
        }
    }

    // transcoding 7.6.27
    [Fact]
    public async Task Answers_what_no_gate_foresaw_500_reported_none_of_its_words_in_the_problem()
    {
        // * a clock that breaks as a body is read, past every gate
        var started = await Started((options) =>
        {
            return options with { Clock = new BrokenClock() };
        });
        var reported = ReportedBy(started.Gateway);

        try
        {
            using var answered = await started.Client.SendAsync(Json("/api/Transcoding/echo", "{}"), Cancelled);

            Assert.Equal(HttpStatusCode.InternalServerError, answered.StatusCode);
            Assert.Equal("{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}", await answered.Content.ReadAsStringAsync(Cancelled));
            Assert.Equal(["the clock broke"], reported);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // transcoding 7.6
    [Fact]
    public async Task Ends_an_exchange_whose_host_throws_as_its_head_is_written_reported_and_answers_the_next()
    {
        // its host fails a refusal's head once, its 500 then answered with none of the refusal's
        // fields, or each time, its exchange then aborted; or each time after a call that failed, the
        // 500 of what no gate foresaw aborted alike
        foreach (var (times, isCall) in new[] { (1, false), (int.MaxValue, false), (int.MaxValue, true) })
        {
            await using var service = await TranscodingService.Start();
            var options = Exchanges.OptionsOf(service.Memory, null);
            // * a clock that breaks as the call's body is read, past every gate
            await using var gateway = new HttpGateway(isCall ? options with { Clock = new BrokenClock() } : options);
            var reported = ReportedBy(gateway);
            using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
            var lifetime = new DeadlineLifetime(cancelling);
            // a path no route matches, refused 404 as its head is written; or a call
            var context = PaceContext(isCall ? "answer" : "problem", cancelling.Token);
            using var body = new MemoryStream();

            context.Features.Set<IHttpRequestLifetimeFeature>(lifetime);
            context.Features.Set<IHttpResponseFeature>(new FailingHeadFeature(times));
            context.Response.Body = body;

            await gateway.Answer(context).WaitAsync(Patience, Cancelled);

            if (times == 1)
            {
                Assert.Equal(StatusCodes.Status500InternalServerError, context.Response.StatusCode);
                Assert.Equal("{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}", Encoding.UTF8.GetString(body.ToArray()));
                Assert.False(context.Response.Headers.ContainsKey("bead-refusal"));
                Assert.Equal(0, lifetime.Aborts);
            }
            else
            {
                Assert.Empty(body.ToArray());
                Assert.Equal(1, lifetime.Aborts);
            }

            Assert.Equal([isCall ? "the clock broke" : "the host would not write its head"], reported);

            var next = PaceContext("problem", Cancelled);

            await gateway.Answer(next).WaitAsync(Patience, Cancelled);
            Assert.Equal(StatusCodes.Status404NotFound, next.Response.StatusCode);
            Assert.Single(reported);
        }
    }

    [Fact]
    public async Task Answers_a_route_s_variable_that_names_no_field_500_reported_none_of_its_words_in_the_problem()
    {
        // * getBook's route told its path is /v1/{nope}, which no field of its request names: a
        // programmer's error its binding meets, past every gate, before any connection is drawn
        var started = await Started((options) =>
        {
            return options with
            {
                Routes = [.. options.Routes.Select((route) =>
                {
                    return route.Procedure == TranscodingProcedures.GetBook.Procedure ? route with { Routes = [new HttpRouteTemplate { Method = "GET", Template = "/v1/{nope}" }] } : route;
                })],
            };
        });
        var reported = ReportedBy(started.Gateway);
        var drawn = 0;

        started.Service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };

        try
        {
            using var answered = await started.Client.GetAsync(new Uri("/v1/x", UriKind.Relative), Cancelled);

            Assert.Equal(HttpStatusCode.InternalServerError, answered.StatusCode);
            Assert.Equal("{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}", await answered.Content.ReadAsStringAsync(Cancelled));
            Assert.Equal(0, drawn);
            Assert.Contains("nope", Assert.Single(reported), StringComparison.Ordinal);
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Answers_500_a_connection_its_server_failed_to_draw_but_by_refusing_it_reported_with_no_detail()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var reported = ReportedBy(gateway);

        // * an exchange handed on with a port no connect takes: refused before its server sees it; the
        // TypeScript side's transport takes a stand-in that fails, which a sealed class takes none of
        var context = new DefaultHttpContext();
        var body = new MemoryStream();

        context.Request.Method = "GET";
        context.Request.Protocol = "HTTP/1.1";
        context.Request.Host = new HostString("127.0.0.1");
        context.Connection.RemotePort = 70_000;
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/v1/books/2";
        context.Response.Body = body;

        await gateway.Answer(context);

        Assert.Equal(StatusCodes.Status500InternalServerError, context.Response.StatusCode);
        Assert.Equal("{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}", Encoding.UTF8.GetString(body.ToArray()));
        Assert.StartsWith("a port is from 0 to 65535, not 70000", Assert.Single(reported), StringComparison.Ordinal);
    }

    // transcoding 7.8
    // * a status the builder's list lacks, 451: the gateway takes any 7.8 does not refuse
    [Theory]
    [InlineData(403)]
    [InlineData(451)]
    [InlineData(503)]
    public async Task Answers_an_application_failure_the_status_its_definitions_give_it_on_a_call_and_in_a_stream(int status)
    {
        var started = await Started((options) =>
        {
            return options with
            {
                Routes = [.. options.Routes.Select((route) =>
                {
                    return route with { FailureStatuses = new Dictionary<ushort, int> { [1] = status, [2] = status } };
                })],
            };
        });

        try
        {
            using var failed = await started.Client.SendAsync(Json("/api/Transcoding/fail", "{\"detail\":\"no\"}"), Cancelled);
            using var problem = System.Text.Json.JsonDocument.Parse(await failed.Content.ReadAsStringAsync(Cancelled));

            Assert.Equal(status, (int)failed.StatusCode);
            Assert.Equal(status, problem.RootElement.GetProperty("status").GetInt32());
            Assert.Equal(1, problem.RootElement.GetProperty("code").GetInt32());
            Assert.Equal("application", problem.RootElement.GetProperty("scope").GetString());
            Assert.Equal("no", problem.RootElement.GetProperty("detail").GetString());
            Assert.True(failed.Headers.CacheControl?.NoStore);

            using var request = Json("/api/Transcoding/ticks", "{\"from\":2}");
            request.Headers.Accept.ParseAdd("text/event-stream");
            using var stream = await started.Client.SendAsync(request, Cancelled);
            var body = await stream.Content.ReadAsStringAsync(Cancelled);
            var terminal = body.Split("\n\n", StringSplitOptions.RemoveEmptyEntries).Last();
            var data = terminal.Split('\n').Last();

            Assert.Equal(HttpStatusCode.OK, stream.StatusCode);
            Assert.StartsWith("event: failure\n", terminal, StringComparison.Ordinal);
            Assert.StartsWith("data: ", data, StringComparison.Ordinal);
            using var ended = System.Text.Json.JsonDocument.Parse(data[6..]);
            Assert.Equal(status, ended.RootElement.GetProperty("status").GetInt32());
            Assert.Equal(2, ended.RootElement.GetProperty("code").GetInt32());
            Assert.Equal("application", ended.RootElement.GetProperty("scope").GetString());
        }
        finally
        {
            await Stopped(started);
        }
    }

    // transcoding 7.8
    [Fact]
    public async Task Keeps_the_failure_statuses_it_judged_as_it_was_built_whatever_its_caller_changes_after()
    {
        var statuses = new Dictionary<ushort, int> { [1] = 409 };
        var started = await Started((options) =>
        {
            return options with
            {
                Routes = [.. options.Routes.Select((route) =>
                {
                    return route with { FailureStatuses = statuses };
                })],
            };
        });

        try
        {
            // ! 401 with no WWW-Authenticate breaks RFC 9110 15.5.2: the gateway refuses it as it is built
            statuses[1] = 401;

            using var failed = await started.Client.SendAsync(Json("/api/Transcoding/fail", "{\"detail\":\"no\"}"), Cancelled);

            Assert.Equal(HttpStatusCode.Conflict, failed.StatusCode);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // transcoding 7.8
    [Fact]
    public async Task Refuses_as_it_is_built_a_failure_status_its_response_cannot_keep_or_of_a_code_its_catalogue_lacks()
    {
        await using var service = await TranscodingService.Start();
        var options = Exchanges.OptionsOf(service.Memory, null);
        int[] refused = [200, 399, 401, 405, 407, 408, 417, 421, 425, 426, 600, 999];
        IEnumerable<Dictionary<ushort, int>> tables =
        [
            .. refused.Select((status) =>
            {
                return new Dictionary<ushort, int> { [1] = status };
            }),
            new() { [99] = 409 },
        ];

        foreach (var statuses in tables)
        {
            Assert.Contains("failure statuses take a code of its catalogue", Assert.Throws<ArgumentException>(() =>
            {
                _ = new HttpGateway(options with
                {
                    Routes = [.. options.Routes.Select((route) =>
                    {
                        return route with { FailureStatuses = statuses };
                    })],
                });
            }).Message, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task Reports_each_failure_it_answers_a_call_with_500_or_above_and_none_below()
    {
        // * a route of a procedure its server does not offer, 501; a call past its timeout, 504, on a
        // clock that moves only as the test moves it, so no call races its deadline
        var clock = new FakeTimeProvider();
        var started = await Started((options) =>
        {
            return options with
            {
                Clock = clock,
                Timeout = TimeSpan.FromMilliseconds(50),
                Routes = [.. options.Routes.Select((route) =>
                {
                    return route.Procedure == TranscodingProcedures.Raw.Procedure ? route with { Procedure = route.Procedure with { ProcedureId = 99 } } : route with { FailureStatuses = new Dictionary<ushort, int> { [1] = 503 } };
                })],
            };
        });
        var reported = ReportedBy(started.Gateway);

        try
        {
            using var unknown = await started.Client.SendAsync(Unknown(), Cancelled);

            Assert.Equal(HttpStatusCode.NotImplemented, unknown.StatusCode);
            Assert.Single(reported);

            // its resolver holds it: its timeout passes as the clock moves
            var hanging = started.Client.SendAsync(Json("/api/Transcoding/hang", "{}"), Cancelled);

            await Until(() =>
            {
                return started.Service.Hanging == 1;
            });
            clock.Advance(TimeSpan.FromMilliseconds(50));

            using var hung = await hanging.WaitAsync(Patience, Cancelled);

            Assert.Equal(HttpStatusCode.GatewayTimeout, hung.StatusCode);
            Assert.Equal(2, reported.Count);

            // an application failure, 503 as its definitions have it, and no session one, 401: reported none
            using var failed = await started.Client.SendAsync(Json("/api/Transcoding/fail", "{\"detail\":\"no\"}"), Cancelled);
            using var unknownSession = await started.Client.SendAsync(Json("/api/Transcoding/whoAmI", "{}"), Cancelled);

            Assert.Equal((HttpStatusCode.ServiceUnavailable, HttpStatusCode.Unauthorized), (failed.StatusCode, unknownSession.StatusCode));

            // * reports come in order: the next failure reported is the third, none of the two before it
            using var last = await started.Client.SendAsync(Unknown(), Cancelled);

            Assert.Equal(3, reported.Count);
        }
        finally
        {
            await Stopped(started);
        }

        static HttpRequestMessage Unknown()
        {
            var raw = new HttpRequestMessage(HttpMethod.Post, "/api/Transcoding/raw") { Content = new ByteArrayContent("x"u8.ToArray()) };

            raw.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");

            return raw;
        }
    }

    [Fact]
    public async Task Answers_502_a_text_result_that_is_no_UTF_8_reported_none_of_its_words_in_the_problem()
    {
        // * raw's route told its result is a text: the bytes its server echoes, FF, no UTF-8
        var started = await Started((options) =>
        {
            return options with
            {
                Routes = [.. options.Routes.Select((route) =>
                {
                    return route.Procedure == TranscodingProcedures.Raw.Procedure ? route with { Result = HttpPayload.Text } : route;
                })],
            };
        });
        var reported = ReportedBy(started.Gateway);

        try
        {
            var raw = new HttpRequestMessage(HttpMethod.Post, "/api/Transcoding/raw") { Content = new ByteArrayContent([0xFF]) };

            raw.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");

            using var answered = await started.Client.SendAsync(raw, Cancelled);

            Assert.Equal(HttpStatusCode.BadGateway, answered.StatusCode);
            Assert.Equal("{\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}", await answered.Content.ReadAsStringAsync(Cancelled));
            Assert.Single(reported);
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Refuses_an_authorization_but_elsewhere_or_bearer_jwt_and_a_bound_that_is_no_whole_number_above_0()
    {
        await using var service = await TranscodingService.Start();
        var options = Exchanges.OptionsOf(service.Memory, null);

        Assert.StartsWith("a gateway's authorization is elsewhere or bearer-jwt", Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            _ = new HttpGateway(options with { Authorization = (GatewayAuthorization)7 });
        }).Message, StringComparison.Ordinal);

        foreach (var (name, refused) in new Dictionary<string, HttpGatewayOptions>
        {
            ["BodyBytesBudget"] = options with { BodyBytesBudget = 0 },
            ["MaximumBodyBytes"] = options with { MaximumBodyBytes = 0 },
            ["MaximumConnections"] = options with { MaximumConnections = 0 },
            ["MaximumConnectionsPerAddress"] = options with { MaximumConnectionsPerAddress = 0 },
            ["MaximumExchanges"] = options with { MaximumExchanges = 0 },
            ["MaximumExchangesPerAddress"] = options with { MaximumExchangesPerAddress = 0 },
            ["MaximumUnsentBytes"] = options with { MaximumUnsentBytes = 0 },
            ["MinimumBodyBytesPerSecond"] = options with { MinimumBodyBytesPerSecond = 0 },
            ["Window"] = options with { Window = 0 },
        })
        {
            Assert.StartsWith($"{name} is a whole number above 0, not 0", Assert.ThrowsAny<ArgumentException>(() =>
            {
                _ = new HttpGateway(refused);
            }).Message, StringComparison.Ordinal);
        }

        Assert.StartsWith("MinimumSendBytesPerSecond is a whole number, not -1", Assert.ThrowsAny<ArgumentException>(() =>
        {
            _ = new HttpGateway(options with { MinimumSendBytesPerSecond = -1 });
        }).Message, StringComparison.Ordinal);

        // a rate of 0 holds none, of what it sends alone
        await using var unpaced = new HttpGateway(options with { MinimumSendBytesPerSecond = 0 });
    }

    [Fact]
    public async Task Reports_to_a_handler_until_it_is_off()
    {
        var started = await Started();
        var reported = ReportedBy(started.Gateway);
        var off = new List<Exception>();

        void Handler(Exception reason)
        {
            lock (off)
            {
                off.Add(reason);
            }
        }

        started.Gateway.Error += Handler;
        started.Gateway.Error -= Handler;

        try
        {
            await started.Service.Memory.Stop();

            using var answered = await started.Client.SendAsync(Json("/api/Transcoding/echo", "{}"), Cancelled);

            Assert.Equal(HttpStatusCode.ServiceUnavailable, answered.StatusCode);
            Assert.Equal((1, 0), (reported.Count, off.Count));
        }
        finally
        {
            await Stopped(started);
        }
    }

    // transcoding 10.2
    [Fact]
    public async Task Words_each_refusal_of_its_gates_exactly_none_of_them_what_its_request_carried()
    {
        const string JsonType = "content-type: application/json";
        const string Book = "{\"aString\":\"0123456789\"}";
        var plain = await Started();
        var jwt = await Started((options) =>
        {
            return options with { Authorization = GatewayAuthorization.BearerJwt };
        });
        var small = await Started((options) =>
        {
            return options with { MaximumBodyBytes = 16 };
        });
        var parted = new List<string>();

        try
        {
            foreach (var (started, expected) in new (Fixture Started, OwnCase Case)[]
            {
                (plain, new(["GET /v1/books/2 HTTP/1.1", "host: evil.example"], 403, "a host it does not take") { Reason = "host-refused" }),
                (plain, new(["GET /nope HTTP/1.1"], 404, "a path no route matches") { Reason = "path-unknown" }),
                (plain, new(["GET /v1/books/2 HTTP/1.1", "origin: https://other.example"], 403, "an origin neither its own nor listed") { Reason = "origin-refused" }),
                (plain, new(["GET /v1/books/2 HTTP/1.1", "sec-fetch-site: cross-site", "sec-fetch-mode: no-cors"], 403, "a request from a page of another site that shows no origin") { Reason = "origin-refused" }),
                (plain, new(["PUT /v1/shelves/1/books/2 HTTP/1.1", JsonType], 405, "a method no route of its path takes") { Body = "{}", Reason = "method-refused" }),
                (plain, new(["POST /openapi.json HTTP/1.1", JsonType], 405, "a method the document takes none of") { Body = "{}", Reason = "method-refused" }),
                (plain, new(["GET /openapi.json HTTP/1.1", JsonType], 400, "content to the document") { Body = "{}", Reason = "malformed" }),
                (plain, new(["POST /api/Transcoding/echo HTTP/1.1", "content-type: text/plain"], 415, "this route's body is application/json, unencoded") { Body = "{}", Reason = "type-refused" }),
                (plain, new(["GET /v1/books/2 HTTP/1.1", JsonType], 400, "content to a route that takes none") { Body = "{}", Reason = "malformed" }),
                (plain, new(["POST /api/Transcoding/whoAmI HTTP/1.1", JsonType, "authorization: Bearer good", "authorization: Bearer good"], 400, "two authorization fields") { Body = "{}", Reason = "malformed" }),
                (jwt, new(["POST /api/Transcoding/whoAmI HTTP/1.1", JsonType, "authorization: Bearer\ta.b.c"], 400, "Bearer followed by neither a space nor the field's end") { Body = "{}", Reason = "malformed" }),
                (jwt, new(["POST /api/Transcoding/whoAmI HTTP/1.1", JsonType, $"authorization: Bearer {new string('a', 1_005)}"], 431, "a token past 1004 bytes") { Body = "{}" }),
                (small, new(["POST /api/Transcoding/echo HTTP/1.1", JsonType], 413, "a body declared past maximumBodyBytes 16") { Body = Book, Reason = "too-large" }),
                (small, new(["POST /api/Transcoding/echo HTTP/1.1", JsonType, "transfer-encoding: chunked"], 413, "a body past maximumBodyBytes 16") { Body = $"18\r\n{Book}\r\n0\r\n\r\n", Reason = "too-large" }),
                (plain, new(["POST /api/Transcoding/echo HTTP/1.1", JsonType, JsonType], 415, "this route's body is application/json, unencoded") { Body = "{}", Reason = "type-refused" }),
                (plain, new(["POST /api/Transcoding/echo HTTP/1.1", "content-type: application/json; boundary=x"], 415, "this route's body is application/json, unencoded") { Body = "{}", Reason = "type-refused" }),
                (plain, new(["POST /api/Transcoding/echo HTTP/1.1", "content-type: application/json; charset"], 415, "this route's body is application/json, unencoded") { Body = "{}", Reason = "type-refused" }),
                (plain, new(["POST /api/Transcoding/echo HTTP/1.1", "content-type: text/plain"], 415, "this route's body is application/json, unencoded") { Reason = "type-refused" }),
                (plain, new(["POST /api/Transcoding/echo HTTP/1.1", JsonType, "sec-fetch-site: cross-site", "sec-fetch-mode: navigate"], 403, "a request from a page of another site that shows no origin") { Body = "{}", Reason = "origin-refused" }),
            })
            {
                parted.AddRange(PartsOf(await Exchanged(started.Port, OctetsOf(started.Port, expected)), expected));
            }

            Assert.Empty(parted);
        }
        finally
        {
            await Stopped(plain);
            await Stopped(jwt);
            await Stopped(small);
        }
    }

    // transcoding 7.7.6
    // transcoding 10.2
    [Fact]
    public async Task Words_each_refusal_of_its_bounds_exactly()
    {
        string[] echo = ["POST /api/Transcoding/echo HTTP/1.1", "content-type: application/json"];
        string[] hang = ["POST /api/Transcoding/hang HTTP/1.1", "content-type: application/json"];
        string[] watch = ["POST /api/Transcoding/watch HTTP/1.1", "content-type: application/json", "accept: text/event-stream"];
        var parted = new List<string>();

        // * a call that hangs holds its bound; a second is refused past it, every caller's or its address's
        foreach (var (change, words) in new (Func<HttpGatewayOptions, HttpGatewayOptions> Change, string Words)[]
        {
            ((options) =>
            {
                return options with { MaximumExchanges = 1 };
            }, "the calls under way hold maximumExchanges"),
            ((options) =>
            {
                return options with { MaximumExchangesPerAddress = 1 };
            }, "the calls of its address hold maximumExchangesPerAddress"),
        })
        {
            var started = await Started(change);

            try
            {
                using var held = await Opened(started.Port, OctetsOf(started.Port, new OwnCase(hang, 0, "") { Body = "{}" }));

                await Until(() =>
                {
                    return started.Service.Hanging == 1;
                });

                var expected = new OwnCase(echo, 503, words) { Body = "{}", Reason = "busy" };

                parted.AddRange(PartsOf(await Exchanged(started.Port, OctetsOf(started.Port, expected)), expected));
            }
            finally
            {
                await Stopped(started);
            }
        }

        // a stream that stays holds its own, apart from the calls
        foreach (var (change, words) in new (Func<HttpGatewayOptions, HttpGatewayOptions> Change, string Words)[]
        {
            ((options) =>
            {
                return options with { MaximumConnections = 1 };
            }, "the streams under way hold maximumConnections"),
            ((options) =>
            {
                return options with { MaximumConnectionsPerAddress = 1 };
            }, "the streams of its address hold maximumConnectionsPerAddress"),
        })
        {
            var started = await Started(change);

            try
            {
                using var held = await Opened(started.Port, OctetsOf(started.Port, new OwnCase(watch, 0, "") { Body = "{}" }));

                await held.ReceiveAsync(new byte[1], Cancelled).AsTask().WaitAsync(Patience, Cancelled);

                var expected = new OwnCase(watch, 503, words) { Body = "{}", Reason = "busy" };

                parted.AddRange(PartsOf(await Exchanged(started.Port, OctetsOf(started.Port, expected)), expected));
            }
            finally
            {
                await Stopped(started);
            }
        }

        foreach (var (change, expected) in new (Func<HttpGatewayOptions, HttpGatewayOptions> Change, OwnCase Case)[]
        {
            ((options) =>
            {
                return options with { BodyBytesBudget = 4 };
            }, new OwnCase(echo, 503, "the bodies under way hold bodyBytesBudget") { Body = "{\"anInt32\":1}", Reason = "busy" }),
            ((options) =>
            {
                return options with { BodyGracePeriod = TimeSpan.FromMilliseconds(100) };
            }, new OwnCase([.. echo, "content-length: 10"], 408, "a body slower than minimumBodyBytesPerSecond") { Reason = "too-slow" }),
            ((options) =>
            {
                return options with { Timeout = TimeSpan.FromMilliseconds(50) };
            }, new OwnCase(hang, 504, "no answer within 50 ms") { Body = "{}" }),
        })
        {
            var started = await Started(change);

            try
            {
                parted.AddRange(PartsOf(await Exchanged(started.Port, OctetsOf(started.Port, expected)), expected));
            }
            finally
            {
                await Stopped(started);
            }
        }

        Assert.Empty(parted);
    }

    [Fact]
    public async Task Takes_its_hosts_and_proxies_from_its_policy_or_beside_it_and_refuses_one_given_in_both()
    {
        var policy = HttpPolicy.Of(new HttpPolicyOptions { Hosts = ["api.example"], TrustedProxies = ["127.0.0.1"], UnnamedProxies = 0 });
        var fromPolicy = await Started((options) =>
        {
            return options with { Policy = policy };
        });
        var beside = await Started((options) =>
        {
            return options with { Hosts = ["api.example"], TrustedProxies = ["127.0.0.1"], UnnamedProxies = 0 };
        });

        try
        {
            foreach (var started in new[] { fromPolicy, beside })
            {
                var drawn = new List<string>();

                started.Service.Memory.Connection += (handle) =>
                {
                    lock (drawn)
                    {
                        drawn.Add(handle);
                    }
                };

                // * a host it takes, and its caller's address as the proxy it trusts forwards it
                var named = new HttpRequestMessage(HttpMethod.Get, "/v1/books/2");

                named.Headers.Host = "api.example";
                named.Headers.TryAddWithoutValidation("x-forwarded-for", "203.0.113.9");

                using var taken = await started.Client.SendAsync(named, Cancelled);
                var other = new HttpRequestMessage(HttpMethod.Get, "/v1/books/2");

                other.Headers.Host = "evil.example";

                using var refused = await started.Client.SendAsync(other, Cancelled);

                Assert.Equal((HttpStatusCode.OK, HttpStatusCode.Forbidden), (taken.StatusCode, refused.StatusCode));
                Assert.StartsWith("type=MEMORY;ip=203.0.113.9;", Assert.Single(drawn), StringComparison.Ordinal);
            }

            // a member given in its policy and beside it, whatever its value
            var options = Exchanges.OptionsOf(fromPolicy.Service.Memory, null);

            Assert.Equal(
                "Hosts is given in the policy and beside it: give it once (Parameter 'Hosts')",
                Assert.Throws<ArgumentException>(() =>
                {
                    _ = new HttpGateway(options with { Hosts = ["api.example"], Policy = policy });
                }).Message);
            Assert.Equal(
                "UnnamedProxies is given in the policy and beside it: give it once (Parameter 'UnnamedProxies')",
                Assert.Throws<ArgumentException>(() =>
                {
                    _ = new HttpGateway(options with { UnnamedProxies = 0, Policy = HttpPolicy.Of(new HttpPolicyOptions { UnnamedProxies = 1 }) });
                }).Message);
        }
        finally
        {
            await Stopped(fromPolicy);
            await Stopped(beside);
        }
    }

    [Fact]
    public async Task Refuses_a_route_off_its_template_s_grammar_and_listens_once()
    {
        await using var service = await TranscodingService.Start();
        var options = Exchanges.OptionsOf(service.Memory, null);
        var echo = RouteOf("echo");
        var crooked = echo with { Routes = [new HttpRouteTemplate { Method = "GET", Template = "/v1/{name" }] };

        // * a template off http.proto's grammar is refused as the gateway is built, naming its route
        Assert.StartsWith(
            "echo's route GET /v1/{name: a variable that does not close",
            Assert.Throws<ArgumentException>(() =>
            {
                _ = new HttpGateway(options with { Routes = [crooked] });
            }).Message,
            StringComparison.Ordinal);

        // one that listens on localhost, its loopbacks, listens once; one that listens on none stops at once
        await using var gateway = new HttpGateway(options);
        var address = await gateway.Start(new HttpGatewayStartOptions { FindOpenPort = true, CancellationToken = Cancelled });

        Assert.Equal("localhost", address.Address);
        Assert.Equal(
            "a gateway listens once",
            (await Assert.ThrowsAsync<InvalidOperationException>(() =>
            {
                return gateway.Start(new HttpGatewayStartOptions { FindOpenPort = true, CancellationToken = Cancelled });
            })).Message);

        using (var client = new HttpClient { BaseAddress = new Uri($"http://localhost:{address.Port}") })
        {
            using var book = await client.GetAsync(new Uri("/v1/books/2", UriKind.Relative), Cancelled);

            Assert.Equal(HttpStatusCode.OK, book.StatusCode);
        }

        // a port another listener holds: its listen fails, and it listens on none
        await using var held = new HttpGateway(options);
        var port = (await held.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled })).Port;
        await using var second = new HttpGateway(options);

        await Assert.ThrowsAnyAsync<IOException>(() =>
        {
            return second.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", Port = port, CancellationToken = Cancelled });
        });
        await second.Stop();
        await using var never = new HttpGateway(options);

        await never.Stop();
    }

    [Fact]
    public async Task Refuses_a_route_table_of_two_routes_of_one_method_that_tie_naming_both()
    {
        await using var service = await TranscodingService.Start();
        var options = Exchanges.OptionsOf(service.Memory, null);
        var echo = RouteOf("echo");
        var tying = echo with { Routes = [new HttpRouteTemplate { Method = "GET", Template = "/v1/books/{id}" }] };
        var beside = echo with { Routes = [new HttpRouteTemplate { Method = "POST", Template = "/v1/books/{id}", Body = "*" }] };

        // * two tables built apart and joined: the tie no builder saw is refused as the gateway is built
        Assert.Equal(
            "echo's route GET /v1/books/{id} ties getBook's route GET /v1/books/{name} (Parameter 'options')",
            Assert.Throws<ArgumentException>(() =>
            {
                _ = new HttpGateway(options with { Routes = [.. options.Routes, tying] });
            }).Message);

        // a route of another method at that template ties none
        await using var gateway = new HttpGateway(options with { Routes = [.. options.Routes, beside] });

        await gateway.Stop();
    }

    // transcoding 3.9
    [Fact]
    public async Task Refuses_a_gateway_s_routes_for_each_route_s_own_rules_before_a_tie_between_two()
    {
        await using var service = await TranscodingService.Start();
        var options = Exchanges.OptionsOf(service.Memory, null);
        var p = RouteOf("echo") with { Routes = [new HttpRouteTemplate { Method = "GET", Template = "/a" }] };
        var q = RouteOf("echo") with { Routes = [new HttpRouteTemplate { Method = "GET", Template = "/a" }] };
        var r = RouteOf("getBook") with { Routes = [new HttpRouteTemplate { Method = "GET", Template = "/a/**/b" }] };

        string RefusalOf(IReadOnlyList<HttpRoute> routes)
        {
            return Assert.Throws<ArgumentException>(() =>
            {
                _ = new HttpGateway(options with { Routes = routes });
            }).Message;
        }

        // * the template off its grammar is refused, though the tie comes before it
        Assert.Equal("getBook's route GET /a/**/b: a ** that is not its last segment (Parameter 'options')", RefusalOf([p, q, r]));

        // and the tie alone is refused for the tie
        Assert.Equal("echo's route GET /a ties echo's route GET /a (Parameter 'options')", RefusalOf([p, q]));
    }

    [Fact]
    public async Task Refuses_a_payload_of_no_schema_nor_encoding_a_notification_only_one_side_has_and_a_route_of_no_method_or_no_template()
    {
        await using var service = await TranscodingService.Start();
        var options = Exchanges.OptionsOf(service.Memory, null);
        var getBook = RouteOf("getBook");
        var ticks = RouteOf("ticks");

        string RefusalOf(HttpRoute route)
        {
            return Assert.Throws<ArgumentException>(() =>
            {
                _ = new HttpGateway(options with { Routes = [route] });
            }).Message;
        }

        // a payload of no schema nor encoding is the TypeScript side's alone: an HttpPayload is closed
        Assert.StartsWith("getBook's notification is its route's exactly where it notifies", RefusalOf(getBook with { Notification = HttpPayload.Of(Tick.Descriptor) }), StringComparison.Ordinal);
        Assert.StartsWith("ticks's notification is its route's exactly where it notifies", RefusalOf(ticks with { Notification = null }), StringComparison.Ordinal);
        Assert.StartsWith("getBook's route is a method of http.proto's and a template", RefusalOf(getBook with { Routes = [new HttpRouteTemplate { Method = "CUSTOM", Template = "/v1/books" }] }), StringComparison.Ordinal);
        Assert.StartsWith("getBook's route is a method of http.proto's and a template", RefusalOf(getBook with { Routes = [new HttpRouteTemplate { Method = "GET", Template = null! }] }), StringComparison.Ordinal);

        await using var taken = new HttpGateway(options with { Routes = [ticks] });
    }

    [Fact]
    public async Task Resets_over_HTTP_2_the_stream_of_a_request_whose_target_or_a_field_it_reads_holds_an_octet_past_visible_ASCII_PROTOCOL_ERROR_nothing_written()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));

        // an exchange over HTTP/2 as Kestrel hands it on, its :path its target as it came: a control
        // character, é, a NUL percent-encoded in its path, a path no route matches among them, and a
        // field it reads past ASCII, each reset before its path is matched
        (string Target, (string, string)[] Fields)[] requests =
        [
            ("/v1/books/a\u0001b", []),
            ("/v1/books/é", []),
            ("/v1/books/a%00b", []),
            ("/nowhere%00", []),
            ("/v1/books/2", [("accept", "café")]),
        ];

        foreach (var request in requests)
        {
            var (status, reset, body) = await Http2Of(gateway, request);

            Assert.Equal((StatusCodes.Status200OK, 0x1, ""), (status, reset, body));
        }

        // a field it does not read holds opaque data
        Assert.Equal((StatusCodes.Status200OK, (int?)null, "{\"name\":\"2\",\"title\":\"A tale\"}"), await Http2Of(gateway, ("/v1/books/2", [("cookie", "city=Montréal")])));

        // what its target percent-encodes is no octet of it
        Assert.Equal((StatusCodes.Status200OK, (int?)null, "{\"name\":\"a\\u0001b\",\"title\":\"A tale\"}"), await Http2Of(gateway, ("/v1/books/a%01b", [])));
    }

    // spec 15.12; transcoding 10.1
    [Fact]
    public async Task Resets_over_HTTP_2_at_a_gateway_the_stream_of_a_request_whose_authority_is_no_host_PROTOCOL_ERROR_nothing_written()
    {
        (string, string)[] route = [(":method", "GET"), (":path", "/v1/books/2")];

        foreach (var hosts in new[] { new[] { "bead.test" }, new[] { "*" } })
        {
            await using var service = await TranscodingService.Start();
            await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { Hosts = hosts });
            var (application, port) = await MountedOverTls(gateway);
            var drawn = 0;

            service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };

            await using (application)
            {
                await using var sameSession = await TlsWire.Open(port, (Certificate.Value, SslApplicationProtocol.Http2));
                var answers = new List<(string Form, TlsAnswer Answer)>();
                var first = true;

                Task<TlsAnswer> Answer(IReadOnlyList<(string Name, string Value)> fields)
                {
                    if (first)
                    {
                        first = false;

                        return sameSession.Ask(fields);
                    }

                    return sameSession.AskNext(fields);
                }

                // ! Kestrel resets an authority off its own grammar and two host lines before the
                // gateway reads the request, whatever its Hosts; the gateway resets brackets that
                // hold no IPv6 address, an empty Host and a missing one itself, an unmet Expect
                // beside them among them, before its 417
                foreach (var form in NoHostForms.All)
                {
                    answers.Add((form.Name, await Answer([.. route, .. form.Fields])));
                }

                // PROTOCOL_ERROR (RFC 9113 §7), each read once every reset came: nothing drawn
                Assert.Equal(23, answers.Count);
                Assert.All(answers, (answer) =>
                {
                    Assert.Equal((answer.Form, new TlsAnswer(null, null, 0x1)), answer);
                });
                Assert.Equal(0, Volatile.Read(ref drawn));

                // its own authority, an IP literal every hosts takes, on the same session
                Assert.Equal(new TlsAnswer(200, null, null), await Answer([.. route, (":authority", $"127.0.0.1:{port}")]));
                Assert.Equal(1, Volatile.Read(ref drawn));
                await application.StopAsync(Cancelled);
            }
        }
    }

    // spec 15.12; RFC 9113 §8.3.1
    [Fact]
    public async Task Resets_over_HTTP_2_at_a_gateway_the_stream_of_a_request_whose_scheme_is_empty_PROTOCOL_ERROR_nothing_written()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var drawn = 0;

        service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };

        var (application, port) = await MountedOverTls(gateway);

        await using (application)
        {
            (string, string)[] book = [(":method", "GET"), (":path", "/v1/books/2"), (":authority", $"127.0.0.1:{port}")];

            // Kestrel resets it before the gateway reads the request
            Assert.Equal(new TlsAnswer(null, null, 0x1), await Http2Over(port, [(":scheme", ""), .. book]));
            Assert.Equal(0, Volatile.Read(ref drawn));
            Assert.Equal(new TlsAnswer(StatusCodes.Status200OK, null, null), await Http2Over(port, book));
            await application.StopAsync(Cancelled);
        }
    }

    // spec 15.12; transcoding 10.1: the row "An empty `:authority` beside a `host`, over HTTP/2" of
    // docs/support.md
    [Fact]
    public async Task Reads_over_HTTP_2_at_a_gateway_a_request_whose_empty_authority_comes_beside_a_host_by_that_host_as_Kestrel_hands_it_on()
    {
        (string, string)[] route = [(":method", "GET"), (":path", "/v1/books/2"), (":authority", "")];

        foreach (var hosts in new[] { new[] { "*" }, new[] { "bead.test" } })
        {
            await using var service = await TranscodingService.Start();
            await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { Hosts = hosts });
            var (application, port) = await MountedOverTls(gateway);

            await using (application)
            {
                // ! Kestrel drops an empty :authority and hands the request on with the host beside it
                // alone, which the gateway judges as any Host; Node's HTTP/2 and h2 reset its stream
                Assert.Equal((hosts[0], new TlsAnswer(200, null, null)), (hosts[0], await Http2Over(port, [.. route, ("host", "localhost")])));

                if (hosts[0] == "bead.test")
                {
                    Assert.Equal(new TlsAnswer(403, "host-refused", null), await Http2Over(port, [.. route, ("host", "elsewhere.test")]));
                }

                await application.StopAsync(Cancelled);
            }
        }
    }

    // spec 15.12
    [Fact]
    public async Task Resets_over_HTTP_2_the_stream_of_a_request_carrying_a_connection_specific_field_a_transfer_encoding_with_a_content_length_beside_it_or_none_a_keep_alive_a_proxy_connection_or_an_upgrade()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));

        // ! as Kestrel hands each on, which the gateway resets before its path is matched,
        // PROTOCOL_ERROR (RFC 9113 §8.2.2)
        (string, string)[][] carried =
        [
            [("transfer-encoding", "chunked")],
            [("transfer-encoding", "chunked"), ("content-length", "0")],
            [("transfer-encoding", "identity")],
            [("keep-alive", "timeout=5")],
            [("proxy-connection", "keep-alive")],
            [("upgrade", "websocket")],
        ];

        foreach (var fields in carried)
        {
            Assert.Equal((StatusCodes.Status200OK, 0x1, ""), await Http2Of(gateway, ("/nowhere", fields)));
        }

        // none of them, a route served
        Assert.Equal((StatusCodes.Status200OK, (int?)null, "{\"name\":\"2\",\"title\":\"A tale\"}"), await Http2Of(gateway, ("/v1/books/2", [])));
    }

    // spec 15.12: the row "A `connection` or a `te` other than `trailers`, over HTTP/2" of
    // docs/support.md
    [Fact]
    public async Task Ends_over_HTTP_2_the_session_of_a_request_carrying_a_connection_or_a_te_other_than_trailers_in_lower_case_GOAWAY_PROTOCOL_ERROR_as_Kestrel_does_and_serves_one_whose_te_is_trailers()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var drawn = 0;

        service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };

        var (application, port) = await MountedOverTls(gateway);

        await using (application)
        {
            (string, string)[] book = [(":method", "GET"), (":path", "/v1/books/2"), (":authority", $"127.0.0.1:{port}")];

            // ! Kestrel refuses each of its own before the gateway reads the request, a te compared
            // with trailers byte for byte, ending the session where the spec resets the stream (RFC
            // 9113 §5.4.1 lets it)
            (string, string)[] carried =
            [
                ("connection", "keep-alive"),
                ("connection", "close"),
                ("te", "gzip"),
                ("te", "trailers, gzip"),
                ("te", "Trailers"),
            ];

            foreach (var field in carried)
            {
                Assert.Equal((field, new TlsAnswer(null, null, null, 0x1)), (field, await Http2Over(port, [.. book, field])));
            }

            Assert.Equal(0, Volatile.Read(ref drawn));

            // a te of trailers, a route served
            Assert.Equal(new TlsAnswer(StatusCodes.Status200OK, null, null), await Http2Over(port, [.. book, ("te", "trailers")]));
            await application.StopAsync(Cancelled);
        }
    }

    // spec 15.12; transcoding 10.1; RFC 9112 §7.1; docs/support.md, a chunk size past 2³¹ − 1 over HTTP/1.1
    [Fact]
    public async Task Answers_400_unmarked_and_closes_a_chunk_size_past_what_Kestrel_holds()
    {
        var started = await Started();

        try
        {
            var port = started.Port;

            // * 2³¹, past the int Kestrel holds a chunk size in, on a socket that asks no close
            var came = Encoding.ASCII.GetString(await Received(port, Encoding.ASCII.GetBytes($"POST /api/Transcoding/echo HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n80000000\r\n            ")));

            // one answer, never the 200 Kestrel writes of a request left unanswered, its connection
            // closed behind it
            Assert.StartsWith("HTTP/1.1 400 ", came, StringComparison.Ordinal);
            Assert.Single(came.Split("HTTP/1.1 ").Skip(1));
            Assert.Contains("\r\nConnection: close\r\n", came, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("bead-refusal", came, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.1
    [Fact]
    public async Task Refuses_400_unmarked_a_Content_Length_beside_a_Transfer_Encoding_in_either_order_over_HTTP_1_0_too_and_closes_its_connection_before_a_request_smuggled_behind_it_is_read()
    {
        var started = await Started();

        try
        {
            var port = started.Port;

            // * a GET behind the chunked body, which the Content-Length covers and the
            // Transfer-Encoding leaves to be read as the next request (RFC 9112 §11.2)
            var body = $"2\r\n{{}}\r\n0\r\n\r\nGET /v1/books/2 HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\n\r\n";
            (string Version, string Framing)[] requests =
            [
                ("HTTP/1.1", $"transfer-encoding: chunked\r\ncontent-length: {body.Length}"),
                ("HTTP/1.1", $"content-length: {body.Length}\r\ntransfer-encoding: chunked"),
                ("HTTP/1.0", $"transfer-encoding: chunked\r\ncontent-length: {body.Length}"),
            ];

            foreach (var (version, framing) in requests)
            {
                var came = Encoding.ASCII.GetString(await Received(port, Encoding.ASCII.GetBytes($"POST /api/Transcoding/echo {version}\r\nhost: 127.0.0.1:{port}\r\ncontent-type: application/json\r\n{framing}\r\n\r\n{body}")));

                // one answer, its connection closed behind it
                Assert.StartsWith("HTTP/1.1 400 ", came, StringComparison.Ordinal);
                Assert.Single(came.Split("HTTP/1.1 ").Skip(1));
                Assert.Contains("\r\nConnection: close\r\n", came, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("bead-refusal", came, StringComparison.OrdinalIgnoreCase);
            }
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.1
    [Fact]
    public async Task Refuses_400_unmarked_an_HTTP_1_0_request_carrying_a_Transfer_Encoding_under_keep_alive_before_its_host_is_judged_and_closes_its_connection_before_a_request_pipelined_behind_it_is_read()
    {
        var started = await Started();

        try
        {
            var port = started.Port;

            foreach (var authority in new[] { $"127.0.0.1:{port}", "elsewhere.test" })
            {
                var came = await PipelinedOn(port, ("HTTP/1.0", authority, "transfer-encoding: chunked"));

                // one answer, unmarked, its connection closed behind it
                Assert.StartsWith("HTTP/1.1 400 ", came, StringComparison.Ordinal);
                Assert.Single(came.Split("HTTP/1.1 ").Skip(1));
                Assert.Contains("\r\nConnection: close\r\n", came, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("bead-refusal", came, StringComparison.OrdinalIgnoreCase);
            }
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.1
    [Fact]
    public async Task Refuses_400_unmarked_a_request_whose_Transfer_Encoding_lists_anything_after_its_first_chunked_in_one_line_or_two_an_empty_element_among_it_before_its_host_is_judged_and_closes_its_connection_before_a_request_pipelined_behind_it_is_read()
    {
        var started = await Started();

        try
        {
            var own = $"127.0.0.1:{started.Port}";

            // ! Kestrel hands each on, the body read by its final chunked, which the gateway refuses
            (string Authority, string Codings)[] requests =
            [
                (own, "transfer-encoding: chunked, chunked"),
                (own, "transfer-encoding: chunked\r\ntransfer-encoding: chunked"),
                (own, "transfer-encoding: Chunked, CHUNKED"),
                (own, "transfer-encoding: chunked, gzip, chunked"),
                (own, "transfer-encoding: chunked,"),
                ("elsewhere.test", "transfer-encoding: chunked, chunked"),
                ("elsewhere.test", "transfer-encoding: chunked ,  "),
            ];

            foreach (var (authority, codings) in requests)
            {
                var came = await PipelinedOn(started.Port, ("HTTP/1.1", authority, codings));

                // one answer, unmarked, its connection closed behind it
                Assert.StartsWith("HTTP/1.1 400 ", came, StringComparison.Ordinal);
                Assert.Single(came.Split("HTTP/1.1 ").Skip(1));
                Assert.Contains("\r\nConnection: close\r\n", came, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("bead-refusal", came, StringComparison.OrdinalIgnoreCase);
            }
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.1; RFC 9112 §6.1
    [Fact]
    public async Task Refuses_400_unmarked_a_request_whose_Transfer_Encoding_lists_a_coding_before_its_chunked_in_one_line_or_two_before_its_host_is_judged_and_closes_its_connection_before_a_request_pipelined_behind_it_is_read()
    {
        var started = await Started();
        var drawn = 0;

        started.Service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };

        try
        {
            var own = $"127.0.0.1:{started.Port}";
            var coded = GzipOf("{}"u8.ToArray());

            // * a body still gzip-coded once its chunks are read, which no side decodes
            byte[] gzipped = [.. Encoding.ASCII.GetBytes($"{coded.Length:x}\r\n"), .. coded, .. "\r\n0\r\n\r\n"u8];
            byte[] plain = [.. "2\r\n{}\r\n0\r\n\r\n"u8];

            // ! Kestrel hands each on, the body read by its final chunked and still coded, which the
            // gateway refuses
            (string Authority, string Codings, byte[] Chunks)[] requests =
            [
                (own, "transfer-encoding: gzip, chunked", gzipped),
                (own, "transfer-encoding: x-unknown, chunked", plain),
                (own, "transfer-encoding: gzip\r\ntransfer-encoding: chunked", gzipped),
                ("elsewhere.test", "transfer-encoding: gzip, chunked", gzipped),
            ];

            foreach (var (authority, codings, chunks) in requests)
            {
                var head = Encoding.ASCII.GetBytes($"POST /api/Transcoding/echo HTTP/1.1\r\nhost: {authority}\r\ncontent-type: application/json\r\nconnection: keep-alive\r\n{codings}\r\n\r\n");
                var pipelined = Encoding.ASCII.GetBytes($"GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n");
                var came = Encoding.ASCII.GetString(await Received(started.Port, [.. head, .. chunks, .. pipelined]));
                var fields = came.Split("\r\n\r\n")[0];

                // one answer, unmarked, with none of the fields every response on the path carries,
                // its connection closed behind it
                Assert.StartsWith("HTTP/1.1 400 ", came, StringComparison.Ordinal);
                Assert.Single(came.Split("HTTP/1.1 ").Skip(1));
                Assert.Contains("\r\nConnection: close\r\n", came, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("bead-refusal", fields, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("\r\ncache-control:", fields, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("\r\nvary:", fields, StringComparison.OrdinalIgnoreCase);
            }

            // no route served
            Assert.Equal(0, Volatile.Read(ref drawn));
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.1; RFC 9112 §6.3
    [Fact]
    public async Task Refuses_400_unmarked_a_Transfer_Encoding_whose_final_coding_is_not_chunked_gzip_or_identity_and_closes_its_connection_before_a_request_pipelined_behind_it_is_read()
    {
        var started = await Started();
        var drawn = 0;

        started.Service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };

        try
        {
            var own = $"127.0.0.1:{started.Port}";

            // ! Kestrel refuses each of its own before the gateway reads it, a chunked body behind it
            foreach (var codings in (string[])["transfer-encoding: gzip", "transfer-encoding: identity"])
            {
                var came = await PipelinedOn(started.Port, ("HTTP/1.1", own, codings));

                // one answer, unmarked, its connection closed behind it
                Assert.StartsWith("HTTP/1.1 400 ", came, StringComparison.Ordinal);
                Assert.Single(came.Split("HTTP/1.1 ").Skip(1));
                Assert.Contains("\r\nConnection: close\r\n", came, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("bead-refusal", came, StringComparison.OrdinalIgnoreCase);
            }

            // no route served
            Assert.Equal(0, Volatile.Read(ref drawn));
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12: a socket of its own listener with no answer under way reads a head whole
    // within its headers timeout, or is closed
    [Fact]
    public async Task Closes_a_kept_alive_socket_idle_past_headers_timeout_at_its_own_listener_without_another_response()
    {
        var started = await Started((options) =>
        {
            return options with { HeadersTimeout = TimeSpan.FromSeconds(1) };
        });

        try
        {
            using var socket = await Opened(started.Port, Encoding.ASCII.GetBytes(
                $"GET /v1/books/2 HTTP/1.1\r\nhost: 127.0.0.1:{started.Port}\r\n\r\n"));
            var reader = new Exchanges.Reader(socket);
            var head = await reader.ReadHead().WaitAsync(Patience, Cancelled);

            await reader.ReadBody(head).WaitAsync(Patience, Cancelled);
            var idle = Stopwatch.StartNew();

            Assert.Equal(200, head.Status);

            // nothing more read: its end past its time from its answer, and within 5 seconds of it
            Assert.Empty(await reader.UntilEnd().WaitAsync(Patience, Cancelled));
            Assert.InRange(idle.Elapsed, TimeSpan.FromMilliseconds(900), TimeSpan.FromMilliseconds(5000));
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12
    [Fact]
    public async Task Holds_a_kept_alive_socket_at_its_own_listener_to_keep_alive_timeout_and_one_silent_from_its_open_to_headers_timeout()
    {
        var started = await Started((options) =>
        {
            return options with { HeadersTimeout = TimeSpan.FromSeconds(10), KeepAliveTimeout = TimeSpan.FromSeconds(1) };
        });

        try
        {
            var asked = Encoding.ASCII.GetBytes($"GET /v1/books/2 HTTP/1.1\r\nhost: 127.0.0.1:{started.Port}\r\n\r\n");
            using var silent = await Opened(started.Port, []);
            using var kept = await Opened(started.Port, asked);
            var reader = new Exchanges.Reader(kept);
            var head = await reader.ReadHead().WaitAsync(Patience, Cancelled);

            await reader.ReadBody(head).WaitAsync(Patience, Cancelled);
            var idle = Stopwatch.StartNew();

            Assert.Equal(200, head.Status);
            Assert.Empty(await reader.UntilEnd().WaitAsync(Patience, Cancelled));
            Assert.InRange(idle.Elapsed, TimeSpan.FromMilliseconds(900), TimeSpan.FromMilliseconds(5000));

            // the other, open past its keep-alive timeout, spec 15.12's 2 seconds, Kestrel's
            // heartbeat and half a second more, takes its first request
            await Task.Delay(TimeSpan.FromMilliseconds(4500), Cancelled);
            await silent.SendAsync(asked, Cancelled);
            Assert.Equal(200, (await new Exchanges.Reader(silent).ReadHead().WaitAsync(Patience, Cancelled)).Status);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12
    [Fact]
    public async Task Gives_a_head_begun_behind_the_answer_to_a_call_with_a_body_its_headers_timeout_at_its_own_listener()
    {
        var started = await Started((options) =>
        {
            return options with
            {
                HeadersTimeout = TimeSpan.FromSeconds(6),
                KeepAliveTimeout = TimeSpan.FromSeconds(1),
                Timeout = TimeSpan.FromSeconds(1),
            };
        });

        try
        {
            using var socket = await Opened(started.Port, Encoding.ASCII.GetBytes($"POST /api/Transcoding/hang HTTP/1.1\r\nhost: 127.0.0.1:{started.Port}\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{{}}"));
            var reader = new Exchanges.Reader(socket);

            await Until(() =>
            {
                return started.Service.Hanging == 1;
            });
            await socket.SendAsync("GET /v1/books/2 HTTP"u8.ToArray(), Cancelled);
            var ended = await reader.ReadHead().WaitAsync(Patience, Cancelled);

            await reader.ReadBody(ended).WaitAsync(Patience, Cancelled);
            var answered = Stopwatch.StartNew();
            var late = await reader.ReadHead().WaitAsync(Patience, Cancelled);

            Assert.Equal((504, 408), (ended.Status, late.Status));
            // past its keep-alive timeout, 15.12's 2 seconds, a platform's check and a second more
            Assert.True(answered.Elapsed > TimeSpan.FromSeconds(5), $"{answered.Elapsed}: its keep-alive timeout's");
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.1: the row "A signed `Content-Length`" of docs/support.md
    [Fact]
    public async Task Serves_a_body_under_a_signed_Content_Length_plus_2_as_Kestrel_does()
    {
        var started = await Started();

        try
        {
            // ! Kestrel reads a sign before the digits as the number, where RFC 9110 §8.6 holds a
            // length to digits alone, and the gateway reads the 2 octets it frames
            var answered = await Exchanged(started.Port, Encoding.ASCII.GetBytes(
                $"POST /api/Transcoding/echo HTTP/1.1\r\nhost: 127.0.0.1:{started.Port}\r\ncontent-type: application/json\r\ncontent-length: +2\r\nconnection: close\r\n\r\n{{}}"));

            Assert.Equal((200, "{}"), (answered.Status, answered.Body));

            // * -0 frames an empty JSON body; its problem leaves the socket available for a canary
            using var socket = await Opened(started.Port, Encoding.ASCII.GetBytes(
                $"POST /api/Transcoding/echo HTTP/1.1\r\nhost: 127.0.0.1:{started.Port}\r\ncontent-type: application/json\r\ncontent-length: -0\r\n\r\n"));
            var reader = new Exchanges.Reader(socket);
            var head = await reader.ReadHead().WaitAsync(Patience, Cancelled);
            var body = await reader.ReadBody(head).WaitAsync(Patience, Cancelled);

            Assert.Equal(400, head.Status);
            Assert.Equal("application/problem+json", head.Fields["content-type"]);
            Assert.Equal(157, body.Length);
            Assert.DoesNotContain("close", head.Fields.GetValueOrDefault("connection", ""), StringComparison.OrdinalIgnoreCase);
            using var problem = JsonDocument.Parse(body);

            Assert.Equal("PAYLOAD_UNDECODABLE", problem.RootElement.GetProperty("title").GetString());
            Assert.Equal(400, problem.RootElement.GetProperty("status").GetInt32());
            await socket.SendAsync(Encoding.ASCII.GetBytes(
                $"GET /v1/books/2 HTTP/1.1\r\nhost: 127.0.0.1:{started.Port}\r\n\r\n"), Cancelled);
            var canary = await reader.ReadHead().WaitAsync(Patience, Cancelled);

            Assert.Equal(200, canary.Status);
            Assert.Equal("{\"name\":\"2\",\"title\":\"A tale\"}", Encoding.UTF8.GetString(await reader.ReadBody(canary).WaitAsync(Patience, Cancelled)));
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.1, 10.2; RFC 9112 §9.6
    [Fact]
    public async Task Serves_no_request_pipelined_behind_an_answer_that_closes_its_connection_whatever_closes_it_and_closes_that_connection()
    {
        var started = await Started((options) =>
        {
            return options with { MaximumBodyBytes = 16 };
        });
        var drawn = 0;

        started.Service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };

        try
        {
            var own = $"127.0.0.1:{started.Port}";
            var echo = $"POST /api/Transcoding/echo HTTP/1.1\r\nhost: {own}\r\ncontent-type: application/json\r\n";
            var body = "{\"aString\":\"0123\"}";

            (string First, int Status)[] requests =
            [
                // a refusal of a request that declares a body, whatever of it came, its connection
                // closed in stages
                ("POST /api/Transcoding/echo HTTP/1.1\r\nhost: elsewhere.test\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}", 403),
                // a body declared past MaximumBodyBytes, then one past it as it comes
                ($"{echo}content-length: {body.Length}\r\n\r\n{body}", 413),
                ($"{echo}transfer-encoding: chunked\r\n\r\n12\r\n{body}\r\n0\r\n\r\n", 413),
            ];

            foreach (var (first, status) in requests)
            {
                var came = Encoding.ASCII.GetString(await Received(started.Port, Encoding.ASCII.GetBytes($"{first}GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n")));

                // one answer, which closes its connection
                Assert.StartsWith($"HTTP/1.1 {status} ", came, StringComparison.Ordinal);
                Assert.Single(came.Split("HTTP/1.1 ").Skip(1));
                Assert.Contains("\r\nConnection: close\r\n", came, StringComparison.OrdinalIgnoreCase);
            }

            // no call made
            Assert.Equal(0, Volatile.Read(ref drawn));
        }
        finally
        {
            await Stopped(started);
        }
    }

    // RFC 9112 §9.3
    [Fact]
    public async Task Serves_a_request_pipelined_behind_an_answer_that_keeps_its_connection_in_its_turn()
    {
        var started = await Started();

        try
        {
            var asked = $"GET /v1/books/2 HTTP/1.1\r\nhost: 127.0.0.1:{started.Port}\r\n\r\n";

            using var socket = await Opened(started.Port, Encoding.ASCII.GetBytes(asked + asked));
            var came = new StringBuilder();
            var buffer = new byte[65_536];

            while (came.ToString().Split("HTTP/1.1 ").Length < 3 || !came.ToString().EndsWith('}'))
            {
                var count = await socket.ReceiveAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

                Assert.NotEqual(0, count);
                came.Append(Encoding.ASCII.GetString(buffer, 0, count));
            }

            // the book, twice, each kept alive
            Assert.Equal(["200", "200"], came.ToString().Split("HTTP/1.1 ").Skip(1).Select((answer) =>
            {
                return answer[..3];
            }));
            Assert.DoesNotContain("connection: close", came.ToString(), StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.1; RFC 9112 §3.2; RFC 3986 §3.2.2
    [Fact]
    public async Task Answers_400_unmarked_a_Host_whose_brackets_hold_no_IPv6_address_and_closes_its_connection_whatever_its_hosts()
    {
        foreach (var hosts in new[] { "*", "api.example" })
        {
            var started = await Started((options) =>
            {
                return options with { Hosts = [hosts] };
            });

            try
            {
                foreach (var authority in new[] { "[abcd]", "[1234]", "[:::::]", "[::1::2]", "[12345::1]", "[::1.2.3]", "[::1.2.3.04]", "[ffff]:0" })
                {
                    var (status, fields, body) = await Exchanged(started.Port, Encoding.ASCII.GetBytes($"GET /v1/books/2 HTTP/1.1\r\nhost: {authority}\r\n\r\n"));

                    Assert.Equal((hosts, authority, 400, false, false, ""), (hosts, authority, status, fields.ContainsKey("bead-refusal"), fields.ContainsKey("cache-control"), body));
                }

                // brackets that hold one are a host
                Assert.Equal(200, (await Exchanged(started.Port, "GET /v1/books/2 HTTP/1.1\r\nhost: [::1.2.3.4]\r\nconnection: close\r\n\r\n"u8.ToArray())).Status);
            }
            finally
            {
                await Stopped(started);
            }
        }
    }

    // RFC 9112 §3.2; spec 15.12; transcoding 10.1
    [Fact]
    public async Task Serves_at_a_gateway_no_request_whose_target_is_in_none_of_HTTP_s_four_forms()
    {
        var started = await Started();

        try
        {
            // ! Kestrel reads a name with no path as the authority-form CONNECT alone takes (RFC 9112
            // §3.2.3), and answers it 405 naming CONNECT; the others 400, each before the gateway
            (string Target, int Status, string? Allow)[] targets =
            [
                ("http:localhost/", 400, null),
                ("localhost/", 400, null),
                ("?x", 400, null),
                ("localhost:80", 405, "CONNECT"),
                ("x:y", 405, "CONNECT"),
                ("mailto:a@b", 405, "CONNECT"),
                ("a", 405, "CONNECT"),
            ];

            foreach (var expected in targets)
            {
                var (status, fields, _) = await Exchanged(started.Port, Encoding.ASCII.GetBytes($"GET {expected.Target} HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n"));

                Assert.Equal((expected, false), ((expected.Target, status, fields.GetValueOrDefault("allow")), fields.ContainsKey("bead-refusal")));
            }

            Assert.Equal(200, (await Exchanged(started.Port, "GET http://localhost/v1/books/2 HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n"u8.ToArray())).Status);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.1; RFC 9110 §8.6
    [Fact]
    public async Task Answers_400_unmarked_a_Content_Length_past_2_63_1_before_its_host_is_judged_and_closes_its_connection()
    {
        var started = await Started();

        try
        {
            string RequestOf(string length, string close)
            {
                return $"POST /api/Transcoding/echo HTTP/1.1\r\nhost: evil.example\r\ncontent-type: application/json\r\ncontent-length: {length}\r\n{close}\r\n";
            }

            // ! 2⁶³ − 1, its close asked, from a host the gateway does not take: Kestrel keeps the
            // connection of a length it counts to read the body it declares, so its head alone is read
            using (var socket = await Opened(started.Port, Encoding.ASCII.GetBytes(RequestOf("9223372036854775807", "connection: close\r\n"))))
            {
                var head = (await ReadUntil(socket, "\r\n\r\n")).Split("\r\n");

                Assert.Equal("HTTP/1.1 403 Forbidden", head[0]);
                Assert.Contains("bead-refusal: host-refused", head, StringComparer.OrdinalIgnoreCase);
            }

            var answers = new List<(string Length, int Status, string? Refusal, string Path, string Body)>();
            string[] lengths =
            [
                "9223372036854775808",
                "00009223372036854775808",
                "9999999999999999999",
                "18446744073709551614",
                "18446744073709551615",
                "18446744073709551616",
                "99999999999999999999999",
            ];

            // 2⁶³ in 19 digits and in 23, 19 nines, 2⁶⁴ − 2, 2⁶⁴ − 1, 2⁶⁴ and 23 nines, on a route,
            // each read to its socket's close
            foreach (var length in lengths)
            {
                var (status, fields, body) = await Exchanged(started.Port, Encoding.ASCII.GetBytes(RequestOf(length, "")));
                var path = string.Join(" ", ((string[])["cache-control", "x-content-type-options", "vary"]).Where(fields.ContainsKey));

                answers.Add((length, status, fields.GetValueOrDefault("bead-refusal"), path, body));
            }

            // Kestrel counts to 2⁶³ − 1, and answers its own 400 past it before the gateway reads the request
            Assert.Equal(lengths.Select((length) =>
            {
                return (length, 400, (string?)null, "", "");
            }), answers);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.2; RFC 9112 §9.3
    [Fact]
    public async Task Stops_reading_requests_pipelined_behind_a_stream_and_keeps_its_socket()
    {
        // ! a stream's heartbeat finds its client gone: Kestrel, which stopped reading, never reads
        // its close, and the gateway's stop would wait on the stream
        var started = await Started((options) =>
        {
            return options with { Heartbeat = TimeSpan.FromMilliseconds(100) };
        });

        try
        {
            var own = $"127.0.0.1:{started.Port}";

            // * a stream that never ends, then requests pipelined behind it, a thousand a send
            using var socket = await Opened(started.Port, Encoding.ASCII.GetBytes($"GET /v1/watch HTTP/1.1\r\nhost: {own}\r\naccept: text/event-stream\r\n\r\n"));
            var taken = await Taken(socket, Encoding.ASCII.GetBytes(string.Concat(Enumerable.Repeat($"GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n", 1_000))));

            // what it took bounded, its socket kept, and the gateway still serves
            Assert.True(taken < MostTaken, $"{taken} octets taken");
            Assert.True(IsKept(socket), "its socket ended or reset");
            Assert.Equal(200, (await Exchanged(started.Port, Encoding.ASCII.GetBytes($"GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\nconnection: close\r\n\r\n"))).Status);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.2; RFC 9112 §9.3
    [Fact]
    public async Task Answers_every_request_pipelined_behind_a_call_in_its_turn_once_its_timeout_ends_it_and_keeps_its_socket()
    {
        // ! the timeout bounds each of the 6,001 calls, the books' too: at 500 ms, a pause of the
        // runner under coverage timed one book out on CI, so it leaves them room
        var started = await Started((options) =>
        {
            return options with { Timeout = TimeSpan.FromSeconds(2) };
        });

        try
        {
            var own = $"127.0.0.1:{started.Port}";
            var book = $"GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n";

            using var socket = await Opened(started.Port, Encoding.ASCII.GetBytes($"POST /api/Transcoding/hang HTTP/1.1\r\nhost: {own}\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{{}}"));
            var reader = new Exchanges.Reader(socket);

            await Until(() =>
            {
                return started.Service.Hanging == 1;
            });

            // * 6,000 requests pipelined behind the call in one write, from a task of their own,
            // read all the while: a write the gateway does not take never holds the reads up
            var writing = Task.Run(
                async () =>
                {
                    await socket.SendAsync(Encoding.ASCII.GetBytes(string.Concat(Enumerable.Repeat(book, 6_000))), Cancelled);
                },
                Cancelled);
            var statuses = new List<int>();

            for (var index = 0; index < 6_001; index += 1)
            {
                var head = await reader.ReadHead().WaitAsync(Patience, Cancelled);

                await reader.ReadBody(head).WaitAsync(Patience, Cancelled);
                statuses.Add(head.Status);
            }

            // the call's 504 at its timeout, then each book, in turn
            Assert.Equal([504, .. Enumerable.Repeat(200, 6_000)], statuses);
            await writing;

            // one more, on the same socket
            await socket.SendAsync(Encoding.ASCII.GetBytes(book), Cancelled);
            Assert.Equal(200, (await reader.ReadHead().WaitAsync(Patience, Cancelled)).Status);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 8.6
    [Fact]
    public async Task Frees_the_place_of_a_stream_within_two_heartbeats_once_its_client_leaves_with_a_request_pipelined_behind_it()
    {
        var heartbeat = TimeSpan.FromMilliseconds(250);
        var started = await Started((options) =>
        {
            return options with { MaximumConnectionsPerAddress = 1, Heartbeat = heartbeat };
        });

        try
        {
            var own = $"127.0.0.1:{started.Port}";
            var watch = $"GET /v1/watch HTTP/1.1\r\nhost: {own}\r\naccept: text/event-stream\r\n\r\n";

            // * a stream, then a request pipelined behind it in the same write, its client gone once
            // the stream began
            using (var socket = await Opened(started.Port, Encoding.ASCII.GetBytes($"{watch}GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n")))
            {
                await ReadUntil(socket, "data: {}\n\n");
            }

            var left = TimeProvider.System.GetTimestamp();
            HttpResponseMessage? second = null;

            // a second stream from the same address, refused busy until the first one's place is freed
            try
            {
                while (second?.StatusCode != HttpStatusCode.OK && TimeProvider.System.GetElapsedTime(left) < Patience)
                {
                    second?.Dispose();

                    var request = new HttpRequestMessage(HttpMethod.Get, "/v1/watch");

                    request.Headers.Accept.ParseAdd("text/event-stream");
                    second = await started.Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, Cancelled);
                }

                var freedWithin = TimeProvider.System.GetElapsedTime(left);

                Assert.Equal(HttpStatusCode.OK, second?.StatusCode);
                Assert.True(freedWithin <= (2 * heartbeat) + TimeSpan.FromSeconds(1), $"freed in {freedWithin.TotalMilliseconds} ms");
            }
            finally
            {
                second?.Dispose();
            }
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.2; RFC 9112 §9.5
    [Fact]
    public async Task Keeps_its_connection_behind_a_refusal_of_a_request_that_declares_no_body_first_on_its_socket_and_serves_the_request_behind_it()
    {
        var started = await Started();

        try
        {
            var own = $"127.0.0.1:{started.Port}";

            (string First, string Status)[] requests =
            [
                ("GET /v1/books/2 HTTP/1.1\r\nhost: elsewhere.test\r\n\r\n", "403"),
                ($"GET /v1/nowhere HTTP/1.1\r\nhost: {own}\r\n\r\n", "404"),
                ($"DELETE /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n", "405"),
                ($"POST /api/Transcoding/echo HTTP/1.1\r\nhost: {own}\r\ncontent-length: 0\r\n\r\n", "415"),
            ];

            foreach (var (first, status) in requests)
            {
                using var socket = await Opened(started.Port, Encoding.ASCII.GetBytes($"{first}GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n"));
                var came = await ReadUntil(socket, "A tale");

                // the refusal, kept alive, then the book
                Assert.Equal([status, "200"], came.Split("HTTP/1.1 ").Skip(1).Select((answer) =>
                {
                    return answer[..3];
                }));
                Assert.DoesNotContain("connection: close", came, StringComparison.OrdinalIgnoreCase);
            }
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.2; RFC 9112 §9.6
    [Fact]
    public async Task Closes_in_stages_a_refusal_of_a_body_still_coming_its_client_reading_the_refusal_as_it_goes_on_sending()
    {
        var started = await Started((options) =>
        {
            return options with { MaximumBodyBytes = 16 };
        });

        try
        {
            var own = $"127.0.0.1:{started.Port}";
            var echo = $"POST /api/Transcoding/echo HTTP/1.1\r\nhost: {own}\r\ncontent-type: application/json\r\n";
            var more = new string('a', 64);

            (string Head, string Each, string Status)[] requests =
            [
                // a refusal of its own before the body, a body declared past MaximumBodyBytes, then
                // one past it as it comes
                ("POST /api/Transcoding/echo HTTP/1.1\r\nhost: elsewhere.test\r\ncontent-type: application/json\r\ncontent-length: 1000000\r\n\r\n", more, "403"),
                ($"{echo}content-length: 1000000\r\n\r\n", more, "413"),
                ($"{echo}transfer-encoding: chunked\r\n\r\n", $"40\r\n{more}\r\n", "413"),
            ];

            foreach (var (head, each, status) in requests)
            {
                var (came, closedWithin) = await RefusedAsItSends(started.Port, (head, each));

                // the refusal whole, which closes its connection, then its close within the
                // linger's 2 s
                Assert.StartsWith($"HTTP/1.1 {status} ", came, StringComparison.Ordinal);
                Assert.Contains("\r\nConnection: close\r\n", came, StringComparison.OrdinalIgnoreCase);
                Assert.True(closedWithin < TimeSpan.FromSeconds(4), $"{status} closed past 4 s: {closedWithin}");
            }
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.2; RFC 9112 §9.3, §9.6
    [Fact]
    public async Task Serves_no_request_pipelined_behind_a_stream_asked_over_HTTP_1_0_kept_alive_whose_head_closes_its_connection_for_want_of_a_length()
    {
        var started = await Started();
        var drawn = 0;

        started.Service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };

        try
        {
            var own = $"127.0.0.1:{started.Port}";

            using var socket = await Opened(started.Port, Encoding.ASCII.GetBytes(
                $"GET /v1/watch HTTP/1.0\r\nhost: {own}\r\naccept: text/event-stream\r\nconnection: keep-alive\r\n\r\n" +
                $"GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n"));
            var came = await ReadUntil(socket, "\r\n\r\n");

            // * the request behind given its time
            await Task.Delay(TimeSpan.FromMilliseconds(200), TimeProvider.System, Cancelled);

            // the stream's head, which closes its connection, and its call alone
            Assert.Matches(@"^HTTP/1\.[01] 200 ", came);
            Assert.Contains("connection: close", came, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("keep-alive", came, StringComparison.OrdinalIgnoreCase);
            Assert.Equal(1, Volatile.Read(ref drawn));
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 8.1, 8.3, 11.1; RFC 9110 §8.6; RFC 9112 §9.3
    [Fact]
    public async Task Keeps_an_HTTP_1_0_connection_kept_alive_behind_an_answer_of_no_length_a_HEAD_of_a_stream_a_204_or_a_304_and_serves_the_request_behind_it()
    {
        var started = await Started();

        try
        {
            var own = $"127.0.0.1:{started.Port}";
            var behind = $"GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n";
            var kept = $"HTTP/1.0\r\nhost: {own}\r\nconnection: keep-alive\r\n";
            var stream = "accept: text/event-stream\r\n";

            (string First, string Status)[] requests =
            [
                ($"HEAD /v1/watch {kept}{stream}\r\n", "200"),
                ($"GET /v1/watch {kept}{stream}last-event-id: 3\r\n\r\n", "204"),
                ($"GET /openapi.json {kept}if-none-match: *\r\n\r\n", "304"),
            ];

            foreach (var (first, status) in requests)
            {
                using var socket = await Opened(started.Port, Encoding.ASCII.GetBytes(first + behind));
                var came = await ReadUntil(socket, "A tale");

                // the answer of no length, kept alive, then the book
                Assert.Equal([status, "200"], Regex.Matches(came, @"HTTP/1\.[01] (\d{3}) ").Select((match) =>
                {
                    return match.Groups[1].Value;
                }));
                Assert.DoesNotContain("connection: close", came, StringComparison.OrdinalIgnoreCase);
            }

            // one that does not ask it kept alive, closed behind its head
            var alone = Encoding.ASCII.GetString(await Received(started.Port, Encoding.ASCII.GetBytes(
                $"HEAD /v1/watch HTTP/1.0\r\nhost: {own}\r\naccept: text/event-stream\r\n\r\n{behind}")));

            Assert.Matches(@"^HTTP/1\.[01] 200 ", alone);
            Assert.Single(Regex.Matches(alone, @"HTTP/1\.[01] \d{3} "));
            Assert.DoesNotContain("keep-alive", alone, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; RFC 9112 §9.6
    [Fact]
    public async Task Answers_a_request_that_carries_close_with_its_own_answer_and_reads_nothing_behind_it()
    {
        var started = await Started();

        try
        {
            var own = $"127.0.0.1:{started.Port}";

            (string First, int Status)[] requests =
            [
                ($"GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\nconnection: close\r\n\r\n", 200),
                ($"POST /api/Transcoding/echo HTTP/1.1\r\nhost: {own}\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{{}}", 200),
                ("GET /v1/books/2 HTTP/1.1\r\nhost: elsewhere.test\r\nconnection: close\r\n\r\n", 403),
            ];

            foreach (var (first, status) in requests)
            {
                var came = Encoding.ASCII.GetString(await Received(started.Port, Encoding.ASCII.GetBytes($"{first}GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n")));

                // its own answer alone, which closes its connection
                Assert.StartsWith($"HTTP/1.1 {status} ", came, StringComparison.Ordinal);
                Assert.Single(came.Split("HTTP/1.1 ").Skip(1));
                Assert.Contains("\r\nConnection: close\r\n", came, StringComparison.OrdinalIgnoreCase);
            }
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; the row "A `Content-Length` HTTP refuses, over HTTP/2" of docs/support.md
    [Fact]
    public async Task Ends_over_HTTP_2_the_session_of_a_request_whose_Content_Length_names_one_number_twice_GOAWAY_PROTOCOL_ERROR_as_Kestrel_does()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var (application, port) = await MountedOverTls(gateway);
        var drawn = 0;

        service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };

        await using (application)
        {
            foreach (var lengths in (string[][])[["0", "0"], ["0", "00"]])
            {
                (string, string)[] fields = [(":method", "GET"), (":path", "/v1/books/2"), (":authority", $"127.0.0.1:{port}"), .. lengths.Select((length) =>
                {
                    return ("content-length", length);
                })];

                Assert.Equal(new TlsAnswer(null, null, null, 0x1), await Http2Over(port, fields));
            }

            Assert.Equal(0, Volatile.Read(ref drawn));
            Assert.Equal(new TlsAnswer(200, null, null), await Http2Over(port, [(":method", "GET"), (":path", "/v1/books/2"), (":authority", $"127.0.0.1:{port}"), ("content-length", "0")]));
            await application.StopAsync(Cancelled);
        }
    }

    // spec 15.12; transcoding 10.1; RFC 9110 §8.6
    [Fact]
    public async Task Ends_over_HTTP_2_the_session_of_a_request_whose_Content_Length_passes_2_63_1_GOAWAY_PROTOCOL_ERROR_as_Kestrel_does()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var (application, port) = await MountedOverTls(gateway);
        var drawn = 0;

        service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };

        await using (application)
        {
            foreach (var length in (string[])["9223372036854775808", "9999999999999999999", "00009223372036854775808"])
            {
                await using var wire = await TlsWire.Open(port, (Certificate.Value, SslApplicationProtocol.Http2));

                // * its body never comes: Kestrel refuses the length with no END_STREAM mismatch
                Assert.Equal(new TlsAnswer(null, null, null, 0x1), await wire.AskOpen([(":method", "POST"), (":path", "/api/Transcoding/echo"), (":authority", $"127.0.0.1:{port}"), ("content-type", "application/json"), ("content-length", length)]));
            }

            Assert.Equal(0, Volatile.Read(ref drawn));
            await application.StopAsync(Cancelled);
        }
    }

    // what the gateway answers an echo of the version, the authority and the Transfer-Encoding given,
    // on a socket it asks kept alive, a GET pipelined behind its chunked body: everything that came,
    // to the socket's close
    private static async Task<string> PipelinedOn(int port, (string Version, string Authority, string Codings) request)
    {
        var (version, authority, codings) = request;
        var octets = $"POST /api/Transcoding/echo {version}\r\nhost: {authority}\r\ncontent-type: application/json\r\nconnection: keep-alive\r\n{codings}\r\n\r\n2\r\n{{}}\r\n0\r\n\r\nGET /v1/books/2 HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\n\r\n";

        return Encoding.ASCII.GetString(await Received(port, Encoding.ASCII.GetBytes(octets)));
    }

    // the bytes given, gzip-coded (RFC 1952)
    private static byte[] GzipOf(byte[] bytes)
    {
        using var coded = new MemoryStream();

        using (var gzip = new GZipStream(coded, CompressionLevel.Optimal, leaveOpen: true))
        {
            gzip.Write(bytes);
        }

        return coded.ToArray();
    }

    // what the gateway answers an exchange over HTTP/2 of the target and the fields given: its status,
    // the code its stream was reset with, none when it was not, and its body
    private static async Task<(int Status, int? Reset, string Body)> Http2Of(HttpGateway gateway, (string Target, (string Name, string Value)[] Fields) request)
    {
        var context = new DefaultHttpContext();
        var reset = new ResetFeature();
        var body = new MemoryStream();

        context.Request.Method = "GET";
        context.Request.Protocol = "HTTP/2";
        context.Request.Host = new HostString("127.0.0.1");
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = request.Target;
        context.Features.Set<IHttpResetFeature>(reset);
        context.Response.Body = body;

        foreach (var (name, value) in request.Fields)
        {
            context.Request.Headers.Append(name, value);
        }

        await gateway.Answer(context);

        return (context.Response.StatusCode, reset.Code, Encoding.UTF8.GetString(body.ToArray()));
    }

    // a stream's reset, as Kestrel's feature takes it: the code it was reset with
    private sealed class ResetFeature : IHttpResetFeature
    {
        public int? Code { get; private set; }

        public void Reset(int errorCode)
        {
            Code = errorCode;
        }
    }

    // a self-signed certificate for 127.0.0.1, which a client trusts alone
    private static readonly Lazy<X509Certificate2> Certificate = new(() =>
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var request = new CertificateRequest("CN=127.0.0.1", key, HashAlgorithmName.SHA256);
        var names = new SubjectAlternativeNameBuilder();

        names.AddIpAddress(IPAddress.Loopback);
        request.CertificateExtensions.Add(names.Build());

        using var made = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(1));

        // imported again, so SslStream can use its key on Windows
        return X509CertificateLoader.LoadPkcs12(made.Export(X509ContentType.Pfx), null);
    });

    // a gateway mapped as the fallback of an application of Kestrel's over TLS, HTTP/2 offered by
    // ALPN beside HTTP/1.1, as Kestrel reads a request before the gateway does; and the port it
    // listens on
    private static async Task<(WebApplication Application, int Port)> MountedOverTls(HttpGateway gateway)
    {
        var builder = WebApplication.CreateSlimBuilder();

        builder.Logging.ClearProviders();
        builder.WebHost.UseKestrel((kestrel) =>
        {
            kestrel.Listen(IPAddress.Loopback, 0, (listen) =>
            {
                listen.Protocols = HttpProtocols.Http1AndHttp2;
                listen.UseHttps(Certificate.Value);
            });
        });

        var application = builder.Build();

        application.MapBeadGateway(gateway);
        await application.StartAsync(Cancelled);

        return (application, new Uri(application.Urls.First()).Port);
    }

    // one request over HTTP/2 of the fields given, written by hand on a socket of its own over TLS:
    // its answer, its reset, or the end of its session
    private static async Task<TlsAnswer> Http2Over(int port, (string Name, string Value)[] fields)
    {
        await using var wire = await TlsWire.Open(port, (Certificate.Value, SslApplicationProtocol.Http2));

        return await wire.Ask(fields);
    }

    [Fact]
    public async Task Answers_as_the_endpoint_an_application_maps_and_a_caller_of_no_address_as_local()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var drawn = new List<string>();

        service.Memory.Connection += (handle) =>
        {
            lock (drawn)
            {
                drawn.Add(handle);
            }
        };

        // * mapped as the application's fallback: what no other endpoint answers; a C# gateway may
        // listen on its own too, where the TypeScript side's built with no createServer listens on none
        var builder = WebApplication.CreateSlimBuilder();

        builder.Logging.ClearProviders();
        builder.WebHost.UseKestrel((kestrel) =>
        {
            kestrel.Listen(IPAddress.Loopback, 0);
        });

        await using var application = builder.Build();

        application.MapGet("/own", () =>
        {
            return "its own";
        });
        application.MapBeadGateway(gateway);
        await application.StartAsync(Cancelled);

        var port = new Uri(application.Urls.First()).Port;

        using (var client = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{port}") })
        {
            using var own = await client.GetAsync(new Uri("/own", UriKind.Relative), Cancelled);
            using var book = await client.GetAsync(new Uri("/v1/books/2", UriKind.Relative), Cancelled);
            using var none = await client.GetAsync(new Uri("/nope", UriKind.Relative), Cancelled);
            // paths whose last segment has a dot, which ASP.NET Core's own fallback takes for files
            using var document = await client.GetAsync(new Uri("/openapi.json", UriKind.Relative), Cancelled);
            using var file = await client.GetAsync(new Uri("/nope.txt", UriKind.Relative), Cancelled);

            Assert.Equal(HttpStatusCode.OK, document.StatusCode);
            Assert.Equal(("path-unknown", HttpStatusCode.NotFound), (file.Headers.GetValues("bead-refusal").Single(), file.StatusCode));
            Assert.Equal("its own", await own.Content.ReadAsStringAsync(Cancelled));
            Assert.Equal("{\"name\":\"2\",\"title\":\"A tale\"}", await book.Content.ReadAsStringAsync(Cancelled));
            Assert.Equal(("path-unknown", HttpStatusCode.NotFound), (none.Headers.GetValues("bead-refusal").Single(), none.StatusCode));
        }

        await application.StopAsync(Cancelled);

        // an exchange handed on with no remote address, as a test host's: its caller is local
        var context = new DefaultHttpContext();
        var body = new MemoryStream();

        context.Request.Method = "GET";
        context.Request.Protocol = "HTTP/1.1";
        context.Request.Host = new HostString("127.0.0.1");
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/v1/books/2";
        context.Response.Body = body;

        await gateway.Answer(context);

        Assert.Equal(StatusCodes.Status200OK, context.Response.StatusCode);
        Assert.Equal("{\"name\":\"2\",\"title\":\"A tale\"}", Encoding.UTF8.GetString(body.ToArray()));
        Assert.StartsWith("type=MEMORY;ip=local;", drawn[^1], StringComparison.Ordinal);

        // one given no document serves none: its path is one no route matches
        await using var silent = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { Document = null });
        var asked = new DefaultHttpContext();

        asked.Request.Method = "GET";
        asked.Request.Protocol = "HTTP/1.1";
        asked.Request.Host = new HostString("127.0.0.1");
        asked.Features.Get<IHttpRequestFeature>()!.RawTarget = "/openapi.json";
        asked.Response.Body = new MemoryStream();

        await silent.Answer(asked);

        Assert.Equal((StatusCodes.Status404NotFound, "path-unknown"), (asked.Response.StatusCode, asked.Response.Headers["bead-refusal"].ToString()));
    }

    // transcoding 7.6; the last is a trailer Kestrel cannot decode under a middleware's stream, which
    // nothing tells from a fault of the application's
    [Fact]
    public async Task Answers_500_and_reports_a_fault_of_the_stream_a_middleware_puts_in_the_body_s_place_never_400()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var told = new ConcurrentQueue<Exception>();

        gateway.Error += (reason) => { told.Enqueue(reason); };

        var (application, port) = await MountedBehindReader(gateway);

        await using (application)
        {
            foreach (var sent in (string[][])
                [
                    ["synchronous", "content-length: 2", "{}"],
                    ["synchronous", "transfer-encoding: chunked", "2\r\n{}\r\n0\r\n\r\n"],
                    ["buffering", "transfer-encoding: chunked", "2\r\n{}\r\n0\r\nx-other: a\0b\r\n\r\n"],
                ])
            {
                using var socket = await Opened(port, EchoOctetsOf(port, (["connection: close", $"x-reader: {sent[0]}", sent[1]], sent[2])));
                var head = await new Exchanges.Reader(socket).ReadHead().WaitAsync(Patience, Cancelled);

                Assert.Equal((sent[0], sent[1], 500), (sent[0], sent[1], head.Status));
                Assert.True(told.TryDequeue(out var reason) && reason is InvalidOperationException && told.IsEmpty);
            }

            await application.StopAsync(Cancelled);
        }
    }

    [Fact]
    public async Task Answers_mounted_on_a_server_that_gives_no_raw_target_as_ASP_NET_Core_s_test_server_does()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));

        var (application, port) = await MountedBehindReader(gateway);

        await using (application)
        {
            using var socket = await Opened(port, EchoOctetsOf(port, (["connection: close", "x-reader: untargeted", "content-length: 2"], "{}")));

            Assert.Equal(200, (await new Exchanges.Reader(socket).ReadHead().WaitAsync(Patience, Cancelled)).Status);

            await application.StopAsync(Cancelled);
        }
    }

    // spec 15.12; Kestrel's own (docs/support.md, "Differences"): an application's decodes a request's
    // fields as UTF-8 by default
    [Fact]
    public async Task Answers_400_unmarked_on_an_application_s_own_Kestrel_an_octet_that_is_no_UTF_8_in_any_field_or_trailer_and_takes_the_UTF_8_of_a_character_in_a_field_it_does_not_read()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var told = new ConcurrentQueue<string>();

        gateway.Error += (reason) => { told.Enqueue(reason.Message); };

        var (application, port) = await BesideRoutes(gateway, null);

        await using (application)
        {
            async Task<(int Status, string? Refusal, string Body)> Answered(string field, string framed)
            {
                using var socket = await Opened(port, Encoding.Latin1.GetBytes($"POST /api/Transcoding/echo HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\n{field}Connection: close\r\n{framed}"));
                var reader = new Exchanges.Reader(socket);
                var head = await reader.ReadHead().WaitAsync(Patience, Cancelled);

                return (head.Status, head.Fields.GetValueOrDefault("bead-refusal"), Encoding.UTF8.GetString(await reader.ReadBody(head).WaitAsync(Patience, Cancelled)));
            }

            const string Whole = "Content-Length: 2\r\n\r\n{}";
            var character = Encoding.Latin1.GetString(Encoding.UTF8.GetBytes("é"));

            Assert.Equal((400, null, ""), await Answered("Cookie: city=Montréal\r\n", Whole));
            Assert.Equal((400, null, ""), await Answered("Accept: é\r\n", Whole));
            Assert.Equal((400, null, ""), await Answered($"Accept: {character}\r\n", Whole));
            Assert.Equal((200, null, "{}"), await Answered($"Cookie: city=Montr{character}al\r\n", Whole));
            Assert.Equal((400, null, ""), await Answered("", "Transfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\nX-Other: é\r\n\r\n"));
            Assert.Equal((200, null, "{}"), await Answered("", $"Transfer-Encoding: chunked\r\n\r\n2\r\n{{}}\r\n0\r\nX-Other: {character}\r\n\r\n"));

            // * nothing told, past Kestrel's heartbeat, a second, and the linger behind each answer
            await Task.Delay(LingerBound + TimeSpan.FromSeconds(1.5), Cancelled);
            Assert.Empty(told);
            await application.StopAsync(Cancelled);
        }
    }

    // spec 15.12, transcoding 10.1
    [Fact]
    public async Task Sends_100_as_a_mounted_gateway_reads_the_body_only_once_its_head_is_judged()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { MaximumBodyBytes = 16 });

        // * mapped as the application's fallback: Kestrel sends 100 as the gateway first reads the
        // body, after it judged the head
        var builder = WebApplication.CreateSlimBuilder();

        builder.Logging.ClearProviders();
        builder.WebHost.UseKestrel((kestrel) =>
        {
            kestrel.Listen(IPAddress.Loopback, 0);
        });

        await using var application = builder.Build();

        application.MapBeadGateway(gateway);
        await application.StartAsync(Cancelled);

        var port = new Uri(application.Urls.First()).Port;
        string HeadOf(int length)
        {
            return $"POST /api/Transcoding/echo HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\ncontent-type: application/json\r\nexpect: 100-continue\r\ncontent-length: {length}\r\nconnection: close\r\n\r\n";
        }

        // a length past maximumBodyBytes: 413 its first response, no 100 before it
        using (var socket = await Opened(port, Encoding.ASCII.GetBytes(HeadOf(5000))))
        {
            var reader = new Exchanges.Reader(socket);
            var head = await reader.ReadHead().WaitAsync(Patience, Cancelled);

            Assert.Equal((413, "too-large"), (head.Status, head.Fields.GetValueOrDefault("bead-refusal")));
        }

        // an admitted head: 100, then its body, then its answer
        using (var socket = await Opened(port, Encoding.ASCII.GetBytes(HeadOf(2))))
        {
            var reader = new Exchanges.Reader(socket);
            var interim = await reader.ReadHead().WaitAsync(Patience, Cancelled);

            Assert.Equal(100, interim.Status);
            await socket.SendAsync("{}"u8.ToArray(), Cancelled);

            var head = await reader.ReadHead().WaitAsync(Patience, Cancelled);
            var body = await reader.ReadBody(head).WaitAsync(Patience, Cancelled);

            Assert.Equal((200, "{}"), (head.Status, Encoding.UTF8.GetString(body)));
        }

        await application.StopAsync(Cancelled);
    }

    // the linger's bound (spec 15.12): a server reads on behind an answer that left a body coming
    // at most 2 seconds, and an HTTP/2 stream's reset behind an early answer is awaited as long
    private static readonly TimeSpan LingerBound = TimeSpan.FromSeconds(2);

    // a gateway mapped as the fallback of an application of Kestrel's, over TLS when a certificate is
    // given, HTTP/2 offered by ALPN beside HTTP/1.1, beside two routes of the application's own:
    // /app/read reads its body whole and answers it, /app/early answers from its head, then reads
    // its body; and the port it listens on
    private static async Task<(WebApplication Application, int Port)> BesideRoutes(HttpGateway gateway, X509Certificate2? certificate)
    {
        var builder = WebApplication.CreateSlimBuilder();

        builder.Logging.ClearProviders();
        builder.WebHost.UseKestrel((kestrel) =>
        {
            kestrel.Listen(IPAddress.Loopback, 0, (listen) =>
            {
                if (certificate is not null)
                {
                    listen.Protocols = HttpProtocols.Http1AndHttp2;
                    listen.UseHttps(certificate);
                }
            });
        });

        var application = builder.Build();

        application.MapPost("/app/read", async (HttpContext context) =>
        {
            using var body = new MemoryStream();

            await context.Request.Body.CopyToAsync(body, context.RequestAborted);
            await context.Response.Body.WriteAsync(body.ToArray(), context.RequestAborted);
        });
        application.MapPost("/app/early", async (HttpContext context) =>
        {
            context.Response.ContentLength = 5;
            await context.Response.Body.WriteAsync("early"u8.ToArray(), context.RequestAborted);
            await context.Response.CompleteAsync();

            // * its body read after its final response, as a route that resumes its request
            using var body = new MemoryStream();

            await context.Request.Body.CopyToAsync(body, context.RequestAborted);
        });
        application.MapBeadGateway(gateway);
        await application.StartAsync(Cancelled);

        return (application, new Uri(application.Urls.First()).Port);
    }

    // spec 15.12; RFC 9113 §8.1.1
    [Fact]
    public async Task Sends_no_100_over_HTTP_2_to_a_request_whose_content_length_is_0_answers_it_once_its_stream_ends_and_makes_no_call_for_one_whose_octets_come()
    {
        const uint ProtocolError = 1;
        var silence = TimeSpan.FromMilliseconds(1_500);
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { BodyGracePeriod = TimeSpan.FromSeconds(5) });
        var connections = 0;
        service.Memory.Connection += (_) =>
        {
            Interlocked.Increment(ref connections);
        };

        var listening = await BesideRoutes(gateway, Certificate.Value);
        await using var application = listening.Application;
        (string Name, string Value)[] fields =
        [
            (":path", "/api/Transcoding/raw"),
            (":authority", $"127.0.0.1:{listening.Port}"),
            ("content-type", "application/octet-stream"),
            ("content-length", "0"),
            ("expect", "100-continue"),
        ];

        foreach (var body in new[] { Array.Empty<byte>(), "hello"u8.ToArray() })
        {
            await using var wire = await TlsWire.Open(listening.Port, (Certificate.Value, SslApplicationProtocol.Http2));
            await wire.Withhold(fields);
            var pending = wire.Next();

            if (body.Length == 0)
            {
                await Assert.ThrowsAsync<TimeoutException>(() =>
                {
                    return pending.WaitAsync(silence, Cancelled);
                });
                Assert.Equal(0, Volatile.Read(ref connections));
            }

            await wire.Send(body, isLast: true);
            var answer = await pending;

            if (body.Length == 0)
            {
                Assert.Equal(new TlsAnswer(200, null, null), answer);
            }
            else
            {
                Assert.Equal(new TlsAnswer(null, null, ProtocolError), answer);
                await Task.Delay(silence, Cancelled);
            }

            Assert.Equal(1, Volatile.Read(ref connections));
        }
    }

    // spec 15.6, 15.12; transcoding 10.1; RFC 9110 §5.6.1.2, §10.1.1, §15.5.18; RFC 9113 §8.1
    [Fact]
    public async Task Answers_417_on_its_own_server_and_mounted_to_an_Expect_other_than_100_continue_alone_after_HTTP_s_own_refusals_and_before_its_host_serves_one_that_holds_no_member_and_over_HTTP_2_resets_its_stream_NO_ERROR_after_the_417_its_session_kept()
    {
        var started = await Started();
        var mounted = new HttpGateway(Exchanges.OptionsOf(started.Service.Memory, null));
        var reported = ReportedBy(started.Gateway);
        var reportedMounted = ReportedBy(mounted);

        try
        {
            await using var plain = (await BesideRoutes(mounted, null)).Application;
            await using var secure = (await BesideRoutes(mounted, Certificate.Value)).Application;
            var ports = new[] { started.Port, new Uri(plain.Urls.First()).Port };
            var parted = new List<string>();

            // a POST to its echo of the Expect lines given beside the host given, its body declared
            // and withheld: its first answer, the fields that a response on its path carries, its
            // body's length, and whether its socket then ended
            static async Task<string> Withheld(int port, (string Expect, string Host) request)
            {
                using var socket = await Opened(port, Encoding.ASCII.GetBytes($"POST /api/Transcoding/echo HTTP/1.1\r\nhost: {request.Host}\r\ncontent-type: application/json\r\n{request.Expect}\r\ncontent-length: 2\r\n\r\n"));
                var reader = new Exchanges.Reader(socket);
                var head = await reader.ReadHead().WaitAsync(Patience, Cancelled);
                var body = await reader.ReadBody(head).WaitAsync(Patience, Cancelled);
                var past = await reader.UntilEnd().WaitAsync(Patience, Cancelled);
                string[] path = ["cache-control", "x-content-type-options", "vary", "bead-refusal"];

                return $"{head.Status} connection={head.Fields.GetValueOrDefault("connection")} stamped={string.Join(",", path.Where(head.Fields.ContainsKey))} refusal={head.Fields.GetValueOrDefault("bead-refusal")} body={body.Length} past={past.Length}";
            }

            string[] expectations =
            [
                "expect: 200-ok",
                "expect: 100-continue, foo",
                "expect: 100-continue\r\nexpect: foo",
                "expect: foo\r\nexpect: 100-continue",
                "expect: 100-continue\r\nexpect: 100-continue",
                "expect: 100-continue,",
                "expect: 100-continue\r\nexpect: ",
            ];

            foreach (var port in ports)
            {
                var own = $"127.0.0.1:{port}";

                // ! each step on a socket of its own at once: a 417 that leaves its body unread
                // reads on behind it until its client leaves or the linger's 2 seconds pass
                var refused = await Task.WhenAll(expectations.Select((expect) =>
                {
                    return Withheld(port, (expect, own));
                }));

                parted.AddRange(refused.Where((answer) =>
                {
                    return answer != "417 connection=close stamped= refusal= body=0 past=0";
                }).Select((answer) =>
                {
                    return $"{port}: {answer}";
                }));

                // HTTP's own 400 of its authority before the 417; the 417 before its host's 403,
                // which the lone token draws with no 100 before it
                string[] judged = await Task.WhenAll(Withheld(port, ("expect: foo", "a@b")), Withheld(port, ("expect: foo", "elsewhere.test")), Withheld(port, ("expect: 100-continue", "elsewhere.test")));
                string[] firsts =
                [
                    "400 connection=close stamped= refusal= body=0 past=0",
                    "417 connection=close stamped= refusal= body=0 past=0",
                    "403 connection=close stamped=cache-control,x-content-type-options,vary,bead-refusal refusal=host-refused",
                ];

                parted.AddRange(judged.Zip(
                    firsts,
                    (answer, expected) =>
                    {
                        return answer.StartsWith(expected, StringComparison.Ordinal) ? null : $"{port}: {answer}, not {expected}";
                    }).OfType<string>());

                // one that holds no member, its body with its head: served, as if it carried no
                // Expect; the lone token in any case, its body withheld: 100, then its body, then
                // its answer
                string[] empty = ["expect:", "expect: ,"];

                foreach (var expect in empty)
                {
                    var answered = await Exchanged(port, Encoding.ASCII.GetBytes($"POST /api/Transcoding/echo HTTP/1.1\r\nhost: {own}\r\ncontent-type: application/json\r\n{expect}\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{{}}"));

                    if ((answered.Status, answered.Body) != (200, "{}"))
                    {
                        parted.Add($"{port}: {expect} answered {answered.Status} {answered.Body}");
                    }
                }

                using var continued = await Opened(port, Encoding.ASCII.GetBytes($"POST /api/Transcoding/echo HTTP/1.1\r\nhost: {own}\r\ncontent-type: application/json\r\nexpect: 100-Continue\r\ncontent-length: 2\r\n\r\n"));
                var reader = new Exchanges.Reader(continued);
                var interim = await reader.ReadHead().WaitAsync(Patience, Cancelled);

                await continued.SendAsync("{}"u8.ToArray(), Cancelled);

                var head = await reader.ReadHead().WaitAsync(Patience, Cancelled);
                var body = Encoding.UTF8.GetString(await reader.ReadBody(head).WaitAsync(Patience, Cancelled));

                if ((interim.Status, head.Status, body) != (100, 200, "{}"))
                {
                    parted.Add($"{port}: 100-Continue answered {interim.Status}, then {head.Status} {body}");
                }
            }

            Assert.Empty(parted);

            // * over HTTP/2, mounted: the 417 whole, then its stream reset NO_ERROR before its client
            // ends it, and a request on the same session answered
            var securePort = new Uri(secure.Urls.First()).Port;
            await using var tls = await TlsWire.Open(securePort, (Certificate.Value, SslApplicationProtocol.Http2));
            var answer = await tls.AskOpen([(":path", "/api/Transcoding/echo"), (":authority", $"127.0.0.1:{securePort}"), ("content-type", "application/json"), ("content-length", "8"), ("expect", "foo")]);
            var ended = await tls.EndOf(LingerBound);
            var next = await tls.AskNext([(":method", "GET"), (":path", "/v1/books/2"), (":authority", $"127.0.0.1:{securePort}")]);

            Assert.Equal((new TlsAnswer(417, null, null), new TlsEnd(true, 0), 200), (answer, ended, next.Status));

            // nothing reported, on its own server as mounted
            Assert.Empty(reported);
            Assert.Empty(reportedMounted);
        }
        finally
        {
            await mounted.DisposeAsync();
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.1; RFC 9112 §9.6: a server that answers before it read a body
    // reads on behind it
    [Fact]
    public async Task Reads_on_behind_its_417_to_an_Expect_whose_request_to_the_gateway_sends_a_large_body_at_once_its_client_reading_the_417()
    {
        var started = await Started();

        try
        {
            var body = new byte[8_000_000];
            var came = new List<(int Status, string? Connection, int Length, int Past)>();

            for (var run = 0; run < 5; run += 1)
            {
                using var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };

                await socket.ConnectAsync(IPAddress.Loopback, started.Port, Cancelled);

                // * its head and its whole body in one write, read as it goes: the 417 read whole,
                // then its socket's end, a FIN or a reset once the gateway read on
                var sending = socket.SendAsync((byte[])[.. Encoding.ASCII.GetBytes($"POST /api/Transcoding/echo HTTP/1.1\r\nhost: 127.0.0.1:{started.Port}\r\ncontent-type: application/json\r\nexpect: foo\r\ncontent-length: {body.Length}\r\n\r\n"), .. body], Cancelled).AsTask();
                var reader = new Exchanges.Reader(socket);
                var head = await reader.ReadHead().WaitAsync(Patience, Cancelled);
                var answered = await reader.ReadBody(head).WaitAsync(Patience, Cancelled);
                var past = await reader.UntilEnd().WaitAsync(Patience, Cancelled);

                came.Add((head.Status, head.Fields.GetValueOrDefault("connection"), answered.Length, past.Length));

                try
                {
                    await sending;
                }
                catch (SocketException)
                {
                    // its socket ended under the write
                }
            }

            Assert.Equal(Enumerable.Repeat((417, (string?)"close", 0, 0), 5), came);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // transcoding 10.1, 10.3; spec 15.12; RFC 9110 §10.1.1
    [Fact]
    public async Task Refuses_503_past_its_bounds_before_any_100_its_request_expects()
    {
        var started = await Started((options) =>
        {
            return options with { MaximumExchanges = 1 };
        });

        try
        {
            // a call that hangs holds its bound
            using var held = await Opened(started.Port, OctetsOf(started.Port, new OwnCase(["POST /api/Transcoding/hang HTTP/1.1", "content-type: application/json"], 0, "") { Body = "{}" }));

            await Until(() =>
            {
                return started.Service.Hanging == 1;
            });

            // * the lone token, its body withheld: the 503 its first answer, no 100 before it
            using var socket = await Opened(started.Port, Encoding.ASCII.GetBytes($"POST /api/Transcoding/echo HTTP/1.1\r\nhost: 127.0.0.1:{started.Port}\r\ncontent-type: application/json\r\nexpect: 100-continue\r\ncontent-length: 2\r\n\r\n"));
            var head = await new Exchanges.Reader(socket).ReadHead().WaitAsync(Patience, Cancelled);

            Assert.Equal((503, "busy", "1"), (head.Status, head.Fields.GetValueOrDefault("bead-refusal"), head.Fields.GetValueOrDefault("retry-after")));
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.2; RFC 9113 §6.9.1
    [Fact]
    public async Task Resets_over_HTTP_2_the_response_left_unread_past_its_deadline_and_keeps_one_that_waits_behind_it_for_their_session_s_window()
    {
        await using var service = await TranscodingService.Start();

        // a slice of the document takes 2.2 s at the rate, and the echo of 20,000 characters 0.7 s
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { Document = new byte[1_048_576], MinimumSendBytesPerSecond = 30_000, SendGracePeriod = TimeSpan.FromMilliseconds(200) });
        var reported = ReportedBy(gateway);
        var (application, port) = await MountedOverTls(gateway);

        await using (application)
        {
            // ! its streams' windows are wide, so what holds a response is its session's, 65,535 octets
            await using var tls = await TlsWire.Open(port, (Certificate.Value, SslApplicationProtocol.Http2));

            tls.InitialWindow = 8 * 1_048_576;

            static bool IsOver(TlsStream stream)
            {
                return stream.IsWhole || stream.Reset is not null;
            }

            var unread = await tls.Post([(":method", "GET"), (":path", "/openapi.json"), (":authority", $"127.0.0.1:{port}")], []);

            await tls.Taken((stream) =>
            {
                return stream.Octets == 65_535;
            }, Patience);

            var behind = await tls.Post([(":path", "/api/Transcoding/echo"), (":authority", $"127.0.0.1:{port}"), ("content-type", "application/json")], Encoding.ASCII.GetBytes($"{{\"aString\":\"{new string('a', 20_000)}\"}}"));

            Assert.Equal(new TlsStream(unread, 65_535, false, 0x2), await tls.Taken(IsOver, Patience));

            // its client gives the window back, and the second is read whole
            await tls.Widen(0, 65_535);

            var read = await tls.Taken(IsOver, Patience);

            Assert.Equal((behind, true, null), (read.Stream, read.IsWhole, read.Reset));
            Assert.InRange(read.Octets, 20_000, 21_000);
        }

        Assert.Equal(["the response is dropped: minimumSendBytesPerSecond 30000 after sendGracePeriod 200ms"], reported);
    }

    // spec 15.12; transcoding 10.2
    [Fact]
    public async Task Keeps_a_client_that_reads_all_along_through_a_small_response_then_a_large_one_on_one_socket()
    {
        var document = new byte[16 * 1_048_576];

        // the small one has 1 s, and a slice of the document 13 s; read at 300,000 bytes a second for
        // 5 s, then freely: the grace, a second of check, one of Kestrel's heartbeat and the 2 s of 15.12
        var started = await Started((options) =>
        {
            return options with { Document = document, MinimumSendBytesPerSecond = 5_000, SendGracePeriod = TimeSpan.FromSeconds(1) };
        });
        var reported = ReportedBy(started.Gateway);

        try
        {
            await using var relay = new SlowRelay((started.Port, 300_000));
            using var client = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{relay.Port}") };
            using var small = await client.SendAsync(Json("/api/Transcoding/echo", "{}"), Cancelled);

            await small.Content.ReadAsByteArrayAsync(Cancelled);

            var reading = client.GetByteArrayAsync("/openapi.json", Cancelled);

            await Task.Delay(TimeSpan.FromSeconds(5), Cancelled);
            Assert.False(reading.IsCompleted);
            relay.Free();
            Assert.Equal(document.Length, (await reading.WaitAsync(Patience, Cancelled)).Length);
            Assert.Empty(reported);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // spec 15.12; transcoding 10.1; RFC 9113 §8.1: an answer written before its request's body
    // ended ends its stream
    [Fact]
    public async Task Resets_over_HTTP_2_NO_ERROR_the_stream_of_a_body_refused_413_as_it_is_read_after_its_answer_its_session_kept()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { MaximumBodyBytes = 1024 });
        var (application, port) = await MountedOverTls(gateway);

        await using (application)
        {
            await using var tls = await TlsWire.Open(port, (Certificate.Value, SslApplicationProtocol.Http2));

            // no length, 2,000 octets sent and its stream left open: past maximumBodyBytes as it is read
            await tls.Withhold([(":path", "/api/Transcoding/echo"), (":authority", $"127.0.0.1:{port}"), ("content-type", "application/json")]);
            await tls.Send(Encoding.ASCII.GetBytes(new string('a', 2_000)), false);

            // * the 413 whole, then its stream reset NO_ERROR before its client ends it, and a
            // request on the same session answered
            var answer = await tls.Next();
            var ended = await tls.EndOf(LingerBound);
            var next = await tls.AskNext([(":method", "GET"), (":path", "/v1/books/2"), (":authority", $"127.0.0.1:{port}")]);

            Assert.Equal((new TlsAnswer(413, "too-large", null), new TlsEnd(true, 0), 200), (answer, ended, next.Status));
        }
    }

    // spec 15.12; RFC 9110 §10.1.1: Kestrel sends a route's 100 as it first reads its body, and none
    // once its response began
    [Fact]
    public async Task Sends_100_as_an_application_route_first_reads_its_body_and_none_after_a_final_response()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var (plain, port) = await BesideRoutes(gateway, null);
        var (secure, securePort) = await BesideRoutes(gateway, Certificate.Value);

        await using (plain)
        await using (secure)
        {
            string HeadOf(string path)
            {
                return $"POST {path} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nexpect: 100-continue\r\ncontent-length: 2\r\nconnection: close\r\n\r\n";
            }

            // a route that reads: 100, then its body, then its answer
            using (var socket = await Opened(port, Encoding.ASCII.GetBytes(HeadOf("/app/read"))))
            {
                var reader = new Exchanges.Reader(socket);
                var interim = await reader.ReadHead().WaitAsync(Patience, Cancelled);

                await socket.SendAsync("{}"u8.ToArray(), Cancelled);

                var head = await reader.ReadHead().WaitAsync(Patience, Cancelled);
                var body = Encoding.UTF8.GetString(await reader.ReadBody(head).WaitAsync(Patience, Cancelled));

                Assert.Equal((100, 200, "{}"), (interim.Status, head.Status, body));
            }

            // a route that answers from its head, then reads: its answer first, no 100 before it nor
            // after it, then its socket's end
            using (var socket = await Opened(port, Encoding.ASCII.GetBytes(HeadOf("/app/early"))))
            {
                var reader = new Exchanges.Reader(socket);
                var head = await reader.ReadHead().WaitAsync(Patience, Cancelled);
                var body = Encoding.UTF8.GetString(await reader.ReadBody(head).WaitAsync(Patience, Cancelled));

                await socket.SendAsync("{}"u8.ToArray(), Cancelled);

                var past = await reader.UntilEnd().WaitAsync(Patience, Cancelled);

                Assert.Equal((200, "early", 0), (head.Status, body, past.Length));
            }

            // * over HTTP/2, by order alone
            (string Name, string Value)[] FieldsOf(string path)
            {
                return [(":path", path), (":authority", $"127.0.0.1:{securePort}"), ("expect", "100-continue"), ("content-length", "2")];
            }

            await using (var tls = await TlsWire.Open(securePort, (Certificate.Value, SslApplicationProtocol.Http2)))
            {
                await tls.Withhold(FieldsOf("/app/read"));

                var interim = await tls.Next();

                await tls.Send("{}"u8.ToArray(), true);

                Assert.Equal((100, 200), (interim.Status, (await tls.Next()).Status));
            }

            await using (var tls = await TlsWire.Open(securePort, (Certificate.Value, SslApplicationProtocol.Http2)))
            {
                await tls.Withhold(FieldsOf("/app/early"));

                Assert.Equal(200, (await tls.Next()).Status);
                await tls.Send("{}"u8.ToArray(), true);
            }
        }
    }

    [Fact]
    public async Task Answers_each_request_at_the_edges_of_its_gates()
    {
        var started = await Started();

        try
        {
            // * a field of a control character: what HTTP refuses of its own, unmarked, its body empty
            var bell = await Exchanged(started.Port, OctetsOf(started.Port, new OwnCase(["GET /v1/books/2 HTTP/1.1", "x-other: a\u0007b"], 400, "")));

            Assert.Equal((400, false, ""), (bell.Status, bell.Fields.ContainsKey("bead-refusal"), bell.Body));

            // an absolute-form target: its path and query, its authority aside
            var absolute = await Exchanged(started.Port, OctetsOf(started.Port, new OwnCase([$"GET http://127.0.0.1:{started.Port}/v1/books/2?revision=3 HTTP/1.1"], 200, "")));

            Assert.Equal((200, "{\"name\":\"2\",\"title\":\"A tale\",\"pages\":\"3\"}"), (absolute.Status, absolute.Body));

            // a range of application/* weighed below text/event-stream: a stream; a weight it cannot read is 1
            foreach (var accept in new[] { "application/*;q=0.5, text/event-stream", "text/event-stream;q=x;level, application/json", "text/event-stream;q=;q=0.0001;q=2, application/json" })
            {
                using var stream = await Opened(started.Port, OctetsOf(started.Port, new OwnCase(["POST /api/Transcoding/watch HTTP/1.1", "content-type: application/json", $"accept: {accept}"], 200, "") { Body = "{}" }));

                Assert.Contains("event: result\nid: 1\ndata: {}\n\n", await ReadUntil(stream, "data: {}\n\n"), StringComparison.Ordinal);
            }

            // a raw route's query of empty parameters alone binds nothing, a charset quoted and an identity encoding are taken
            foreach (var lines in new[]
            {
                new[] { "POST /api/Transcoding/raw?& HTTP/1.1", "content-type: application/octet-stream" },
                ["POST /api/Transcoding/raw HTTP/1.1", "content-type: application/octet-stream; charset=\"UTF-8\"", "content-encoding: identity"],
            })
            {
                var raw = await Exchanged(started.Port, OctetsOf(started.Port, new OwnCase(lines, 200, "") { Body = "hi" }));

                Assert.Equal((200, "hi"), (raw.Status, raw.Body));
            }

            // a call that hangs and one beside it of the same address: each held, then each let go
            using var aborting = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
            var hanging = started.Client.SendAsync(Json("/api/Transcoding/hang", "{}"), aborting.Token);

            await Until(() =>
            {
                return started.Service.Hanging == 1;
            });

            using var echoed = await started.Client.SendAsync(Json("/api/Transcoding/echo", "{\"anInt32\":2}"), Cancelled);

            Assert.Equal("{\"anInt32\":2}", await echoed.Content.ReadAsStringAsync(Cancelled));
            await aborting.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return hanging;
            });
            await Until(() =>
            {
                return started.Service.Cancelled == 1;
            });
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Answers_304_a_request_for_the_document_under_an_if_none_match_of_any_entity_tag()
    {
        var started = await Started();

        try
        {
            using var served = await started.Client.GetAsync(new Uri("/openapi.json", UriKind.Relative), Cancelled);
            var etag = served.Headers.ETag!.Tag;

            // * any tag, among others or alone, and a weak tag of its own compared as its strong one
            foreach (var asked in new[] { " * ", "\"other\", *", $"W/{etag}" })
            {
                var again = new HttpRequestMessage(HttpMethod.Get, "/openapi.json");

                again.Headers.TryAddWithoutValidation("if-none-match", asked);

                using var held = await started.Client.SendAsync(again, Cancelled);

                Assert.Equal(HttpStatusCode.NotModified, held.StatusCode);
            }
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Serves_its_document_to_a_HEAD_and_to_a_preflight_that_asks_for_no_field()
    {
        var started = await Started();

        try
        {
            using var head = await started.Client.SendAsync(new HttpRequestMessage(HttpMethod.Head, "/openapi.json"), Cancelled);

            Assert.Equal((HttpStatusCode.OK, Document.Length), (head.StatusCode, (int)head.Content.Headers.ContentLength!));
            Assert.Empty(await head.Content.ReadAsByteArrayAsync(Cancelled));

            // a preflight from an origin it lists that asks for no field: GET and HEAD, authorization and any other
            var preflight = new HttpRequestMessage(HttpMethod.Options, "/openapi.json");

            preflight.Headers.TryAddWithoutValidation("origin", Origin);
            preflight.Headers.TryAddWithoutValidation("access-control-request-method", "GET");

            using var answered = await started.Client.SendAsync(preflight, Cancelled);

            Assert.Equal(HttpStatusCode.NoContent, answered.StatusCode);
            Assert.Equal("GET, HEAD", answered.Headers.GetValues("access-control-allow-methods").Single());
            Assert.Equal("authorization, *", answered.Headers.GetValues("access-control-allow-headers").Single());
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Writes_a_stream_its_result_then_each_notification_each_event_an_id()
    {
        // * ticks served thrice more, its result and its notifications told they are raw, text, or an Edges
        HttpRoute Streamed(string template, (HttpPayload Result, HttpPayload Notification) told)
        {
            return RouteOf("ticks") with
            {
                Result = told.Result,
                Notification = told.Notification,
                Routes = [new HttpRouteTemplate { Method = "POST", Template = template, Body = "*" }],
            };
        }

        var started = await Started((options) =>
        {
            return options with
            {
                Routes =
                [
                    .. options.Routes,
                    Streamed("/raw-ticks", (HttpPayload.Raw, HttpPayload.Raw)),
                    Streamed("/text-ticks", (HttpPayload.Text, HttpPayload.Text)),
                    Streamed("/edges-ticks", (HttpPayload.Of(Edges.Descriptor), HttpPayload.Of(Tick.Descriptor))),
                ],
            };
        });
        var reported = ReportedBy(started.Gateway);

        // * a listener that throws: what it threw dropped, the listener after it told, the exchange
        // answering on (spec 15.1)
        started.Gateway.Error += (_) =>
        {
            throw new InvalidOperationException("a listener broke");
        };

        var heard = ReportedBy(started.Gateway);

        async Task<(int Status, string Body)> Ticks(string path, int from)
        {
            var answered = await Exchanged(started.Port, OctetsOf(started.Port, new OwnCase([$"POST {path} HTTP/1.1", "content-type: application/json", "accept: text/event-stream"], 200, "") { Body = $"{{\"from\":{from}}}" }));

            return (answered.Status, answered.Fields.ContainsKey("transfer-encoding") ? Dechunked(answered.Body) : answered.Body);
        }

        try
        {
            // a TicksResponse and each Tick, 08 02, 08 01 and none, as raw and as text
            Assert.StartsWith("event: result\nid: 1\ndata: \"CAI=\"\n\nid: 2\ndata: \"CAE=\"\n\nid: 3\ndata: \"\"\n\nevent: failure\nid: 4\n", (await Ticks("/raw-ticks", 2)).Body, StringComparison.Ordinal);
            Assert.StartsWith("event: result\nid: 1\ndata: \"\\b\\u0002\"\n\nid: 2\ndata: \"\\b\\u0001\"\n\nid: 3\ndata: \"\"\n\nevent: failure\nid: 4\n", (await Ticks("/text-ticks", 2)).Body, StringComparison.Ordinal);

            // * a subscription its server drops right behind its result: the result first, then the failure
            Assert.StartsWith("event: result\nid: 1\ndata: \"\"\n\nevent: failure\nid: 2\n", (await Ticks("/text-ticks", 0)).Body, StringComparison.Ordinal);
            Assert.Empty(reported);

            // a result its stock library refuses, or a text one not UTF-8: 502, nothing of the stream written, reported
            const string Undecodable = "{\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}";

            Assert.Equal((502, Undecodable), await Ticks("/edges-ticks", 2));
            Assert.Equal((502, Undecodable), await Ticks("/text-ticks", -1));
            Assert.Equal(2, reported.Count);
            Assert.Equal(reported, heard);
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Answers_500_a_result_its_mapping_holds_no_form_of_reported_in_the_mapping_s_words()
    {
        // * raw's route told its result is an Edges: the bytes its server echoes, a Value of NaN, a mask of foo_
        var started = await Started((options) =>
        {
            return options with
            {
                Routes = [.. options.Routes.Select((route) =>
                {
                    return route.Procedure == TranscodingProcedures.Raw.Procedure ? route with { Result = HttpPayload.Of(Edges.Descriptor) } : route;
                })],
            };
        });
        var reported = ReportedBy(started.Gateway);

        try
        {
            var nan = new Edges { Value = Value.ForNumber(double.NaN) }.ToByteArray();
            var raw = new HttpRequestMessage(HttpMethod.Post, "/api/Transcoding/raw") { Content = new ByteArrayContent(nan) };

            raw.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");

            using var answered = await started.Client.SendAsync(raw, Cancelled);

            Assert.Equal(HttpStatusCode.InternalServerError, answered.StatusCode);
            Assert.Equal("{\"detail\":\"a Value whose number is not finite\",\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}", await answered.Content.ReadAsStringAsync(Cancelled));
            Assert.Equal(["a Value whose number is not finite"], reported);

            var mask = new HttpRequestMessage(HttpMethod.Post, "/api/Transcoding/raw") { Content = new ByteArrayContent(new Edges { Mask = new FieldMask { Paths = { "foo_" } } }.ToByteArray()) };

            mask.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");

            using var unwritable = await started.Client.SendAsync(mask, Cancelled);

            Assert.Equal(HttpStatusCode.InternalServerError, unwritable.StatusCode);
            Assert.Equal("{\"detail\":\"a FieldMask path whose lowerCamelCase does not read back\",\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}", await unwritable.Content.ReadAsStringAsync(Cancelled));
            Assert.Equal(["a Value whose number is not finite", "a FieldMask path whose lowerCamelCase does not read back"], reported);
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Refuses_a_query_beside_a_body_of_a_json_text_or_raw_route_and_a_variable_that_does_not_decode_400()
    {
        var started = await Started();

        static string Undecodable(string detail)
        {
            return $"{{\"code\":50,\"detail\":\"{detail}\",\"scope\":\"protocol\",\"status\":400,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}}";
        }

        try
        {
            foreach (var (path, type, body) in new[] { ("raw", "application/octet-stream", "x"), ("text", "text/plain", "x"), ("json", "application/json", "1") })
            {
                var queried = await Exchanged(started.Port, OctetsOf(started.Port, new OwnCase([$"POST /api/Transcoding/{path}?a=1 HTTP/1.1", $"content-type: {type}"], 400, "") { Body = body }));

                Assert.Equal((400, Undecodable("a query beside a body of the whole request")), (queried.Status, queried.Body));
            }

            var undecoded = await Exchanged(started.Port, OctetsOf(started.Port, new OwnCase(["GET /v1/shelves/%FF/books/2 HTTP/1.1"], 400, "")));

            Assert.Equal((400, Undecodable("a value whose bytes are not UTF-8").Replace("\"scope\"", "\"parameter\":\"name\",\"scope\"", StringComparison.Ordinal)), (undecoded.Status, undecoded.Body));
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Refuses_a_message_that_leaves_a_proto2_required_field_unset_before_calling_its_peer_and_binds_one_set_at_its_default()
    {
        await using var memory = new MemoryTransportServer();
        await memory.Start();
        var options = Exchanges.OptionsOf(memory, null);
        await using var gateway = new HttpGateway(options with
        {
            Routes = [RouteOf("raw") with { Request = HttpPayload.Of(UninterpretedOption.Types.NamePart.Descriptor) }],
        });
        var reported = ReportedBy(gateway);
        var connections = 0;
        var requests = new List<byte[]>();

        memory.Connection += (_) => { Interlocked.Increment(ref connections); };
        memory.Message += (message, connectionHandle) =>
        {
            var envelope = EnvelopeCodec.ReadEnvelope(message.Bytes.Span, new EnvelopeReadOptions { Side = RouterSide.Server });

            if (envelope?.Header is not RequestHeader header)
            {
                return;
            }

            requests.Add(envelope.Payload.ToArray());
            _ = memory.Send(new TransportMessage(EnvelopeCodec.WriteEnvelope(new Envelope
            {
                Header = new ResultHeader { CallId = header.CallId },
                Payload = "ok"u8.ToArray(),
            }), false), connectionHandle);
        };
        var address = await gateway.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled });
        using var client = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{address.Port}") };

        // * step 4 of transcoding 5.2: the client's own request, 400, at the first field unset by number
        using var empty = Json("/api/Transcoding/raw", "{}");
        using var missing = await client.SendAsync(empty, Cancelled);

        Assert.Equal(HttpStatusCode.BadRequest, missing.StatusCode);
        Assert.Equal("application/problem+json", missing.Content.Headers.ContentType?.MediaType);
        Assert.False(missing.Headers.Contains("bead-refusal"));
        Assert.Equal(
            "{\"code\":50,\"detail\":\"a required field unset\",\"pointer\":\"#/namePart\",\"scope\":\"protocol\",\"status\":400,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}",
            await missing.Content.ReadAsStringAsync(Cancelled));

        Assert.Empty(reported);
        Assert.Equal(0, connections);
        Assert.Empty(requests);

        foreach (var body in new[] { "{\"namePart\":\"Ada\",\"isExtension\":false}", "{\"namePart\":\"\",\"isExtension\":false}" })
        {
            using var request = Json("/api/Transcoding/raw", body);
            using var answered = await client.SendAsync(request, Cancelled);

            Assert.Equal(HttpStatusCode.OK, answered.StatusCode);
            Assert.Equal("application/octet-stream", answered.Content.Headers.ContentType?.MediaType);
            Assert.False(answered.Headers.Contains("bead-refusal"));
            Assert.Equal("ok", await answered.Content.ReadAsStringAsync(Cancelled));
        }

        Assert.Equal([[10, 3, 65, 100, 97, 16, 0], [10, 0, 16, 0]], requests);
        Assert.Equal(2, connections);
        Assert.Empty(reported);
        await Until(() => { return memory.ConnectionHandles.Count == 0; });
    }

    [Fact]
    public async Task Answers_502_to_a_result_that_leaves_a_required_field_unset_and_reports_it()
    {
        // * the bytes its server echoes, `10 01`, a Needs of a count and no name (spec 17.9.7)
        var started = await Started((options) =>
        {
            return options with
            {
                Routes = [.. options.Routes.Select((route) =>
                {
                    return route.Procedure == TranscodingProcedures.Raw.Procedure ? route with { Result = HttpPayload.Of(Needs.Descriptor) } : route;
                })],
            };
        });
        var reported = ReportedBy(started.Gateway);

        try
        {
            using var raw = new HttpRequestMessage(HttpMethod.Post, "/api/Transcoding/raw") { Content = new ByteArrayContent([0x10, 0x01]) };

            raw.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");

            using var answered = await started.Client.SendAsync(raw, Cancelled);

            Assert.Equal(HttpStatusCode.BadGateway, answered.StatusCode);
            Assert.Equal(
                "{\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}",
                await answered.Content.ReadAsStringAsync(Cancelled));
            Assert.Equal(["a required field unset"], reported);
        }
        finally
        {
            await Stopped(started);
        }
    }

    [Fact]
    public async Task Writes_an_event_s_data_through_the_runtime_reader_its_records_checked()
    {
        // * `at`, a message, as a varint: Google.Protobuf reads it, an unknown field, which it writes
        // none of, and 17.9.5 refuses it
        byte[] varintAt = [8, 0];

        Assert.Null(Edges.Parser.ParseFrom(varintAt).At);

        // HttpEvents.DataOf, as a stream's writer calls it: through the runtime reader, its records checked
        Assert.Equal("{\"ints\":[1]}", Text(Form.EventDataOf(HttpPayload.Of(Edges.Descriptor), new byte[] { 0x70, 1 })));
        Assert.Throws<FormatException>(() =>
        {
            return Form.EventDataOf(HttpPayload.Of(Edges.Descriptor), varintAt);
        });
        Assert.Equal("a required field unset", Assert.Throws<FormatException>(() =>
        {
            return Form.EventDataOf(HttpPayload.Of(Needs.Descriptor), new byte[] { 0x10, 1 });
        }).Message);

        // and the gateway's stream, its notifications read so
        await using var memory = new MemoryTransportServer();
        await memory.Start();
        var options = Exchanges.OptionsOf(memory, null);
        await using var gateway = new HttpGateway(options with
        {
            Routes = [.. options.Routes.Select((route) =>
            {
                return route.Procedure == TranscodingProcedures.Watch.Procedure ? route with { Notification = HttpPayload.Of(Edges.Descriptor) } : route;
            })],
        });
        var reported = ReportedBy(gateway);

        memory.Message += (message, connectionHandle) =>
        {
            var envelope = EnvelopeCodec.ReadEnvelope(message.Bytes.Span, new EnvelopeReadOptions { Side = RouterSide.Server });

            if (envelope?.Header is not RequestHeader header)
            {
                return;
            }

            foreach (var outgoing in new[]
            {
                new Envelope { Header = new ResultHeader { CallId = header.CallId }, Payload = Array.Empty<byte>() },
                new Envelope { Header = new NotificationHeader { CallId = header.CallId }, Payload = new byte[] { 0x70, 1 } },
                new Envelope { Header = new NotificationHeader { CallId = header.CallId }, Payload = varintAt },
            })
            {
                _ = memory.Send(new TransportMessage(EnvelopeCodec.WriteEnvelope(outgoing), false), connectionHandle);
            }
        };

        var address = await gateway.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled });
        using var client = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{address.Port}") };
        using var request = Json("/api/Transcoding/watch", "{}");

        request.Headers.Accept.ParseAdd("text/event-stream");

        using var answered = await client.SendAsync(request, Cancelled);

        Assert.Equal(HttpStatusCode.OK, answered.StatusCode);
        Assert.Equal(
            "event: result\nid: 1\ndata: {}\n\nid: 2\ndata: {\"ints\":[1]}\n\nevent: failure\nid: 3\ndata: {\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}\n\n",
            await answered.Content.ReadAsStringAsync(Cancelled));
        Assert.Single(reported);
        await Until(() => { return memory.ConnectionHandles.Count == 0; });
    }

    [Fact]
    public async Task Reports_one_send_bound_drop_when_consecutive_stream_frames_exceed_the_bound()
    {
        await using var memory = new MemoryTransportServer();
        await memory.Start();
        var options = Exchanges.OptionsOf(memory, null);
        await using var gateway = new HttpGateway(options with
        {
            Heartbeat = Timeout.InfiniteTimeSpan,
            MaximumUnsentBytes = 1,
            Routes = [.. options.Routes.Select((route) =>
            {
                return route.Procedure == TranscodingProcedures.Watch.Procedure
                    ? route with { Result = HttpPayload.Json, Notification = HttpPayload.Json }
                    : route;
            })],
        });
        var reported = ReportedBy(gateway);
        var requests = 0;
        var frames = 0;
        memory.Message += (message, connectionHandle) =>
        {
            var envelope = EnvelopeCodec.ReadEnvelope(message.Bytes.Span, new EnvelopeReadOptions { Side = RouterSide.Server });
            if (envelope?.Header is not RequestHeader header)
            {
                return;
            }
            Interlocked.Increment(ref requests);
            _ = memory.Send(new TransportMessage(EnvelopeCodec.WriteEnvelope(new Envelope { Header = new ResultHeader { CallId = header.CallId }, Payload = "{}"u8.ToArray() }), false), connectionHandle);
            Interlocked.Increment(ref frames);
            for (var index = 0; index < 3; index++)
            {
                _ = memory.Send(new TransportMessage(EnvelopeCodec.WriteEnvelope(new Envelope { Header = new NotificationHeader { CallId = header.CallId }, Payload = "{\"value\":1}"u8.ToArray() }), false), connectionHandle);
                Interlocked.Increment(ref frames);
            }
            _ = memory.Send(new TransportMessage(EnvelopeCodec.WriteEnvelope(new Envelope { Header = new FailureHeader { CallId = header.CallId }, Failure = Failure.OfProtocol(ProtocolCode.SessionRequired) }), false), connectionHandle);
            Interlocked.Increment(ref frames);
        };
        var address = await gateway.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled });
        var received = await Received(address.Port, OctetsOf(address.Port, new OwnCase(["POST /api/Transcoding/watch HTTP/1.1", "content-type: application/json", "accept: text/event-stream"], 0, "") { Body = "{}" }));
        await Until(() => { return memory.ConnectionHandles.Count == 0; });
        Assert.Empty(received);
        Assert.Equal(1, requests);
        Assert.Equal(5, frames);
        Assert.Equal(["the response is dropped: maximumUnsentBytes 1 byte"], reported);
    }

    [Fact]
    public async Task Writes_native_JSON_results_and_notifications_in_stream_order()
    {
        await using var memory = new MemoryTransportServer();
        await memory.Start();
        var options = Exchanges.OptionsOf(memory, null);
        await using var gateway = new HttpGateway(options with
        {
            Heartbeat = Timeout.InfiniteTimeSpan,
            Routes = [.. options.Routes.Select((route) =>
            {
                return route.Procedure == TranscodingProcedures.Watch.Procedure
                    ? route with { Result = HttpPayload.Json, Notification = HttpPayload.Json }
                    : route;
            })],
        });
        var reported = ReportedBy(gateway);
        const string Result = "{\"label\":\"Été\",\"count\":1.00}";
        const string Notification = "[\"雪\",null,true]";
        var requests = 0;

        memory.Message += (message, connectionHandle) =>
        {
            var envelope = EnvelopeCodec.ReadEnvelope(message.Bytes.Span, new EnvelopeReadOptions { Side = RouterSide.Server });

            if (envelope?.Header is not RequestHeader header)
            {
                return;
            }

            Interlocked.Increment(ref requests);

            foreach (var outgoing in new[]
            {
                new Envelope { Header = new ResultHeader { CallId = header.CallId }, Payload = Encoding.UTF8.GetBytes(Result) },
                new Envelope { Header = new NotificationHeader { CallId = header.CallId }, Payload = Encoding.UTF8.GetBytes(Notification) },
                new Envelope { Header = new FailureHeader { CallId = header.CallId }, Failure = Failure.OfProtocol(ProtocolCode.SessionRequired) },
            })
            {
                _ = memory.Send(new TransportMessage(EnvelopeCodec.WriteEnvelope(outgoing), false), connectionHandle);
            }
        };
        var address = await gateway.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled });
        using var client = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{address.Port}") };
        using var request = Json("/api/Transcoding/watch", "{}");
        request.Headers.Accept.ParseAdd("text/event-stream");
        using var answered = await client.SendAsync(request, Cancelled);
        var body = await answered.Content.ReadAsStringAsync(Cancelled);
        var prefix = $"event: result\nid: 1\ndata: {Result}\n\nid: 2\ndata: {Notification}\n\nevent: failure\nid: 3\ndata: ";

        Assert.Equal(HttpStatusCode.OK, answered.StatusCode);
        Assert.Equal("text/event-stream", answered.Content.Headers.ContentType?.MediaType);
        Assert.False(answered.Headers.Contains("bead-refusal"));
        Assert.StartsWith(prefix, body, StringComparison.Ordinal);
        using var failure = JsonDocument.Parse(body[prefix.Length..].Trim());
        Assert.Equal("protocol", failure.RootElement.GetProperty("scope").GetString());
        Assert.Equal(401, failure.RootElement.GetProperty("status").GetInt32());
        Assert.Equal("SESSION_REQUIRED", failure.RootElement.GetProperty("title").GetString());
        Assert.Equal(1, requests);
        Assert.Empty(reported);
        await Until(() => { return memory.ConnectionHandles.Count == 0; });
    }

    [Fact]
    public async Task Ends_a_stream_whose_notification_its_stock_library_refuses_with_502_as_its_last_event()
    {
        // * ticks' notification told it is an Edges: a Tick's remaining, field 1 a varint, where an Edges' at is a message
        var started = await Started((options) =>
        {
            return options with
            {
                Routes = [.. options.Routes.Select((route) =>
                {
                    return route.Procedure == TranscodingProcedures.Ticks.Procedure ? route with { Notification = HttpPayload.Of(Edges.Descriptor) } : route;
                })],
            };
        });
        var reported = ReportedBy(started.Gateway);

        try
        {
            var ticks = await Exchanged(started.Port, OctetsOf(started.Port, new OwnCase(["POST /api/Transcoding/ticks HTTP/1.1", "content-type: application/json", "accept: text/event-stream"], 200, "") { Body = "{\"from\":2}" }));

            Assert.Equal(200, ticks.Status);
            Assert.StartsWith(
                "event: result\nid: 1\ndata: {\"ticks\":2}\n\nevent: failure\nid: 2\ndata: {\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}\n\n",
                Dechunked(ticks.Body),
                StringComparison.Ordinal);
            Assert.Single(reported);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // transcoding 10.2
    [Fact]
    public async Task Reads_a_held_body_past_its_grace_while_its_bytes_keep_its_minimum_rate()
    {
        await using var service = await TranscodingService.Start();
        var clock = new FakeTimeProvider();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with
        {
            BodyGracePeriod = TimeSpan.FromMilliseconds(50),
            Clock = clock,
            MinimumBodyBytesPerSecond = 1,
        });
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        using var body = new HeldRequestBody();
        using var response = new MemoryStream();
        var context = new DefaultHttpContext();
        var reported = ReportedBy(gateway);

        context.Request.Method = "POST";
        context.Request.Host = new HostString("127.0.0.1");
        context.Request.ContentType = "application/json";
        context.Request.ContentLength = 2;
        context.Request.Body = body;
        context.RequestAborted = cancelling.Token;
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/api/Transcoding/echo";
        context.Response.Body = response;
        var serving = gateway.Answer(context);

        try
        {
            await body.Reading.Task.WaitAsync(Patience, Cancelled);

            // past its grace, and within the second that the byte it brought gives it
            clock.Advance(TimeSpan.FromMilliseconds(200));

            Assert.False(serving.IsCompleted);
            Assert.Empty(service.Memory.ConnectionHandles);
            body.Released.TrySetResult();
            await serving.WaitAsync(Patience, Cancelled);

            Assert.Equal(StatusCodes.Status200OK, context.Response.StatusCode);
            Assert.Equal("application/json", context.Response.ContentType);
            Assert.Equal("{}", Encoding.UTF8.GetString(response.ToArray()));
            Assert.Empty(reported);
            await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });
        }
        finally
        {
            body.Released.TrySetResult();
            await cancelling.CancelAsync();
            await serving.WaitAsync(Patience, Cancelled);
        }
    }

    private sealed class HeldRequestBody() : MemoryStream("{}"u8.ToArray())
    {
        private bool _isBegun;

        public TaskCompletionSource Reading { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource Released { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            // a read of no byte, by which its reader waits, takes none
            if (buffer.IsEmpty)
            {
                return await base.ReadAsync(buffer, cancellationToken);
            }

            // its first byte before it holds: with none come, a body is due at its grace
            if (!_isBegun)
            {
                _isBegun = true;

                return await base.ReadAsync(buffer[..1], cancellationToken);
            }

            Reading.TrySetResult();
            await Released.Task.WaitAsync(cancellationToken);

            return await base.ReadAsync(buffer, cancellationToken);
        }
    }

    [Fact]
    public async Task Leaves_a_response_whose_application_sends_its_headers_before_the_gateway_answers()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        var reported = ReportedBy(gateway);
        var drawn = 0;

        service.Memory.Connection += (_) => { Interlocked.Increment(ref drawn); };
        var builder = WebApplication.CreateSlimBuilder();

        builder.Logging.ClearProviders();
        builder.WebHost.UseKestrel((kestrel) =>
        {
            kestrel.Listen(IPAddress.Loopback, 0);
        });
        await using var application = builder.Build();

        application.Run(async (context) =>
        {
            context.Response.StatusCode = StatusCodes.Status202Accepted;
            context.Response.Headers["x-mounted"] = "yes";
            await context.Response.StartAsync(Cancelled);
            await gateway.Answer(context);
        });
        await application.StartAsync(Cancelled);

        try
        {
            using var client = new HttpClient { BaseAddress = new Uri(application.Urls.First()) };
            using var answered = await client.GetAsync(new Uri("/v1/books/2", UriKind.Relative), Cancelled);

            Assert.Equal(HttpStatusCode.Accepted, answered.StatusCode);
            Assert.Equal("yes", answered.Headers.GetValues("x-mounted").Single());
            Assert.Null(answered.Content.Headers.ContentType);
            Assert.Equal("", await answered.Content.ReadAsStringAsync(Cancelled));
            Assert.Equal(1, drawn);
            Assert.Empty(reported);
            await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });
        }
        finally
        {
            await application.StopAsync(Cancelled);
        }
    }

    [Fact]
    public async Task Drops_a_notification_while_an_unreadable_notification_holds_its_streams_end_before_the_result()
    {
        await using var memory = new MemoryTransportServer();
        await memory.Start();
        var options = Exchanges.OptionsOf(memory, null);
        await using var gateway = new HttpGateway(options with
        {
            Window = 2,
            Routes = [.. options.Routes.Select((route) =>
            {
                return route.Procedure == TranscodingProcedures.Watch.Procedure
                    ? route with { Notification = HttpPayload.Of(Edges.Descriptor) }
                    : route;
            })],
        });
        var reported = ReportedBy(gateway);
        var requests = 0;

        memory.Message += (message, connectionHandle) =>
        {
            var envelope = EnvelopeCodec.ReadEnvelope(message.Bytes.Span, new EnvelopeReadOptions { Side = RouterSide.Server });

            if (envelope?.Header is not RequestHeader header)
            {
                return;
            }

            Interlocked.Increment(ref requests);

            // * both callbacks precede the result: the first holds the end, the second must drop.
            foreach (var payload in new byte[][] { [8, 1], [] })
            {
                _ = memory.Send(new TransportMessage(EnvelopeCodec.WriteEnvelope(new Envelope
                {
                    Header = new NotificationHeader { CallId = header.CallId },
                    Payload = payload,
                }), false), connectionHandle);
            }

            _ = memory.Send(new TransportMessage(EnvelopeCodec.WriteEnvelope(new Envelope
            {
                Header = new ResultHeader { CallId = header.CallId },
            }), false), connectionHandle);
        };
        var address = await gateway.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled });
        using var client = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{address.Port}") };
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/Transcoding/watch")
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        };
        request.Headers.Accept.ParseAdd("text/event-stream");
        using var answered = await client.SendAsync(request, Cancelled);

        Assert.Equal(HttpStatusCode.OK, answered.StatusCode);
        Assert.Equal("text/event-stream", answered.Content.Headers.ContentType?.MediaType);
        Assert.Equal("event: result\nid: 1\ndata: {}\n\nevent: failure\nid: 2\ndata: {\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}\n\n", await answered.Content.ReadAsStringAsync(Cancelled));
        Assert.Equal(1, requests);
        Assert.Single(reported);
        await Until(() => { return memory.ConnectionHandles.Count == 0; });
    }

    [Fact]
    public async Task Drops_a_late_notification_after_an_unreadable_notification_starts_ending_its_stream()
    {
        await using var service = await TranscodingService.Start();
        var options = Exchanges.OptionsOf(service.Memory, null);
        await using var gateway = new HttpGateway(options with
        {
            Window = 1,
            Routes = [.. options.Routes.Select((route) =>
            {
                return route.Procedure == TranscodingProcedures.Watch.Procedure
                    ? route with { Notification = HttpPayload.Of(Edges.Descriptor) }
                    : route;
            })],
        });
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        using var body = new HeldResponseBody { HoldFailure = true };
        var context = new DefaultHttpContext();
        var reported = ReportedBy(gateway);
        var firstCredited = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var nextCredited = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        service.Server.Router.Debug += (direction, envelope) =>
        {
            if (direction == DebugDirection.Rx && envelope.Header is CreditHeader { Paced: true } credit)
            {
                if (credit.CreditEnd >= 2) { firstCredited.TrySetResult(); }
                if (credit.CreditEnd >= 3) { nextCredited.TrySetResult(); }
            }
        };
        context.Request.Method = "POST";
        context.Request.Host = new HostString("127.0.0.1");
        context.Request.ContentType = "application/json";
        context.Request.Headers.Accept = "text/event-stream";
        context.Request.ContentLength = 2;
        context.Request.Body = new MemoryStream("{}"u8.ToArray());
        context.RequestAborted = cancelling.Token;
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/api/Transcoding/watch";
        context.Response.Body = body;
        var serving = gateway.Answer(context);

        try
        {
            await body.FirstWritten.Task.WaitAsync(Patience, Cancelled);
            await service.Watched(1);
            await body.Writing.Task.WaitAsync(Patience, Cancelled);
            await firstCredited.Task.WaitAsync(Patience, Cancelled);
            await service.Watched(0);
            await nextCredited.Task.WaitAsync(Patience, Cancelled);

            Assert.Equal(2, body.Writes);
            Assert.Single(reported);
            body.Released.TrySetResult();
            await serving.WaitAsync(Patience, Cancelled);

            Assert.Equal("event: result\nid: 1\ndata: {}\n\nevent: failure\nid: 2\ndata: {\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}\n\n", Encoding.UTF8.GetString(body.ToArray()));
            await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });
        }
        finally
        {
            body.Released.TrySetResult();
            await cancelling.CancelAsync();
            await serving.WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task Waits_for_a_stream_response_to_drain_before_writing_its_next_event()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        using var body = new HeldResponseBody();
        var context = new DefaultHttpContext();
        var reported = ReportedBy(gateway);

        context.Request.Method = "POST";
        context.Request.Host = new HostString("127.0.0.1");
        context.Request.ContentType = "application/json";
        context.Request.Headers.Accept = "text/event-stream";
        context.Request.ContentLength = 2;
        context.Request.Body = new MemoryStream("{}"u8.ToArray());
        context.RequestAborted = cancelling.Token;
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/api/Transcoding/watch";
        context.Response.Body = body;
        var serving = gateway.Answer(context);

        try
        {
            await body.Writing.Task.WaitAsync(Patience, Cancelled);
            var notifying = service.Watched(2);

            Assert.Equal(1, body.Writes);
            body.Released.TrySetResult();
            await notifying.WaitAsync(Patience, Cancelled);
            await body.SecondWritten.Task.WaitAsync(Patience, Cancelled);

            Assert.Equal("event: result\nid: 1\ndata: {}\n\nid: 2\ndata: {\"remaining\":2}\n\n", Encoding.UTF8.GetString(body.ToArray()));
            Assert.Equal(2, body.Writes);
            Assert.Empty(reported);
        }
        finally
        {
            body.Released.TrySetResult();
            await cancelling.CancelAsync();
            await serving.WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task Settles_every_held_write_once_its_response_drains()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { Window = 2, Heartbeat = Timeout.InfiniteTimeSpan });
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        using var body = new HeldResponseBody();
        var context = new DefaultHttpContext();
        var credited = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        service.Server.Router.Debug += (_, envelope) =>
        {
            if (envelope.Header is CreditHeader { Paced: true, CreditEnd: >= 4 })
            {
                credited.TrySetResult();
            }
        };
        var reported = ReportedBy(gateway);

        context.Request.Method = "POST";
        context.Request.Host = new HostString("127.0.0.1");
        context.Request.ContentType = "application/json";
        context.Request.Headers.Accept = "text/event-stream";
        context.Request.ContentLength = 2;
        context.Request.Body = new MemoryStream("{}"u8.ToArray());
        context.RequestAborted = cancelling.Token;
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/api/Transcoding/watch";
        context.Response.Body = body;
        var serving = gateway.Answer(context);

        try
        {
            await body.Writing.Task.WaitAsync(Patience, Cancelled);
            var notifying = Task.WhenAll(service.Watched(2), service.Watched(1));
            await notifying.WaitAsync(Patience, Cancelled);

            Assert.Equal(1, body.Writes);
            body.Released.TrySetResult();
            await notifying.WaitAsync(Patience, Cancelled);
            await credited.Task.WaitAsync(Patience, Cancelled);

            Assert.Equal("event: result\nid: 1\ndata: {}\n\nid: 2\ndata: {\"remaining\":2}\n\nid: 3\ndata: {\"remaining\":1}\n\n", Encoding.UTF8.GetString(body.ToArray()));
            Assert.Equal(3, body.Writes);
            Assert.Empty(reported);
        }
        finally
        {
            body.Released.TrySetResult();
            await cancelling.CancelAsync();
            await serving.WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task Releases_a_stream_closed_while_its_response_waits_for_drainage()
    {
        await using var service = await TranscodingService.Start();
        var clock = new FakeTimeProvider();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with
        {
            Clock = clock,
            Heartbeat = TimeSpan.FromSeconds(1),
        });
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        using var body = new HeldResponseBody();
        var context = new DefaultHttpContext();
        var reported = ReportedBy(gateway);

        context.Request.Method = "POST";
        context.Request.Host = new HostString("127.0.0.1");
        context.Request.ContentType = "application/json";
        context.Request.Headers.Accept = "text/event-stream";
        context.Request.ContentLength = 2;
        context.Request.Body = new MemoryStream("{}"u8.ToArray());
        context.RequestAborted = cancelling.Token;
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/api/Transcoding/watch";
        context.Response.Body = body;
        var serving = gateway.Answer(context);

        try
        {
            await body.Writing.Task.WaitAsync(Patience, Cancelled);
            await cancelling.CancelAsync();
            var aborted = await body.Aborted.Task.WaitAsync(Patience, Cancelled);

            Assert.Equal(cancelling.Token, aborted);
            await serving.WaitAsync(Patience, Cancelled);
            await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });
            await service.Watched(2);
            clock.Advance(TimeSpan.FromSeconds(1));

            Assert.Equal(1, body.Writes);
            Assert.Empty(body.ToArray());
            Assert.Empty(reported);
        }
        finally
        {
            body.Released.TrySetResult();
            await cancelling.CancelAsync();
            await serving.WaitAsync(Patience, Cancelled);
        }
    }

    // transcoding 10.2
    [Fact]
    public async Task Drops_a_response_its_reader_leaves_unread_past_its_deadline_reported()
    {
        foreach (var kind in new[] { "answer", "problem", "document", "event" })
        {
            await using var service = await TranscodingService.Start();
            await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with
            {
                Heartbeat = Timeout.InfiniteTimeSpan,
                MinimumSendBytesPerSecond = 1_000_000,
                SendGracePeriod = TimeSpan.FromMilliseconds(1),
                MaximumExchanges = 1,
                MaximumConnections = 1,
            });
            using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
            using var body = new HeldResponseBody();
            var lifetime = new DeadlineLifetime(cancelling);
            var context = PaceContext(kind, cancelling.Token);
            context.Features.Set<IHttpRequestLifetimeFeature>(lifetime);
            context.Response.Body = body;
            var reported = ReportedBy(gateway);
            var serving = gateway.Answer(context);
            try
            {
                // * no release competes with the deadline: its abort ends the held write.
                await body.Writing.Task.WaitAsync(Patience, Cancelled);
                Assert.Equal(cancelling.Token, await body.Aborted.Task.WaitAsync(Patience, Cancelled));
                await serving.WaitAsync(Patience, Cancelled);
                await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });
                await service.Watched(2);
                Assert.Equal(1, lifetime.Aborts);
                Assert.Equal(1, body.Writes);
                Assert.Equal(kind == "problem" ? 404 : 200, context.Response.StatusCode);
                Assert.Empty(body.ToArray());
                using var probeBody = new SliceBody();
                using var probeCancellation = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
                var probe = PaceContext(kind == "event" ? "event" : "answer", probeCancellation.Token);
                probe.Response.Body = probeBody;
                var probing = gateway.Answer(probe);
                await probeBody.FirstWritten.Task.WaitAsync(Patience, Cancelled);
                Assert.Equal(200, probe.Response.StatusCode);
                if (kind == "event") { await probeCancellation.CancelAsync(); }
                await probing.WaitAsync(Patience, Cancelled);
                await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });
                Assert.Equal(["the response is dropped: minimumSendBytesPerSecond 1000000 after sendGracePeriod 1ms"], reported);
            }
            finally { body.Released.TrySetResult(); await cancelling.CancelAsync(); await serving.WaitAsync(Patience, Cancelled); }
        }
    }

    [Fact]
    public async Task Counts_the_slices_its_body_has_not_taken_with_the_one_it_would_add()
    {
        foreach (var bound in new[] { 5, 6 })
        {
            await using var service = await TranscodingService.Start();
            await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { Document = "{}"u8.ToArray(), MaximumUnsentBytes = bound });
            using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
            using var body = new MemoryStream();
            var context = PaceContext("document", cancelling.Token);
            var lifetime = new DeadlineLifetime(cancelling);
            context.Features.Set<IHttpRequestLifetimeFeature>(lifetime);
            context.Response.Body = body;
            // four bytes held by the host before this write's two bytes are handed to it
            context.Response.BodyWriter.GetMemory(4).Span[..4].Fill((byte)'h');
            context.Response.BodyWriter.Advance(4);
            Assert.Equal(4, context.Response.BodyWriter.UnflushedBytes);
            var reported = ReportedBy(gateway);
            await gateway.Answer(context).WaitAsync(Patience, Cancelled);
            if (bound == 5)
            {
                Assert.Equal(1, lifetime.Aborts);
                Assert.Empty(body.ToArray());
                Assert.Equal(["the response is dropped: maximumUnsentBytes 5 bytes"], reported);
            }
            else
            {
                Assert.Equal(0, lifetime.Aborts);
                // the stream adapter also flushes its four buffered bytes when the host completes
                Assert.Equal("{}hhhh", Encoding.UTF8.GetString(body.ToArray()));
                Assert.Empty(reported);
            }
        }
    }

    // transcoding 10.2
    [Fact]
    public async Task Drops_a_response_past_maximum_unsent_bytes_before_its_head_reported()
    {
        foreach (var kind in new[] { "answer", "problem", "document", "event" })
        {
            await using var service = await TranscodingService.Start();
            await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { MaximumUnsentBytes = 1, Heartbeat = Timeout.InfiniteTimeSpan });
            using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
            using var body = new MemoryStream();
            var lifetime = new DeadlineLifetime(cancelling);
            var context = PaceContext(kind, cancelling.Token);
            context.Features.Set<IHttpRequestLifetimeFeature>(lifetime);
            context.Response.Body = body;
            var reported = ReportedBy(gateway);
            await gateway.Answer(context).WaitAsync(Patience, Cancelled);
            await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });
            await service.Watched(2);
            Assert.Equal(1, lifetime.Aborts);
            Assert.Equal(kind == "problem" ? 404 : 200, context.Response.StatusCode);
            Assert.Empty(body.ToArray());
            Assert.Equal(["the response is dropped: maximumUnsentBytes 1 byte"], reported);
        }
    }

    [Fact]
    public async Task Writes_whole_answers_and_documents_in_slices_of_at_most_64_KiB()
    {
        var bytes = Enumerable.Repeat((byte)'a', 3 * 64 * 1024 + 7).ToArray();
        foreach (var kind in new[] { "answer", "document" })
        {
            await using var service = await TranscodingService.Start();
            await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { Document = bytes });
            var context = PaceContext(kind, Cancelled);
            using var body = new SliceBody();
            using var request = new MemoryStream(bytes);
            if (kind == "answer")
            {
                context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/api/Transcoding/raw";
                context.Request.ContentType = "application/octet-stream";
                context.Request.ContentLength = bytes.Length;
                context.Request.Body = request;
            }
            context.Response.Body = body;
            var reported = ReportedBy(gateway);
            await gateway.Answer(context).WaitAsync(Patience, Cancelled);
            Assert.Equal(200, context.Response.StatusCode);
            Assert.Equal(bytes, body.ToArray());
            Assert.Equal([65536, 65536, 65536, 7], body.Sizes);
            Assert.Empty(reported);
        }
    }

    // transcoding 10.2
    [Fact]
    public async Task Bounds_an_accepted_slice_until_its_pending_bytes_are_flushed()
    {
        var bytes = Enumerable.Repeat((byte)'a', 3 * 65536 + 7).ToArray();
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { MinimumSendBytesPerSecond = 1_000_000, SendGracePeriod = TimeSpan.FromMilliseconds(1) });
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var lifetime = new DeadlineLifetime(cancelling);
        var context = PaceContext("answer", cancelling.Token);
        context.Features.Set<IHttpRequestLifetimeFeature>(lifetime);
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/api/Transcoding/raw";
        context.Request.ContentType = "application/octet-stream";
        context.Request.ContentLength = bytes.Length;
        context.Request.Body = new MemoryStream(bytes);
        using var body = new HeldFlushBody();
        context.Response.Body = body;
        var reported = ReportedBy(gateway);
        var serving = gateway.Answer(context);
        await body.Flushing.Task.WaitAsync(Patience, Cancelled);
        await serving.WaitAsync(Patience, Cancelled);
        await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });
        Assert.Equal(1, lifetime.Aborts);
        Assert.Equal([65536], body.Sizes);
        Assert.Equal(65536, body.Length);
        Assert.Equal(["the response is dropped: minimumSendBytesPerSecond 1000000 after sendGracePeriod 1ms"], reported);
    }

    [Fact]
    public async Task Stops_a_document_silently_when_its_client_goes_during_a_write()
    {
        var bytes = Enumerable.Repeat((byte)'a', 2 * 65536 + 7).ToArray();
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { Document = bytes });
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var lifetime = new DeadlineLifetime(cancelling);
        var context = PaceContext("document", cancelling.Token);
        context.Features.Set<IHttpRequestLifetimeFeature>(lifetime);
        using var body = new FailedDocumentBody(new IOException("the document write failed"));
        context.Response.Body = body;
        var reported = ReportedBy(gateway);

        await gateway.Answer(context).WaitAsync(Patience, Cancelled);

        Assert.Empty(body.ToArray());
        Assert.Equal([65536], body.Sizes);
        Assert.Equal(0, lifetime.Aborts);
        Assert.Empty(reported);
    }

    [Fact]
    public async Task Stops_a_document_when_its_response_write_throws()
    {
        var bytes = Enumerable.Repeat((byte)'a', 2 * 65536 + 7).ToArray();
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { Document = bytes });
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var context = PaceContext("document", cancelling.Token);
        using var body = new FailedDocumentBody(new InvalidOperationException("the document write failed"));
        // * its head counts as sent once its body is written to, as on a host, so no problem follows the report
        context.Features.Set<IHttpResponseFeature>(new WrittenResponseFeature(() => { return body.Sizes.Count > 0; }));
        context.Response.Body = body;
        var reported = ReportedBy(gateway);

        await gateway.Answer(context).WaitAsync(Patience, Cancelled);

        Assert.Empty(body.ToArray());
        Assert.Equal([65536], body.Sizes);
        Assert.Equal(["the document write failed"], reported);
    }

    [Fact]
    public async Task Stops_a_stream_when_its_response_write_throws()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var lifetime = new DeadlineLifetime(cancelling);
        var context = PaceContext("event", cancelling.Token);
        using var body = new FailedStreamBody();
        context.Features.Set<IHttpRequestLifetimeFeature>(lifetime);
        context.Features.Set<IHttpResponseFeature>(new WrittenResponseFeature(() => { return body.Writes > 0; }));
        context.Response.Body = body;
        var reported = ReportedBy(gateway);
        var serving = gateway.Answer(context);

        try
        {
            // * its result goes; the write of its first notification throws, which ends its exchange
            await body.FirstWritten.Task.WaitAsync(Patience, Cancelled);
            await service.Watched(2);
            await serving.WaitAsync(Patience, Cancelled);
            await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });

            Assert.Equal(2, body.Writes);
            Assert.Equal("event: result\nid: 1\ndata: {}\n\n", Encoding.UTF8.GetString(body.ToArray()));
            Assert.Equal(["the stream write failed"], reported);
            Assert.Equal(1, lifetime.Aborts);
        }
        finally
        {
            await cancelling.CancelAsync();
            await serving.WaitAsync(Patience, Cancelled);
        }
    }

    // Kestrel hands the context of an HTTP/2 stream that ended to the next one of its connection
    [Fact]
    public async Task Writes_nothing_of_a_stream_whose_client_left_on_the_context_its_host_gives_the_next_exchange()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null));
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var context = PaceContext("event", cancelling.Token);
        using var body = new DeafStreamBody();
        context.Response.Body = body;
        var reported = ReportedBy(gateway);
        var serving = gateway.Answer(context);

        await body.FirstWritten.Task.WaitAsync(Patience, Cancelled);
        await service.Watched(2);
        await body.Held.Task.WaitAsync(Patience, Cancelled);

        // * its client leaves as a notification is written: the failure that ends it waits behind that write
        await cancelling.CancelAsync();
        await serving.WaitAsync(Patience, Cancelled);
        await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });

        using var next = new MemoryStream();
        context.Features.Set<IHttpResponseFeature>(new HttpResponseFeature());
        context.Features.Set<IHttpResponseBodyFeature>(new StreamResponseBodyFeature(next));
        context.RequestAborted = Cancelled;
        body.Released.TrySetResult();
        await Task.Delay(TimeSpan.FromMilliseconds(200), Cancelled);

        Assert.Null(context.Response.ContentType);
        Assert.Empty(context.Response.Headers);
        Assert.Empty(next.ToArray());
        Assert.Empty(reported);
    }

    // Kestrel holds the write a stuck HTTP/2 socket has not taken past the reset of its stream
    [Fact]
    public async Task Leaves_the_context_of_a_stream_whose_client_left_to_its_host_once_the_write_it_holds_passes_its_deadline()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { Heartbeat = Timeout.InfiniteTimeSpan, MinimumSendBytesPerSecond = 1_000_000, SendGracePeriod = TimeSpan.FromMilliseconds(500) });
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var context = PaceContext("event", cancelling.Token);
        using var body = new DeafStreamBody();
        context.Response.Body = body;
        var serving = gateway.Answer(context);

        await body.FirstWritten.Task.WaitAsync(Patience, Cancelled);
        await service.Watched(2);
        await body.Held.Task.WaitAsync(Patience, Cancelled);
        await cancelling.CancelAsync();
        await serving.WaitAsync(Patience, Cancelled);

        // * its host's again, and the next exchange's
        using var next = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var lifetime = new DeadlineLifetime(next);
        context.Features.Set<IHttpRequestLifetimeFeature>(lifetime);

        // the deadline and two checks of its pace
        await Task.Delay(TimeSpan.FromMilliseconds(2_500), Cancelled);
        body.Released.TrySetResult();

        Assert.Equal(0, lifetime.Aborts);
    }

    // transcoding 10.2; a stream's exchange waits for none of its writes, so none of their drops
    [Fact]
    public async Task Leaves_the_context_of_a_stream_whose_client_left_to_its_host_as_the_drop_of_its_write_is_reported()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { Heartbeat = Timeout.InfiniteTimeSpan, MinimumSendBytesPerSecond = 1_000_000, SendGracePeriod = TimeSpan.FromMilliseconds(1) });
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var context = PaceContext("event", cancelling.Token);
        using var body = new DeafStreamBody();
        context.Response.Body = body;

        var reporting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var told = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var mayReturn = new ManualResetEventSlim();

        gateway.Error += (_) =>
        {
            reporting.TrySetResult();
            mayReturn.Wait(Patience, Cancelled);
            told.TrySetResult();
        };

        var serving = gateway.Answer(context);

        await body.FirstWritten.Task.WaitAsync(Patience, Cancelled);
        await service.Watched(2);

        // its client leaves as the drop of its second event is reported
        await reporting.Task.WaitAsync(Patience, Cancelled);
        await cancelling.CancelAsync();
        await serving.WaitAsync(Patience, Cancelled);

        using var next = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var lifetime = new DeadlineLifetime(next);

        context.Features.Set<IHttpRequestLifetimeFeature>(lifetime);
        mayReturn.Set();
        await told.Task.WaitAsync(Patience, Cancelled);
        await Task.Delay(TimeSpan.FromMilliseconds(200), Cancelled);
        body.Released.TrySetResult();

        Assert.Equal(0, lifetime.Aborts);
    }

    // its second write is held whatever cancels it
    private sealed class DeafStreamBody : MemoryStream
    {
        private int _writes;

        public TaskCompletionSource FirstWritten { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource Held { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource Released { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            _writes += 1;

            if (_writes == 1)
            {
                FirstWritten.TrySetResult();

                return;
            }

            Held.TrySetResult();
            await Released.Task;
        }
    }

    private sealed class FailedStreamBody : MemoryStream
    {
        public TaskCompletionSource FirstWritten { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public int Writes { get; private set; }

        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            Writes += 1;

            if (Writes > 1)
            {
                throw new InvalidOperationException("the stream write failed");
            }

            var written = base.WriteAsync(buffer, cancellationToken);

            FirstWritten.TrySetResult();

            return written;
        }
    }

    [Fact]
    public async Task Abandons_a_held_connection_when_its_response_closes()
    {
        var accepting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        CancellationToken accepted = default;
        await using var memory = new MemoryTransportServer(new MemoryTransportServerOptions
        {
            Accepting = async (token) =>
            {
                accepted = token;
                accepting.TrySetResult();
                await released.Task;
                token.ThrowIfCancellationRequested();
            },
        });
        await memory.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(memory, null));
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var context = PaceContext("document", cancelling.Token);
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/v1/books/2";
        using var body = new MemoryStream();
        context.Response.Body = body;
        var reported = ReportedBy(gateway);
        var serving = gateway.Answer(context);

        try
        {
            await accepting.Task.WaitAsync(Patience, Cancelled);
            Assert.False(accepted.IsCancellationRequested);
            await cancelling.CancelAsync();

            Assert.True(accepted.IsCancellationRequested);
            Assert.Empty(body.ToArray());
            Assert.Empty(context.Response.Headers);
            Assert.Empty(memory.ConnectionHandles);
            Assert.Empty(reported);
        }
        finally
        {
            released.TrySetResult();
        }
        await serving.WaitAsync(Patience, Cancelled);
        Assert.Empty(body.ToArray());
        Assert.Empty(context.Response.Headers);
        Assert.Empty(memory.ConnectionHandles);
        Assert.Empty(reported);
    }

    [Fact]
    public async Task Answers_500_without_detail_when_its_call_timer_fails()
    {
        var clock = new FailedCallTimer();
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with
        {
            Clock = clock,
            Timeout = TimeSpan.FromMilliseconds(54_321),
        });
        var context = PaceContext("document", Cancelled);
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/v1/books/2";
        using var body = new MemoryStream();
        context.Response.Body = body;
        var reported = ReportedBy(gateway);

        await gateway.Answer(context).WaitAsync(Patience, Cancelled);

        Assert.Equal(500, context.Response.StatusCode);
        Assert.Equal("{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}", Encoding.UTF8.GetString(body.ToArray()));
        Assert.False(context.Response.Headers.ContainsKey("bead-refusal"));
        Assert.Equal(1, clock.Attempts);
        Assert.Equal(["the call timer broke"], reported);
        await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });
    }

    private sealed class FailedCallTimer : TimeProvider
    {
        public int Attempts { get; private set; }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            if (dueTime == TimeSpan.FromMilliseconds(54_321))
            {
                Attempts += 1;
                throw new InvalidOperationException("the call timer broke");
            }

            return base.CreateTimer(callback, state, dueTime, period);
        }
    }

    private sealed class FailedDocumentBody(Exception failure) : MemoryStream
    {
        public List<int> Sizes { get; } = [];

        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            Sizes.Add(buffer.Length);
            throw failure;
        }
    }

    // a response whose host throws as its status is set, `times` times; the rest a plain feature's
    private sealed class FailingHeadFeature(int times) : IHttpResponseFeature
    {
        private readonly HttpResponseFeature _feature = new();
        private int _fails = times;

        public int StatusCode
        {
            get
            {
                return _feature.StatusCode;
            }
            set
            {
                if (_fails > 0)
                {
                    _fails -= 1;

                    throw new InvalidOperationException("the host would not write its head");
                }

                _feature.StatusCode = value;
            }
        }

        public string? ReasonPhrase
        {
            get
            {
                return _feature.ReasonPhrase;
            }
            set
            {
                _feature.ReasonPhrase = value;
            }
        }

        public IHeaderDictionary Headers
        {
            get
            {
                return _feature.Headers;
            }
            set
            {
                _feature.Headers = value;
            }
        }

        [Obsolete("The body is the response body feature's.")]
        public Stream Body
        {
            get
            {
                return _feature.Body;
            }
            set
            {
                _feature.Body = value;
            }
        }

        public bool HasStarted
        {
            get
            {
                return _feature.HasStarted;
            }
        }

        public void OnStarting(Func<object, Task> callback, object state)
        {
            _feature.OnStarting(callback, state);
        }

        public void OnCompleted(Func<object, Task> callback, object state)
        {
            _feature.OnCompleted(callback, state);
        }
    }

    // a response started once its body was written to, as a host's is
    private sealed class WrittenResponseFeature(Func<bool> isWritten) : HttpResponseFeature
    {
        public override bool HasStarted
        {
            get
            {
                return isWritten();
            }
        }
    }

    private sealed class HeldFlushBody : MemoryStream
    {
        public List<int> Sizes { get; } = [];
        public TaskCompletionSource Flushing { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            Sizes.Add(buffer.Length);
            return base.WriteAsync(buffer, cancellationToken);
        }
        public override async Task FlushAsync(CancellationToken cancellationToken)
        {
            Flushing.TrySetResult();
            var pending = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            await pending.Task.WaitAsync(cancellationToken);
        }
    }

    [Fact]
    public async Task Reports_each_drop_when_a_host_reuses_its_context()
    {
        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with { MaximumUnsentBytes = 1 });
        var context = PaceContext("problem", Cancelled);
        var reported = ReportedBy(gateway);
        for (var index = 0; index < 2; index++)
        {
            using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
            using var body = new MemoryStream();
            var lifetime = new DeadlineLifetime(cancelling);
            context.Features.Set<IHttpRequestLifetimeFeature>(lifetime);
            context.Response.Body = body;
            context.Response.Headers.Clear();
            await gateway.Answer(context).WaitAsync(Patience, Cancelled);
            Assert.Equal(1, lifetime.Aborts);
            Assert.Empty(body.ToArray());
        }
        Assert.Equal(Enumerable.Repeat("the response is dropped: maximumUnsentBytes 1 byte", 2), reported);
    }

    private static DefaultHttpContext PaceContext(string kind, CancellationToken token)
    {
        var hasBody = kind is "answer" or "event";
        var context = new DefaultHttpContext();
        context.Request.Method = hasBody ? "POST" : "GET";
        context.Request.Host = new HostString("127.0.0.1");
        if (hasBody)
        {
            context.Request.ContentType = "application/json";
            context.Request.ContentLength = 2;
            context.Request.Body = new MemoryStream("{}"u8.ToArray());
        }
        if (kind == "event") { context.Request.Headers.Accept = "text/event-stream"; }
        context.RequestAborted = token;
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = kind switch { "problem" => "/missing", "document" => "/openapi.json", "event" => "/api/Transcoding/watch", _ => "/api/Transcoding/echo" };
        return context;
    }

    private sealed class SliceBody : MemoryStream
    {
        public List<int> Sizes { get; } = [];
        public TaskCompletionSource FirstWritten { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            Sizes.Add(buffer.Length);
            FirstWritten.TrySetResult();
            return base.WriteAsync(buffer, cancellationToken);
        }
    }

    private sealed class DeadlineLifetime(CancellationTokenSource cancelling) : IHttpRequestLifetimeFeature
    {
        public CancellationToken RequestAborted { get; set; } = cancelling.Token;

        public int Aborts { get; private set; }

        public void Abort()
        {
            Aborts += 1;
            cancelling.Cancel();
        }
    }

    private sealed class HeldResponseBody : MemoryStream
    {
        public bool HoldFailure { get; init; }

        public TaskCompletionSource Writing { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource FirstWritten { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource Released { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource<CancellationToken> Aborted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource SecondWritten { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public int Writes { get; private set; }

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            Writes += 1;

            if (HoldFailure
                ? Encoding.UTF8.GetString(buffer.Span).StartsWith("event: failure", StringComparison.Ordinal)
                : Writes == 1)
            {
                Writing.TrySetResult();
                try
                {
                    await Released.Task.WaitAsync(cancellationToken);
                }
                catch (OperationCanceledException reason)
                {
                    Aborted.TrySetResult(reason.CancellationToken);
                    throw;
                }
            }

            await base.WriteAsync(buffer, cancellationToken);

            if (Writes == 1)
            {
                FirstWritten.TrySetResult();
            }

            if (Writes == 2)
            {
                SecondWritten.TrySetResult();
            }
        }
    }

    [Fact]
    public async Task Writes_a_comment_on_a_quiet_stream_each_heartbeat_on_its_clock_and_drops_one_past_maximumUnsentBytes()
    {
        var clock = new FakeTimeProvider();
        var started = await Started((options) =>
        {
            return options with { Clock = clock, Heartbeat = TimeSpan.FromSeconds(1) };
        });

        try
        {
            using var stream = await Opened(started.Port, OctetsOf(started.Port, new OwnCase(["POST /api/Transcoding/watch HTTP/1.1", "content-type: application/json", "accept: text/event-stream"], 200, "") { Body = "{}" }));

            await ReadUntil(stream, "data: {}\n\n");

            // * nothing written for a heartbeat: a comment, which no EventSource dispatches
            clock.Advance(TimeSpan.FromSeconds(1));

            Assert.EndsWith(":\n\r\n", await ReadUntil(stream, ":\n\r\n"), StringComparison.Ordinal);
        }
        finally
        {
            await Stopped(started);
        }

        // a stream's write past what its response may hold unsent: dropped, its socket aborted, nothing written
        var bounded = await Started((options) =>
        {
            return options with { MaximumUnsentBytes = 1 };
        });

        var reported = ReportedBy(bounded.Gateway);
        try
        {
            var dropped = await Received(bounded.Port, OctetsOf(bounded.Port, new OwnCase(["POST /api/Transcoding/watch HTTP/1.1", "content-type: application/json", "accept: text/event-stream"], 0, "") { Body = "{}" }));

            Assert.Empty(dropped);
            Assert.Equal(["the response is dropped: maximumUnsentBytes 1 byte"], reported);
        }
        finally
        {
            await Stopped(bounded);
        }
    }

    [Theory]
    [InlineData("io")]
    [InlineData("cancelled")]
    public async Task Stops_heartbeats_after_their_write_loses_its_response(string kind)
    {
        await using var service = await TranscodingService.Start();
        var clock = new FakeTimeProvider();
        await using var gateway = new HttpGateway(Exchanges.OptionsOf(service.Memory, null) with
        {
            Clock = clock,
            Heartbeat = TimeSpan.FromSeconds(1),
        });
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        Exception failure = kind switch
        {
            "io" => new IOException("the heartbeat response is gone"),
            _ => new OperationCanceledException("the heartbeat response is gone", cancelling.Token),
        };
        using var body = new HeartbeatResponseBody(failure);
        var context = new DefaultHttpContext();
        var reported = ReportedBy(gateway);

        context.Request.Method = "POST";
        context.Request.Host = new HostString("127.0.0.1");
        context.Request.ContentType = "application/json";
        context.Request.Headers.Accept = "text/event-stream";
        context.Request.ContentLength = 2;
        context.Request.Body = new MemoryStream("{}"u8.ToArray());
        context.RequestAborted = cancelling.Token;
        context.Features.Get<IHttpRequestFeature>()!.RawTarget = "/api/Transcoding/watch";
        context.Response.Body = body;
        var serving = gateway.Answer(context);

        try
        {
            await body.FirstWritten.Task.WaitAsync(Patience, Cancelled);
            clock.Advance(TimeSpan.FromSeconds(1));

            Assert.Equal(1, body.Heartbeats);
            Assert.Equal("event: result\nid: 1\ndata: {}\n\n", Encoding.UTF8.GetString(body.ToArray()));
            Assert.Empty(reported);
            await cancelling.CancelAsync();
            await serving.WaitAsync(Patience, Cancelled);
            await Until(() => { return service.Memory.ConnectionHandles.Count == 0; });
            clock.Advance(TimeSpan.FromSeconds(1));
            await service.Watched(2);

            Assert.Equal(1, body.Heartbeats);
            Assert.Equal(2, body.Writes);
            Assert.Empty(reported);
        }
        finally
        {
            await cancelling.CancelAsync();
            await serving.WaitAsync(Patience, Cancelled);
        }
    }

    private sealed class HeartbeatResponseBody(Exception failure) : MemoryStream
    {
        public TaskCompletionSource FirstWritten { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public int Heartbeats { get; private set; }

        public int Writes { get; private set; }

        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            Writes += 1;

            if (buffer.Span.SequenceEqual(":\n"u8))
            {
                Heartbeats += 1;
                throw failure;
            }

            var written = base.WriteAsync(buffer, cancellationToken);

            FirstWritten.TrySetResult();

            return written;
        }
    }

    [Fact]
    public async Task Writes_its_comment_a_heartbeat_after_its_last_write_and_none_while_writes_go()
    {
        var clock = new FakeTimeProvider();
        var started = await Started((options) =>
        {
            return options with { Clock = clock, Heartbeat = TimeSpan.FromSeconds(1) };
        });

        try
        {
            using var stream = await Opened(started.Port, OctetsOf(started.Port, new OwnCase(["POST /api/Transcoding/watch HTTP/1.1", "content-type: application/json", "accept: text/event-stream"], 200, "") { Body = "{}" }));

            await ReadUntil(stream, "data: {}\n\n");
            clock.Advance(TimeSpan.FromMilliseconds(600));
            await started.Service.Watched(2);
            await ReadUntil(stream, "\"remaining\":2");
            clock.Advance(TimeSpan.FromMilliseconds(600));

            // * 1.2 s after the result, 0.6 s after the notification: no comment came before this one
            await started.Service.Watched(1);
            Assert.DoesNotContain(":\n\r\n", await ReadUntil(stream, "\"remaining\":1"), StringComparison.Ordinal);

            clock.Advance(TimeSpan.FromSeconds(1));
            Assert.EndsWith(":\n\r\n", await ReadUntil(stream, ":\n\r\n"), StringComparison.Ordinal);
        }
        finally
        {
            await Stopped(started);
        }
    }

    // a socket's bytes, read until they hold `end`
    private static async Task<string> ReadUntil(Socket socket, string end)
    {
        var came = new List<byte>();
        var buffer = new byte[65_536];

        while (!Encoding.UTF8.GetString([.. came]).Contains(end, StringComparison.Ordinal))
        {
            var count = await socket.ReceiveAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

            if (count == 0)
            {
                throw new IOException($"the socket ended before {end}: {Encoding.UTF8.GetString([.. came])}");
            }

            came.AddRange(buffer.AsSpan(0, count));
        }

        return Encoding.UTF8.GetString([.. came]);
    }

    // whether its server keeps `socket` a second more: what comes on it read, a stream's heartbeats,
    // neither its end nor its reset among it
    private static bool IsKept(Socket socket)
    {
        var buffer = new byte[65_536];

        for (var since = TimeProvider.System.GetTimestamp(); TimeProvider.System.GetElapsedTime(since) < TimeSpan.FromSeconds(1);)
        {
            try
            {
                if (socket.Poll(TimeSpan.FromMilliseconds(50), SelectMode.SelectRead) && socket.Receive(buffer) == 0)
                {
                    return false;
                }
            }
            catch (SocketException)
            {
                return false;
            }
        }

        return true;
    }

    // the octets `socket` takes of `batch`, sent again and again until a send waits a second or
    // fails, or MostTaken went
    private static async Task<long> Taken(Socket socket, byte[] batch)
    {
        var taken = 0L;

        while (taken < MostTaken)
        {
            try
            {
                await socket.SendAsync(batch, Cancelled).AsTask().WaitAsync(TimeSpan.FromSeconds(1), Cancelled);
            }
            catch (Exception error) when (error is TimeoutException or SocketException)
            {
                break;
            }

            taken += batch.Length;
        }

        return taken;
    }

    // a request's head and a part of its body written on a socket of its own, that part sent again
    // each 20 ms while the socket lasts: what came to the end of its answer, a problem's closing
    // brace, and how long its socket took to close once that came
    private static async Task<(string Came, TimeSpan ClosedWithin)> RefusedAsItSends(int port, (string Head, string Each) request)
    {
        using var socket = await Opened(port, Encoding.ASCII.GetBytes(request.Head + request.Each));
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var each = Encoding.ASCII.GetBytes(request.Each);
        var sending = Task.Run(
            async () =>
            {
                try
                {
                    while (!stop.IsCancellationRequested)
                    {
                        await socket.SendAsync(each, stop.Token);
                        await Task.Delay(TimeSpan.FromMilliseconds(20), TimeProvider.System, stop.Token);
                    }
                }
                catch (Exception reason) when (reason is SocketException or OperationCanceledException or ObjectDisposedException)
                {
                    // its socket closed, or the test done
                }
            },
            Cancelled);

        try
        {
            var came = await ReadUntil(socket, "}");
            var answered = TimeProvider.System.GetTimestamp();
            var buffer = new byte[65_536];

            try
            {
                while (await socket.ReceiveAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled) > 0)
                {
                    // what follows its answer: nothing
                }
            }
            catch (SocketException)
            {
                // its close, a reset once its client sends on
            }

            return (came, TimeProvider.System.GetElapsedTime(answered));
        }
        finally
        {
            await stop.CancelAsync();
            await sending;
        }
    }

    // `octets` written on a socket of its own, and every byte that came back to its end, or its reset
    private static async Task<byte[]> Received(int port, byte[] octets)
    {
        using var socket = await Opened(port, octets);
        var came = new List<byte>();
        var buffer = new byte[65_536];

        while (true)
        {
            int count;

            try
            {
                count = await socket.ReceiveAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
            }
            catch (SocketException)
            {
                break;
            }

            if (count == 0)
            {
                break;
            }

            came.AddRange(buffer.AsSpan(0, count));
        }

        return [.. came];
    }

    // a chunked body of ASCII, its chunks joined
    private static string Dechunked(string body)
    {
        var joined = new StringBuilder();
        var at = 0;

        while (at < body.Length)
        {
            var end = body.IndexOf("\r\n", at, StringComparison.Ordinal);
            var size = int.Parse(body[at..end], NumberStyles.HexNumber, CultureInfo.InvariantCulture);

            if (size == 0)
            {
                break;
            }

            joined.Append(body, end + 2, size);
            at = end + 2 + size + 2;
        }

        return joined.ToString();
    }

    // a request's octets as a socket of the test's own writes them: its lines, a host of the
    // gateway's own where they name none, its length, its body
    private static byte[] OctetsOf(int port, OwnCase given)
    {
        var lines = new List<string> { given.Lines[0] };
        var fields = given.Lines.Skip(1).ToList();

        if (!fields.Any((field) =>
        {
            return field.StartsWith("host:", StringComparison.OrdinalIgnoreCase);
        }))
        {
            lines.Add($"host: 127.0.0.1:{port}");
        }

        lines.AddRange(fields);

        if (given.Body.Length > 0 && !fields.Any((field) =>
        {
            return field.StartsWith("transfer-encoding:", StringComparison.OrdinalIgnoreCase);
        }))
        {
            lines.Add($"content-length: {Encoding.UTF8.GetByteCount(given.Body)}");
        }

        lines.AddRange(["connection: close", "", given.Body]);

        return Encoding.UTF8.GetBytes(string.Join("\r\n", lines));
    }

    // a socket of the test's own to the gateway on `port`, `octets` written on it
    private static async Task<Socket> Opened(int port, byte[] octets)
    {
        var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };

        await socket.ConnectAsync(IPAddress.Loopback, port, Cancelled);
        await socket.SendAsync(octets, Cancelled);

        return socket;
    }

    // a JSON call of `{}` to `path`, its fields beside it, on a socket of its own: its status, its
    // fields as they came and its body
    private static Task<(int Status, Dictionary<string, string> Fields, string Body)> Over(int port, (string Path, string[] Fields) call)
    {
        return Exchanged(port, OctetsOf(port, new OwnCase([$"POST {call.Path} HTTP/1.1", "content-type: application/json", .. call.Fields], 0, "") { Body = "{}" }));
    }

    private static Task<(int Status, Dictionary<string, string> Fields, string Body)> WhoAmIOver(int port, string[] fields)
    {
        return Over(port, ("/api/Transcoding/whoAmI", fields));
    }

    // a problem's detail, none when it holds none
    private static string? DetailOf(string body)
    {
        using var problem = JsonDocument.Parse(body);

        return problem.RootElement.TryGetProperty("detail", out var detail) ? detail.GetString() : null;
    }

    // `octets` written on a socket of its own, and the response read whole, to the socket's end
    private static async Task<(int Status, Dictionary<string, string> Fields, string Body)> Exchanged(int port, byte[] octets)
    {
        using var socket = await Opened(port, octets);
        var came = new List<byte>();
        var buffer = new byte[65_536];

        while (true)
        {
            int count;

            try
            {
                count = await socket.ReceiveAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
            }
            catch (SocketException)
            {
                break;
            }

            if (count == 0)
            {
                break;
            }

            came.AddRange(buffer.AsSpan(0, count));
        }

        var text = Encoding.UTF8.GetString([.. came]);
        var end = text.IndexOf("\r\n\r\n", StringComparison.Ordinal);
        var head = text[..end].Split("\r\n");
        var fields = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        foreach (var field in head.Skip(1))
        {
            var colon = field.IndexOf(':', StringComparison.Ordinal);

            fields[field[..colon].Trim()] = field[(colon + 1)..].Trim();
        }

        return (int.Parse(head[0].Split(' ')[1], CultureInfo.InvariantCulture), fields, text[(end + 4)..]);
    }

    // a gateway mapped as the fallback of an application of Kestrel's, behind a middleware that
    // reads each request's body first, by its x-reader, as the server it is mounted on may; and
    // the port it listens on
    private static async Task<(WebApplication Application, int Port)> MountedBehindReader(HttpGateway gateway, HttpProtocols protocols = HttpProtocols.Http1)
    {
        var builder = WebApplication.CreateSlimBuilder();

        builder.Logging.ClearProviders();
        builder.WebHost.UseKestrel((kestrel) =>
        {
            kestrel.Listen(IPAddress.Loopback, 0, (listen) =>
            {
                listen.Protocols = protocols;
            });
        });

        var application = builder.Build();

        application.Use(ReadBefore);
        application.MapBeadGateway(gateway);
        await application.StartAsync(Cancelled);

        return (application, new Uri(application.Urls.First()).Port);
    }

    // a request's body read before the gateway takes it, by its x-reader: taken whole, two bytes
    // peeked, its reader completed, its first read examined and left, or buffered and read whole,
    // in part, through its reader or not at all, copied into a stream of the middleware's own, one that
    // reads it synchronously put in its place, or its next read cancelled; or its raw target emptied; any
    // other, untouched
    private static async Task ReadBefore(HttpContext context, RequestDelegate next)
    {
        var request = context.Request;
        var aborted = context.RequestAborted;

        switch (request.Headers["x-reader"].ToString())
        {
            case "untargeted":
                {
                    context.Features.GetRequiredFeature<IHttpRequestFeature>().RawTarget = "";

                    break;
                }
            case "taken":
                {
                    await request.Body.CopyToAsync(Stream.Null, aborted);

                    break;
                }
            case "peek":
                {
                    _ = await request.Body.ReadAsync(new byte[2], aborted);

                    break;
                }
            case "completed":
                {
                    await Drained(request);
                    await request.BodyReader.CompleteAsync();

                    break;
                }
            case "examine":
                {
                    var read = await request.BodyReader.ReadAsync(aborted);

                    request.BodyReader.AdvanceTo(read.Buffer.Start, read.Buffer.End);

                    break;
                }
            case "buffered":
                {
                    request.EnableBuffering();
                    await request.Body.CopyToAsync(Stream.Null, aborted);

                    break;
                }
            case "buffering":
                {
                    request.EnableBuffering();

                    break;
                }
            case "buffered-partial":
                {
                    request.EnableBuffering();
                    _ = await request.Body.ReadAsync(new byte[2], aborted);

                    break;
                }
            case "buffered-pipe":
                {
                    request.EnableBuffering();
                    await Drained(request);

                    break;
                }
            case "replaced":
                {
                    var copy = new MemoryStream();

                    await request.Body.CopyToAsync(copy, aborted);
                    request.Body = copy;

                    break;
                }
            case "synchronous":
                {
                    request.Body = new SynchronousBody(request.Body);

                    break;
                }
            case "cancelled":
                {
                    request.BodyReader.CancelPendingRead();

                    break;
                }
            default:
                {
                    break;
                }
        }

        await next(context);
    }

    // a request's body read through its reader to its end, its reader left open
    private static async Task Drained(HttpRequest request)
    {
        while (true)
        {
            var read = await request.BodyReader.ReadAsync(request.HttpContext.RequestAborted);

            request.BodyReader.AdvanceTo(read.Buffer.End);

            if (read.IsCompleted)
            {
                return;
            }
        }
    }

    // a request to echo's route, its fields and its body as they go
    private static byte[] EchoOctetsOf(int port, (string[] Fields, string Body) request)
    {
        string[] lines = ["POST /api/Transcoding/echo HTTP/1.1", $"host: 127.0.0.1:{port}", "content-type: application/json", .. request.Fields, "", request.Body];

        return Encoding.UTF8.GetBytes(string.Join("\r\n", lines));
    }

    // what a case's response parts from it: its status, its mark, and its problem's words exactly
    private static List<string> PartsOf((int Status, Dictionary<string, string> Fields, string Body) answered, OwnCase expected)
    {
        var parts = new List<string>();
        string? detail = null;

        if (answered.Body.Length > 0)
        {
            using var problem = JsonDocument.Parse(answered.Body);

            if (problem.RootElement.TryGetProperty("detail", out var given))
            {
                detail = given.GetString();
            }
        }

        if (answered.Status != expected.Status)
        {
            parts.Add($"{expected.Words}: status {answered.Status}");
        }

        if (answered.Fields.GetValueOrDefault("bead-refusal") != expected.Reason)
        {
            parts.Add($"{expected.Words}: bead-refusal {answered.Fields.GetValueOrDefault("bead-refusal")}");
        }

        if (detail != expected.Words)
        {
            parts.Add($"{expected.Words}: detail {detail}");
        }

        return parts;
    }

    // a gateway of the service started, its client, and the port it listens on
    private sealed record Fixture(TranscodingService Service, HttpGateway Gateway, HttpClient Client, int Port);

    // the sockets of three exchanges under way: a call, a stream, and a body still coming
    private sealed record UnderWay(Socket Call, Socket Stream, Socket Late) : IDisposable
    {
        public void Dispose()
        {
            Call.Dispose();
            Stream.Dispose();
            Late.Dispose();
        }
    }

    // a start held as it binds: told once it binds, and let bind once the test says
    private sealed class HeldBinding
    {
        public TaskCompletionSource Binding { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource Bound { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public int Bindings { get; set; }
    }

    // a refusal or a failure of the gateway's own, as a request meets it: its request's line and
    // fields, its status, its words; its body, and its mark, none for a failure of its own
    private sealed record OwnCase(string[] Lines, int Status, string Words)
    {
        public string Body { get; init; } = "";

        public string? Reason { get; init; }
    }

    // a middleware's stream over the server's that overrides Read alone, which Kestrel refuses of its
    // own body with an InvalidOperationException
    private sealed class SynchronousBody(Stream body) : MemoryStream
    {
        public override bool CanSeek
        {
            get { return false; }
        }

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            return ValueTask.FromResult(body.Read(buffer.Span));
        }
    }

    // a clock whose time breaks as it is read
    private sealed class BrokenClock : TimeProvider
    {
        public override long GetTimestamp()
        {
            throw new InvalidOperationException("the clock broke");
        }
    }
}
