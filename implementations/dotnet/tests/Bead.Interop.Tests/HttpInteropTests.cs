using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Bead.Transcoding.Http;
using Bead.Transcoding.V1;
using Bead.Transport.Http;
using Google.Protobuf.WellKnownTypes;

namespace Bead.Interop.Tests;

/// <summary>
/// The generated C# HTTP client against the TypeScript gateway, and against the Rust one, the cases
/// of the trait <c>server=Rust</c>, where <c>BEAD_INTEROP_RUST_SERVER</c> names its built binary;
/// and the C# HTTP client against each one's HTTP server, started anew at a pathname that needs
/// encoding; twins of interop.test.ts.
/// </summary>
public sealed class HttpInteropTests(InteropTests.TypeScriptServer server, InteropTests.RustServer rust)
{
    private const string Reason = "it starts the TypeScript server, and Node or the TypeScript side are not installed";

    // the gateway each test calls
    private const string TypeScript = "TypeScript";
    private const string Rust = "Rust";

    // the server's pathname, and the client's, which writes the same path,
    // /bead%20path/%C3%A9%7C%5Bx%5D%25 (spec 15.40)
    private const string ServedPathname = "/bead path/é|[x]%";
    private const string ConnectedPathname = "bead path/é|[x]%";

    /// <summary>How long a stream waits for its place: the gateway keeps one stream an address.</summary>
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    private async Task<Uri> Gateway(string side)
    {
        var port = side == Rust ? await rust.GatewayPort() : (await server.Ports()).GatewayPort;

        return new Uri($"http://127.0.0.1:{port}");
    }

    // ! the side's interop server, started anew at ServedPathname, given no broker: a second link of
    // its participant's id would take its side's server over
    private static Process StartedAtPathname(string side)
    {
        var start = side == Rust
            ? new ProcessStartInfo(InteropTests.RustServer.Path ?? throw new InvalidOperationException(InteropTests.RustServer.Unnamed))
            : new ProcessStartInfo("node", "interop/serve.ts") { WorkingDirectory = InteropTests.TypeScriptServer.TypeScript() };

        start.RedirectStandardInput = true;
        start.RedirectStandardOutput = true;
        start.UseShellExecute = false;
        start.Environment["BEAD_INTEROP_PATHNAME"] = ServedPathname;
        start.Environment.Remove("BEAD_MQTT_URL");
        start.Environment.Remove("BEAD_AMQP_URL");

        return Process.Start(start) ?? throw new InvalidOperationException($"the {side} interop server did not start");
    }

    // * a stream's end, once the gateway frees the place the test before held: busy before any entry, it goes again
    private static async Task<FailureException> FailureOnceAdmitted(Func<Task> stream)
    {
        var since = Stopwatch.GetTimestamp();

        while (true)
        {
            var failure = await Assert.ThrowsAsync<FailureException>(stream);

            if (failure.Code != (ushort)ProtocolCode.CapacityExceeded || Stopwatch.GetElapsedTime(since) > Patience)
            {
                return failure;
            }

            await Task.Delay(TimeSpan.FromMilliseconds(50), Cancelled);
        }
    }

    // a stream's first entry, once the gateway has its place, as FailureOnceAdmitted waits for it
    private static async Task<IAsyncEnumerator<T>> OpenedOnceAdmitted<T>(Func<IAsyncEnumerator<T>> open)
    {
        var since = Stopwatch.GetTimestamp();

        while (true)
        {
            var stream = open();

            try
            {
                Assert.True(await stream.MoveNextAsync());

                return stream;
            }
            catch (FailureException failure) when (failure.Code == (ushort)ProtocolCode.CapacityExceeded && Stopwatch.GetElapsedTime(since) <= Patience)
            {
                await stream.DisposeAsync();
                await Task.Delay(TimeSpan.FromMilliseconds(50), Cancelled);
            }
        }
    }

    [Theory(Skip = Reason, SkipUnless = nameof(InteropTests.IsInterop), SkipType = typeof(InteropTests))]
    [InlineData(TypeScript)]
    [InlineData(Rust, Skip = InteropTests.RustServer.Reason, SkipUnless = nameof(InteropTests.IsRustInterop), SkipType = typeof(InteropTests), Traits = ["server", "Rust"])]
    public async Task Calls_the_other_gateway_with_protobuf_JSON_and_every_native_encoding(string side)
    {
        using var client = new TranscodingHttpClient(await Gateway(side));
        var book = await client.GetBook(new GetBookRequest { Name = "shelves/a/books/b", Revision = 7 });

        Assert.Equal(new Book { Name = "shelves/a/books/b", Pages = 7, Title = "A tale" }, book);
        Assert.Equal("Ada\r\nJosé", await client.Text("Ada\r\nJosé"));
        Assert.Equal(new byte[] { 0, 127, 255 }, (await client.Raw(new byte[] { 0, 127, 255 })).ToArray());
        Assert.Equal("{\"a\":\"José\",\"z\":[true,null]}", (await client.Json(PayloadCodecs.Json.Decode(Encoding.UTF8.GetBytes("{\"z\":[true,null],\"a\":\"José\"}")))).GetRawText());
    }

    [Theory(Skip = Reason, SkipUnless = nameof(InteropTests.IsInterop), SkipType = typeof(InteropTests))]
    [InlineData(TypeScript)]
    [InlineData(Rust, Skip = InteropTests.RustServer.Reason, SkipUnless = nameof(InteropTests.IsRustInterop), SkipType = typeof(InteropTests), Traits = ["server", "Rust"])]
    public async Task Reads_the_other_gateway_problems_and_presents_its_authorization(string side)
    {
        using var client = new TranscodingHttpClient(await Gateway(side));
        var application = await Assert.ThrowsAsync<FailureException>(() => { return client.Fail(new FailRequest { Detail = "by choice" }); });
        var protocol = await Assert.ThrowsAsync<FailureException>(() => { return client.WhoAmI(new Empty()); });

        Assert.Equal((1, FailureScope.Application, "by choice"), ((int)application.Code, application.Scope, application.Detail));
        Assert.Equal((ProtocolCode.SessionRequired, FailureScope.Protocol), ((ProtocolCode)protocol.Code, protocol.Scope));
        Assert.Equal("ada", (await client.WhoAmI(new Empty(), new Transcoding.HttpCallOptions { Authorization = "Bearer good" })).Session);
    }

    [Theory(Skip = Reason, SkipUnless = nameof(InteropTests.IsInterop), SkipType = typeof(InteropTests))]
    [InlineData(TypeScript)]
    [InlineData(Rust, Skip = InteropTests.RustServer.Reason, SkipUnless = nameof(InteropTests.IsRustInterop), SkipType = typeof(InteropTests), Traits = ["server", "Rust"])]
    public async Task Reads_the_other_gateway_result_notifications_and_ending_failure(string side)
    {
        using var client = new TranscodingHttpClient(await Gateway(side));
        var received = new List<(bool IsResult, int Value)>();
        var failed = await FailureOnceAdmitted(async () =>
        {
            received.Clear();

            await foreach (var entry in client.SubscribeTicks(new TicksRequest { From = 2 }))
            {
                received.Add((entry.IsResult, entry.IsResult ? entry.Result!.Ticks : entry.Notification!.Remaining));
            }
        });

        Assert.Equal((2, FailureScope.Application), ((int)failed.Code, failed.Scope));
        Assert.Equal([(true, 2), (false, 1), (false, 0)], received);
    }

    [Theory(Skip = Reason, SkipUnless = nameof(InteropTests.IsInterop), SkipType = typeof(InteropTests))]
    [InlineData(TypeScript)]
    [InlineData(Rust, Skip = InteropTests.RustServer.Reason, SkipUnless = nameof(InteropTests.IsRustInterop), SkipType = typeof(InteropTests), Traits = ["server", "Rust"])]
    public async Task Reads_the_other_gateway_own_route_size_and_busy_refusals(string side)
    {
        var url = await Gateway(side);
        using var missing = new TranscodingHttpClient(new Uri(url, "/missing/"));
        var route = await Assert.ThrowsAsync<FailureException>(() => { return missing.Json(PayloadCodecs.Json.Decode("null"u8.ToArray())); });
        Assert.Equal(((ushort)ProtocolCode.DestinationUnreachable, FailureOrigin.Peer, "the HTTP call answers 404; a path no route matches"), (route.Code, route.Origin, route.Detail));
        using var client = new TranscodingHttpClient(url);
        var size = await Assert.ThrowsAsync<FailureException>(() => { return client.Text(new string('x', 1025)); });
        Assert.Equal(((ushort)ProtocolCode.PayloadTooLarge, FailureOrigin.Peer), (size.Code, size.Origin));
        await using var iterator = await OpenedOnceAdmitted(() => { return client.SubscribeWatch(new Empty()).GetAsyncEnumerator(Cancelled); });
        Assert.True(iterator.Current.IsResult);
        var busy = await Assert.ThrowsAsync<FailureException>(async () => { await foreach (var entry in client.SubscribeWatch(new Empty())) { _ = entry; } });
        Assert.Equal(((ushort)ProtocolCode.CapacityExceeded, FailureOrigin.Peer), (busy.Code, busy.Origin));
        Assert.StartsWith("the HTTP call answers 503; Retry-After: 1;", busy.Detail, StringComparison.Ordinal);
    }

    [Theory(Skip = Reason, SkipUnless = nameof(InteropTests.IsInterop), SkipType = typeof(InteropTests))]
    [InlineData(TypeScript)]
    [InlineData(Rust, Skip = InteropTests.RustServer.Reason, SkipUnless = nameof(InteropTests.IsRustInterop), SkipType = typeof(InteropTests), Traits = ["server", "Rust"])]
    public async Task Connects_at_a_pathname_that_needs_encoding(string side)
    {
        using var server = StartedAtPathname(side);

        try
        {
            var (_, httpPort, _, _) = await InteropTests.TypeScriptServer.PortsOf(server);
            await using var client = new BeadHttpClient();

            await client.Connect(new HttpTransportClientConnectOptions { Host = "127.0.0.1", Port = httpPort, Pathname = ConnectedPathname, CancellationToken = Cancelled });

            using var value = JsonDocument.Parse($$"""{"at":"{{ConnectedPathname}}"}""");
            var echoed = await new InteropClient(client).Echo(value.RootElement).WaitAsync(Patience, Cancelled);

            Assert.Equal(ConnectedPathname, echoed.GetProperty("at").GetString());
        }
        finally
        {
            server.StandardInput.Close();

            if (!server.WaitForExit(TimeSpan.FromSeconds(10)))
            {
                server.Kill(entireProcessTree: true);
            }
        }
    }

    [Theory(Skip = Reason, SkipUnless = nameof(InteropTests.IsInterop), SkipType = typeof(InteropTests))]
    [InlineData(TypeScript)]
    [InlineData(Rust, Skip = InteropTests.RustServer.Reason, SkipUnless = nameof(InteropTests.IsRustInterop), SkipType = typeof(InteropTests), Traits = ["server", "Rust"])]
    public async Task Compares_the_gateways_OpenAPI_documents_byte_for_byte(string side)
    {
        await using var memory = new MemoryTransportServer();
        await using var local = new HttpGateway(new HttpGatewayOptions { Transport = memory, Routes = HttpRoutes.All, Document = HttpRoutes.OpenApiDocument.ToArray() });
        var own = await local.Start(new HttpGatewayStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled });
        using var http = new HttpClient();
        using var remote = await http.GetAsync(new Uri(await Gateway(side), "/openapi.json"), Cancelled);
        using var served = await http.GetAsync(new Uri($"http://127.0.0.1:{own.Port}/openapi.json"), Cancelled);

        Assert.Equal(System.Net.HttpStatusCode.OK, remote.StatusCode);
        Assert.Equal(System.Net.HttpStatusCode.OK, served.StatusCode);
        Assert.Equal(await remote.Content.ReadAsByteArrayAsync(Cancelled), await served.Content.ReadAsByteArrayAsync(Cancelled));
    }
}
