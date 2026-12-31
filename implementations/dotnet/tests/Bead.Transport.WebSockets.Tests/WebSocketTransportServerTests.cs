using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Bead.Interop;
using Bead.Tests;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Transport.WebSockets.Tests;

/// <summary>
/// <see cref="WebSocketTransportServer"/>, on Kestrel, against a <see cref="ClientWebSocket"/>:
/// what it delivers, what it sends, how it starts and stops, and how its connections close.
/// </summary>
public sealed partial class WebSocketTransportServerTests : IAsyncLifetime
{
    // constants

    // a bearer credential, RFC 6750's own example, its auth-scheme included
    private const string Bearer = "Bearer mF_9.B5f-4.1JqM";

    // a router's largest envelope by default (spec 15.3)
    private const int EnvelopeLimit = 16_778_240;

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    // how long what must not come is waited for: past the 2 s of spec 15.12 and Kestrel's heartbeat
    private static readonly TimeSpan Late = TimeSpan.FromMilliseconds(2_500);

    // the addresses a server is secure on, the loopback's, and those it is not, the wildcards
    private static readonly string[] OnTheLoopbackOrNot = ["::1", "127.0.0.1", "127.0.0.2", "0.0.0.0", "::"];

    // the fields a response on an HTTP server's path carries, a refusal of the transport's own the
    // first two of them, and HTTP's own 400 none (spec 15.6)
    private static readonly string[] PathFields = ["cache-control", "x-content-type-options", "vary"];

    // RFC 6455 §1.3's key, 16 bytes in base64
    private const string Key = "dGhlIHNhbXBsZSBub25jZQ==";

    // RFC 6455 §1.3's handshake, at a host the tests' servers take
    private static readonly string[] Handshake =
    [
        "Host: bead.test",
        "Upgrade: websocket",
        "Connection: Upgrade",
        $"Sec-WebSocket-Key: {Key}",
        "Sec-WebSocket-Version: 13",
    ];

    // where the tests' clock stands, and the date a refusal carries from it
    private static readonly DateTimeOffset Now = new(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);

    private const string Today = "Thu, 01 Jan 2026 00:00:00 GMT";

    private static readonly TransportServerStartOptions Loopback = new() { Address = "127.0.0.1", FindOpenPort = true };

    // ! a test that probes its server's port once it stopped starts it on one below the ephemeral
    // range, which no other test's bind of port 0 takes meanwhile
    private static TransportServerStartOptions NonEphemeral()
    {
        return new TransportServerStartOptions { Address = "127.0.0.1", Port = NonEphemeralPorts.Drawn(), CancellationToken = Cancelled };
    }

    private readonly Channel<(TransportMessage Message, string ConnectionHandle)> _messages = Channel.CreateUnbounded<(TransportMessage, string)>();
    private readonly Channel<(bool WasClean, string ConnectionHandle)> _closes = Channel.CreateUnbounded<(bool, string)>();
    private readonly Channel<string> _connections = Channel.CreateUnbounded<string>();
    private readonly ConcurrentQueue<TransportServerRefusal> _refusals = new();
    private WebSocketTransportServer _server = new();
    private int _port;

    // helpers

    // a call of the interop service's generated client, its payload a JSON string
    private static Task<JsonElement> Called(Request<JsonElement, JsonElement> requester)
    {
        return requester(JsonSerializer.SerializeToElement("x")).WaitAsync(Patience, Cancelled);
    }

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    private static Uri UriOf(int port)
    {
        return new Uri($"ws://127.0.0.1:{port}/");
    }

    private static async Task<T> Next<T>(Channel<T> channel, TimeSpan? within = null)
    {
        return await channel.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(within ?? Patience, Cancelled);
    }

    private async Task Start(WebSocketTransportServerOptions options)
    {
        await Start(new WebSocketTransportServer(options));
    }

    private async Task Start(WebSocketTransportServer server, TransportServerStartOptions? start = null)
    {
        await _server.Stop();
        _server = server;
        await Listen(start ?? Loopback);
    }

    private Task Listen()
    {
        return Listen(Loopback);
    }

    private async Task Listen(TransportServerStartOptions start)
    {
        _server.Message += (message, connectionHandle) =>
        {
            _messages.Writer.TryWrite((message, connectionHandle));
        };
        _server.Close += (wasClean, connectionHandle) =>
        {
            _closes.Writer.TryWrite((wasClean, connectionHandle));
        };
        _server.Connection += (connectionHandle) =>
        {
            _connections.Writer.TryWrite(connectionHandle);
        };
        _server.Refusal += _refusals.Enqueue;
        _port = (await _server.Start(start with { CancellationToken = Cancelled })).Port;
    }

    /// <summary>Whether this platform opens two sockets from one address and port.</summary>
    public static bool OpensTwoSocketsFromOnePort
    {
        get
        {
            return SamePort.IsOpened;
        }
    }

    // a server of its own, listening on every address of the machine, its loopback ones among them
    private async Task ListenEverywhere()
    {
        await _server.Stop();
        _server = new WebSocketTransportServer();
        await Listen(new TransportServerStartOptions { Address = "0.0.0.0", FindOpenPort = true });
    }

    private static long OrdinalOf(string connectionHandle)
    {
        return long.Parse(connectionHandle.Split(";ordinal=")[1], CultureInfo.InvariantCulture);
    }

    // a client connected, and the handle the server gave its connection
    private async Task<(ClientWebSocket Client, string ConnectionHandle)> Connect()
    {
        var client = new ClientWebSocket();

        await client.ConnectAsync(UriOf(_port), Cancelled);

        return (client, await Next(_connections));
    }

    private static async Task<(WebSocketReceiveResult Result, byte[] Bytes)> ReceiveOf(ClientWebSocket client)
    {
        var buffer = new byte[1024];
        var result = await client.ReceiveAsync(buffer, Cancelled).WaitAsync(Patience, Cancelled);

        return (result, buffer[..result.Count]);
    }

    // reads until the server's close comes, and answers it with its own status, as a browser does
    private static async Task<WebSocketCloseStatus?> AnswerClose(ClientWebSocket client)
    {
        while (true)
        {
            var (result, _) = await ReceiveOf(client);

            if (result.MessageType == WebSocketMessageType.Close)
            {
                await client.CloseOutputAsync(result.CloseStatus ?? WebSocketCloseStatus.NormalClosure, null, Cancelled);

                return result.CloseStatus;
            }
        }
    }

    private static async Task AssertRefused(int port)
    {
        using var late = new ClientWebSocket();

        await Assert.ThrowsAsync<WebSocketException>(() =>
        {
            return late.ConnectAsync(UriOf(port), Cancelled);
        });
    }

    private async Task<TcpClient> OpenTcp()
    {
        var tcp = new TcpClient();

        await tcp.ConnectAsync(IPAddress.Loopback, _port, Cancelled);

        return tcp;
    }

    private static string[] HandlesOf(IEnumerable<TransportServerClient> clients)
    {
        return [.. clients.Select((client) =>
        {
            return client.ConnectionHandle;
        })];
    }

    // what the server answers a head on a socket of its own, written one octet per character
    // (ISO-8859-1), read until it lets go of the socket: its status and its mark, and the socket's
    // own port, which the server sees as its peer's
    private async Task<(int Status, string? Reason, int Port)> RefusalOf(string head)
    {
        using var tcp = await OpenTcp();
        var stream = tcp.GetStream();
        var answer = new MemoryStream();

        await stream.WriteAsync(Encoding.Latin1.GetBytes(head), Cancelled);
        await stream.CopyToAsync(answer, Cancelled).WaitAsync(Patience, Cancelled);

        var lines = Encoding.ASCII.GetString(answer.ToArray()).Split("\r\n");
        var reason = lines.FirstOrDefault((line) =>
        {
            return line.StartsWith("bead-refusal:", StringComparison.OrdinalIgnoreCase);
        })?["bead-refusal:".Length..].Trim();

        return (int.Parse(lines[0].Split(' ')[1], CultureInfo.InvariantCulture), reason, ((IPEndPoint)tcp.Client.LocalEndPoint!).Port);
    }

    private static async Task Until(Func<bool> condition)
    {
        var watch = Stopwatch.StartNew();

        while (!condition() && watch.Elapsed < Patience)
        {
            await Task.Delay(5, Cancelled);
        }
    }

    private static byte[] UpgradeRequest()
    {
        return Encoding.ASCII.GetBytes(
            "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            $"Sec-WebSocket-Key: {Convert.ToBase64String(RandomNumberGenerator.GetBytes(16))}\r\nSec-WebSocket-Version: 13\r\n\r\n");
    }

    // an opening handshake naming a host, from a page of an origin when given one
    private static byte[] UpgradeRequest((string Host, string? Origin) from)
    {
        var origin = from.Origin is { } given ? $"Origin: {given}\r\n" : "";

        return Encoding.ASCII.GetBytes(
            $"GET / HTTP/1.1\r\nHost: {from.Host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n{origin}" +
            $"Sec-WebSocket-Key: {Convert.ToBase64String(RandomNumberGenerator.GetBytes(16))}\r\nSec-WebSocket-Version: 13\r\n\r\n");
    }

    // what the server answers a handshake on a socket of its own, read until it lets go of the
    // socket: its status, its fields by their names in lower case, and its body
    private Task<(int Status, Dictionary<string, string> Fields, string Body)> AnswerOf((string Host, string? Origin) from)
    {
        return AnswerOf(UpgradeRequest(from));
    }

    private async Task<(int Status, Dictionary<string, string> Fields, string Body)> AnswerOf(byte[] request)
    {
        using var tcp = await OpenTcp();
        var stream = tcp.GetStream();
        var answer = new MemoryStream();

        await stream.WriteAsync(request, Cancelled);
        await stream.CopyToAsync(answer, Cancelled).WaitAsync(Patience, Cancelled);

        var text = Encoding.ASCII.GetString(answer.ToArray());
        var end = text.IndexOf("\r\n\r\n", StringComparison.Ordinal);
        var lines = text[..end].Split("\r\n");
        var fields = lines[1..].ToDictionary(
            (line) =>
            {
                return line[..line.IndexOf(':', StringComparison.Ordinal)].ToLowerInvariant();
            },
            (line) =>
            {
                return line[(line.IndexOf(':', StringComparison.Ordinal) + 1)..].Trim();
            });

        return (int.Parse(lines[0].Split(' ')[1], CultureInfo.InvariantCulture), fields, text[(end + 4)..]);
    }

    // RFC 6455 §1.3's handshake at bead.test, under the start line given: each field line given in
    // place of those of its name, which a name alone leaves out
    private static byte[] HandshakeOf(string start, params string[] fields)
    {
        var named = fields.Select(NameOf).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var lines = Handshake.Where((line) =>
        {
            return !named.Contains(NameOf(line));
        }).Concat(fields.Where((field) =>
        {
            return field.Contains(':', StringComparison.Ordinal);
        }));

        return Encoding.ASCII.GetBytes($"{start}\r\n{string.Concat(lines.Select((line) =>
        {
            return $"{line}\r\n";
        }))}\r\n");
    }

    // a field line's name, or the name given alone
    private static string NameOf(string field)
    {
        var colon = field.IndexOf(':', StringComparison.Ordinal);

        return colon < 0 ? field : field[..colon];
    }

    // the whole head of a refusal of the transport's own: marked, never stored nor sniffed, dated by
    // the tests' clock, its body empty, its connection closed, and the fields given beside or in
    // place of those
    private static Dictionary<string, string> RefusedWith(string reason, params (string Name, string Value)[] beside)
    {
        var fields = new Dictionary<string, string>
        {
            ["bead-refusal"] = reason,
            ["cache-control"] = "no-store",
            ["x-content-type-options"] = "nosniff",
            ["content-length"] = "0",
            ["connection"] = "close",
            ["date"] = Today,
        };

        foreach (var (name, value) in beside)
        {
            fields[name] = value;
        }

        return fields;
    }

    // a server started on the tests' clock, which dates its refusals
    private async Task StartDated(WebSocketTransportServerOptions options)
    {
        await Start(options with { Clock = new FakeTimeProvider(Now) });
    }

    // that the server answers each request with the status and the whole head given, its body empty,
    // and lets go of its socket; each told by its own octets
    private async Task AssertAnswered(IEnumerable<byte[]> requests, (int Status, Dictionary<string, string> Fields) expected)
    {
        static string FieldsOf(Dictionary<string, string> fields)
        {
            return string.Join("; ", fields.OrderBy((field) =>
            {
                return field.Key;
            }, StringComparer.Ordinal).Select((field) =>
            {
                return $"{field.Key}: {field.Value}";
            }));
        }

        foreach (var request in requests)
        {
            var asked = Encoding.ASCII.GetString(request).Replace("\r\n", " | ", StringComparison.Ordinal);
            var answer = await AnswerOf(request);

            Assert.Equal(
                (asked, expected.Status, FieldsOf(expected.Fields), ""),
                (asked, answer.Status, FieldsOf(answer.Fields), answer.Body));
        }
    }

    // reads an answer's head, byte by byte, so nothing after it is taken with it
    private static async Task ReadHead(NetworkStream stream)
    {
        var head = new List<byte>();
        var buffer = new byte[1];

        while (!Encoding.ASCII.GetString([.. head]).EndsWith("\r\n\r\n", StringComparison.Ordinal))
        {
            Assert.Equal(1, await stream.ReadAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled));
            head.Add(buffer[0]);
        }

        Assert.StartsWith("HTTP/1.1 101 ", Encoding.ASCII.GetString([.. head]), StringComparison.Ordinal);
    }

    // a masked client text frame, as a browser sends one
    private static byte[] TextFrame(string text)
    {
        return FrameOf((0x81, Encoding.UTF8.GetBytes(text)));
    }

    // the status of the close the server sends, the first frame it sends
    private static async Task<int> FirstCloseCodeOf(NetworkStream stream)
    {
        var head = new byte[2];

        await stream.ReadExactlyAsync(head, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

        Assert.Equal(0x88, head[0]);

        var payload = new byte[head[1] & 0x7F];

        await stream.ReadExactlyAsync(payload, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

        return (payload[0] << 8) | payload[1];
    }

    // a masked client frame of the first byte and the payload given, its payload under 126 bytes
    private static byte[] FrameOf((byte First, byte[] Payload) given)
    {
        var payload = given.Payload;
        var mask = RandomNumberGenerator.GetBytes(4);
        var frame = new byte[6 + payload.Length];

        frame[0] = given.First;
        frame[1] = (byte)(0x80 | payload.Length);
        mask.CopyTo(frame, 2);

        for (var index = 0; index < payload.Length; index += 1)
        {
            frame[6 + index] = (byte)(payload[index] ^ mask[index % 4]);
        }

        return frame;
    }

    /// <summary>
    /// A socket whose close throws, as one already broken can, or whose close goes out and whose
    /// abort throws, aborting nothing; the rest is the socket it wraps.
    /// </summary>
    private sealed class StubbornWebSocket(WebSocket socket) : WebSocket
    {
        /// <summary>Whether its close goes out; it throws unless told.</summary>
        public bool Closes { get; init; }

        /// <summary>Whether its abort throws, leaving the socket it wraps as it was.</summary>
        public bool RefusesAbort { get; init; }

        public Task? HeldCloseOutput { get; init; }

        public override WebSocketCloseStatus? CloseStatus
        {
            get
            {
                return socket.CloseStatus;
            }
        }

        public override string? CloseStatusDescription
        {
            get
            {
                return socket.CloseStatusDescription;
            }
        }

        public override WebSocketState State
        {
            get
            {
                return socket.State;
            }
        }

        public override string? SubProtocol
        {
            get
            {
                return socket.SubProtocol;
            }
        }

        public override void Abort()
        {
            if (RefusesAbort)
            {
                throw new InvalidOperationException("abort refused");
            }

            socket.Abort();
        }

        public override Task CloseAsync(WebSocketCloseStatus closeStatus, string? statusDescription, CancellationToken cancellationToken)
        {
            return Closes ? socket.CloseAsync(closeStatus, statusDescription, cancellationToken) : Task.FromException(new WebSocketException("the close cannot go out"));
        }

        public override Task CloseOutputAsync(WebSocketCloseStatus closeStatus, string? statusDescription, CancellationToken cancellationToken)
        {
            return HeldCloseOutput ?? (Closes
                ? socket.CloseOutputAsync(closeStatus, statusDescription, cancellationToken)
                : Task.FromException(new WebSocketException("the close cannot go out")));
        }

        public override void Dispose()
        {
            socket.Dispose();
        }

        public override Task<WebSocketReceiveResult> ReceiveAsync(ArraySegment<byte> buffer, CancellationToken cancellationToken)
        {
            return socket.ReceiveAsync(buffer, cancellationToken);
        }

        public override ValueTask<ValueWebSocketReceiveResult> ReceiveAsync(Memory<byte> buffer, CancellationToken cancellationToken)
        {
            return socket.ReceiveAsync(buffer, cancellationToken);
        }

        public override Task SendAsync(ArraySegment<byte> buffer, WebSocketMessageType messageType, bool endOfMessage, CancellationToken cancellationToken)
        {
            return socket.SendAsync(buffer, messageType, endOfMessage, cancellationToken);
        }

        public override ValueTask SendAsync(ReadOnlyMemory<byte> buffer, WebSocketMessageType messageType, bool endOfMessage, CancellationToken cancellationToken)
        {
            return socket.SendAsync(buffer, messageType, endOfMessage, cancellationToken);
        }

        public override ValueTask SendAsync(ReadOnlyMemory<byte> buffer, WebSocketMessageType messageType, WebSocketMessageFlags messageFlags, CancellationToken cancellationToken)
        {
            return socket.SendAsync(buffer, messageType, messageFlags, cancellationToken);
        }
    }

    // a socket of another process's on the IPv6 loopback, IPv6 alone, listening on the port given,
    // for 0 one below the ephemeral range free on both loopbacks
    private static Socket HeldOnIPv6(int port)
    {
        if (port == 0)
        {
            for (var attempt = 0; ; attempt += 1)
            {
                try
                {
                    return HeldOnIPv6(NonEphemeralPorts.Drawn());
                }
                catch (SocketException) when (attempt < 64)
                {
                    // taken between its draw and its hold: another draw
                }
            }
        }

        var socket = new Socket(AddressFamily.InterNetworkV6, SocketType.Stream, ProtocolType.Tcp) { DualMode = false };

        try
        {
            socket.Bind(new IPEndPoint(IPAddress.IPv6Loopback, port));
            socket.Listen();

            return socket;
        }
        catch
        {
            socket.Dispose();

            throw;
        }
    }

    // the counts of a server's gauges, each by its name, in order
    private static string CountsOf(WebSocketTransportServer server)
    {
        return string.Join("; ", server.Gauges().Counts.OrderBy((count) =>
        {
            return count.Key;
        }, StringComparer.Ordinal).Select((count) =>
        {
            return $"{count.Key}={count.Value}";
        }));
    }

    // definition

    public async ValueTask InitializeAsync()
    {
        await Listen();
    }

    public async ValueTask DisposeAsync()
    {
        await _server.Stop();
    }

    [Fact]
    public async Task Carries_no_credential_toward_a_connection_and_is_secure_on_a_loopback_host_it_listens_on_or_as_its_transport_says()
    {
        await using var unstarted = new WebSocketTransportServer();

        // bound to the loopback, it never leaves the machine; nothing bound, nothing is
        Assert.Equal((false, true), (_server.CarriesCredential("any"), _server.IsSecure("any")));
        Assert.Equal((false, false), (unstarted.CarriesCredential("any"), unstarted.IsSecure("any")));

        var external = System.Net.NetworkInformation.NetworkInterface.GetAllNetworkInterfaces()
            .Where((network) =>
            {
                return network.OperationalStatus == System.Net.NetworkInformation.OperationalStatus.Up;
            })
            .SelectMany((network) =>
            {
                return network.GetIPProperties().UnicastAddresses;
            })
            .FirstOrDefault((address) =>
            {
                return address.Address.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(address.Address);
            })?.Address.ToString() ?? "0.0.0.0";
        var bindings = new List<(string Address, bool? Secure, bool Expected)>
        {
            ("127.0.0.1", null, true), ("localhost", null, true), ("0.0.0.0", null, false),
            (external, null, false), (external, true, true),
        };

        if (Addresses.HasIPv6Loopback())
        {
            bindings.Add(("::1", null, true));
        }

        foreach (var (address, secure, expected) in bindings)
        {
            await using var bound = new WebSocketTransportServer(new WebSocketTransportServerOptions { Secure = secure });

            Assert.Equal((false, secure ?? false), (bound.CarriesCredential("any"), bound.IsSecure("any")));
            await bound.Start(new TransportServerStartOptions { Address = address, FindOpenPort = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            Assert.Equal((false, expected), (bound.CarriesCredential("any"), bound.IsSecure("any")));
            Assert.Equal(ReadyState.Open, bound.ReadyState);
        }
    }

    [Fact]
    public async Task Is_secure_as_its_application_says_what_stands_in_front_of_it_whatever_it_listens_on_and_by_what_it_listens_on_when_it_says_nothing()
    {
        // whether one bound to the loopback is secure, and one bound to nothing, which no listener
        // makes secure
        async Task<(bool Bound, bool Unbound)> SecuredBy(bool? secure)
        {
            await using var bound = new WebSocketTransportServer(new WebSocketTransportServerOptions { Secure = secure });
            await using var unbound = new WebSocketTransportServer(new WebSocketTransportServerOptions { Secure = secure });

            await bound.Start(Loopback with { CancellationToken = Cancelled });

            return (bound.IsSecure("any"), unbound.IsSecure("any"));
        }

        // nothing said, by its listener; TLS terminated before it, on another host; a proxy on the
        // machine that serves the network in the clear
        Assert.Equal((true, false), await SecuredBy(null));
        Assert.Equal((true, true), await SecuredBy(true));
        Assert.Equal((false, false), await SecuredBy(false));
    }

    [Fact]
    public async Task Tells_each_refusal_it_judges_of_its_own_its_status_its_reason_the_request_s_authority_and_origin_and_the_client_s_address_and_port_and_nothing_of_HTTP_s_own_at_its_address()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test", "127.0.0.1"] });

        var own = $"127.0.0.1:{_port}";
        var upgrade = $"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\n";
        var expected = new List<TransportServerRefusal>();

        foreach (var (request, authority, origin, reason, status) in new (string, string?, string?, string, int)[]
        {
            ($"GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 13\r\nHost: elsewhere.test:8080\r\nOrigin: http://elsewhere.test:8080\r\nOrigin: null\r\n\r\n", "elsewhere.test:8080", "http://elsewhere.test:8080, null", "host-refused", 403),
            ($"GET http://elsewhere.test:81/ HTTP/1.1\r\nHost: bead.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 13\r\n\r\n", "elsewhere.test:81", null, "host-refused", 403),
            ($"POST / HTTP/1.1\r\nHost: bead.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 13\r\n\r\n", "bead.test", null, "method-refused", 405),
            ($"CONNECT bead.test:80 HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 13\r\nHost: bead.test:80\r\n\r\n", "bead.test:80", null, "method-refused", 405),
            ("GET / HTTP/1.1\r\nHost: bead.test\r\n\r\n", "bead.test", null, "upgrade-required", 426),
            ($"GET / HTTP/1.1\r\nHost: bead.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 8\r\n\r\n", "bead.test", null, "version-refused", 426),
            ("GET / HTTP/1.1\r\nHost: bead.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGVzdA==\r\n\r\n", "bead.test", null, "malformed", 400),
            ($"GET / HTTP/1.1\r\nHost: bead.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 13\r\nOrigin: https://elsewhere.test\r\n\r\n", "bead.test", "https://elsewhere.test", "origin-refused", 403),
            ($"GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 13\r\nHost: rebind.example:8080\r\nOrigin: http://a.example\r\nOrigin: http://b.example\r\n\r\n", "rebind.example:8080", "http://a.example, http://b.example", "host-refused", 403),
            ($"GET http://rebind.example/ HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 13\r\nHost: {own}\r\n\r\n", "rebind.example", null, "host-refused", 403),
            ($"GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 13\r\nHost: \r\n\r\n", "", null, "host-refused", 403),
            ("GET / HTTP/1.0\r\n\r\n", null, null, "host-refused", 403),
            ($"PUT / HTTP/1.1\r\nHost: {own}\r\nContent-Length: 0\r\n\r\n", $"{own}", null, "method-refused", 405),
            ($"GET / HTTP/1.1\r\nHost: {own}\r\n\r\n", $"{own}", null, "upgrade-required", 426),
            ($"GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nHost: {own}\r\nSec-WebSocket-Version: 8\r\n\r\n", $"{own}", null, "version-refused", 426),
            ($"GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nHost: {own}\r\n\r\n", $"{own}", null, "malformed", 400),
            ($"GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 13\r\nHost: {own}\r\nOrigin: http://elsewhere.example\r\n\r\n", $"{own}", "http://elsewhere.example", "origin-refused", 403),
        })
        {
            var refused = await RefusalOf(request);

            Assert.Equal((status, reason), (refused.Status, refused.Reason));
            expected.Add(new TransportServerRefusal { Address = "127.0.0.1", Authority = authority, Origin = origin, Port = refused.Port, Reason = reason, Status = status });
        }

        // the HTTP parser's own refusals have no transport mark or event
        foreach (var request in new[]
        {
            $"GET / HTTP/1.1\r\nHost: bead.test\r\nHost: elsewhere.test\r\n{upgrade}Sec-WebSocket-Version: 13\r\n\r\n",
            $"GET / HTTP/1.1\r\nHost: bead.test\r\naccept: caf\u00e9\r\n{upgrade}Sec-WebSocket-Version: 13\r\n\r\n",
            $"GET / HTTP/1.1\r\nHost: localhost:\r\n{upgrade}Sec-WebSocket-Version: 13\r\n\r\n",
            "GET / HTTP/1.1\r\nHost: a.test\r\nHost: b.test\r\n\r\n",
            $"GET / HTTP/1.1\r\nHost: a.test\r\nHost: b.test\r\n{upgrade}Sec-WebSocket-Version: 13\r\n\r\n",
        })
        {
            var refused = await RefusalOf(request);

            Assert.Equal((400, (string?)null), (refused.Status, refused.Reason));
        }

        // and, its stop under way, an upgrade it would take: 503, busy
        var (client, _) = await Connect();
        (int Status, string? Reason, int Port)? busy = null;

        _server.Close += (_, _) =>
        {
            busy ??= RefusalOf($"GET / HTTP/1.1\r\nHost: {own}\r\n{upgrade}Sec-WebSocket-Version: 13\r\n\r\n").GetAwaiter().GetResult();
        };

        using (client)
        {
            var answering = AnswerClose(client);

            await Task.Run(_server.Stop, Cancelled).WaitAsync(Patience, Cancelled);
            await answering.WaitAsync(Patience, Cancelled);
        }

        Assert.Equal((503, WebSocketRefusals.Busy), (busy!.Value.Status, busy.Value.Reason));
        await Until(() =>
        {
            return _refusals.Count == expected.Count + 1;
        });

        expected.Add(new TransportServerRefusal { Address = "127.0.0.1", Authority = own, Port = busy.Value.Port, Reason = WebSocketRefusals.Busy, Status = 503 });
        Assert.Equal(expected, _refusals);
    }

    [Fact]
    public async Task Answers_400_unmarked_with_none_of_the_path_s_fields_a_control_character_other_than_HTAB_in_any_field_or_an_octet_past_ASCII_in_one_it_reads_and_tells_nothing()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        var own = "bead.test";
        var answers = new List<(string Field, (int, string?, string) Answer)>();

        // each an upgrade but for one field: the octets as given, each character one octet, or, for
        // the UTF-8 one, its two; its status, its mark, and the fields of the path it carries
        foreach (var field in new[]
        {
            "Origin: http://a.example\u001b[2J",
            "X-Other: a\u0007b",
            "Origin: http://a.example\u007f",
            "Origin: http://caf\u00e9.example",
            "accept: caf\u00e9",
            $"accept: {Encoding.Latin1.GetString(Encoding.UTF8.GetBytes("caf\u00e9"))}",
        })
        {
            var (status, fields, _) = await AnswerOf(Encoding.Latin1.GetBytes($"GET / HTTP/1.1\r\nHost: {own}\r\n{field}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 13\r\n\r\n"));
            var stamped = string.Join(" ", PathFields.Where(fields.ContainsKey));

            answers.Add((field, (status, fields.GetValueOrDefault("bead-refusal"), stamped)));
        }

        Assert.All(answers, (answer) =>
        {
            Assert.Equal((answer.Field, (400, (string?)null, "")), answer);
        });

        Assert.Empty(_refusals);
        Assert.Empty(_server.Clients);

        // a tab is taken: the origin is refused as it is, and told
        var (tabbed, tabbedReason, tabbedPort) = await RefusalOf($"GET / HTTP/1.1\r\nHost: {own}\r\nOrigin: http://a.example\tb\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 13\r\n\r\n");

        Assert.Equal((403, WebSocketRefusals.Origin), (tabbed, tabbedReason));
        await Until(() =>
        {
            return !_refusals.IsEmpty;
        });
        Assert.Equal([new TransportServerRefusal { Address = "127.0.0.1", Authority = own, Origin = "http://a.example\tb", Port = tabbedPort, Reason = WebSocketRefusals.Origin, Status = 403 }], _refusals);
        Assert.Empty(_server.Clients);
    }

    [Fact]
    public async Task Refuses_as_it_would_though_a_refusal_listener_throws_the_throw_reported_with_no_connection()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        var thrown = new InvalidOperationException("a refusal listener that throws");
        var errors = new ConcurrentQueue<(Exception Reason, string? ConnectionHandle)>();

        _server.Refusal += (_) =>
        {
            throw thrown;
        };
        _server.Error += (reason, connectionHandle) =>
        {
            errors.Enqueue((reason, connectionHandle));
        };
        var after = new ConcurrentQueue<TransportServerRefusal>();
        _server.Refusal += after.Enqueue;

        Assert.Equal(403, (await AnswerOf(("rebind.example", null))).Status);
        await Until(() =>
        {
            return !errors.IsEmpty;
        });

        // the listener before it told, the throw reported with no handle, and the next
        // upgrade taken as ever
        Assert.Equal([WebSocketRefusals.Host], _refusals.Select((refusal) =>
        {
            return refusal.Reason;
        }));
        Assert.Equal([(thrown, null)], errors);
        var method = await AnswerOf(HandshakeOf("POST / HTTP/1.1"));
        Assert.Equal((405, WebSocketRefusals.Method), (method.Status, method.Fields["bead-refusal"]));
        await Until(() => { return errors.Count == 2 && after.Count == 2; });
        Assert.Equal([WebSocketRefusals.Host, WebSocketRefusals.Method], after.Select((refusal) => { return refusal.Reason; }));
        Assert.Equal([(thrown, null), (thrown, null)], errors);

        var (client, _) = await Connect();

        client.Dispose();
    }

    [Fact]
    public async Task Listens_on_localhost_when_given_no_address_both_loopbacks_on_one_port_reached_by_127_0_0_1_by_the_IPv6_loopback_and_by_localhost_reports_localhost_and_is_secure_there()
    {
        await using var server = new WebSocketTransportServer();
        var bound = await server.Start(new TransportServerStartOptions { FindOpenPort = true, CancellationToken = Cancelled });
        var connections = Channel.CreateUnbounded<string>();

        server.Connection += (handle) =>
        {
            connections.Writer.TryWrite(handle);
        };
        var hasIPv6 = Addresses.HasIPv6Loopback();
        string[] hosts = hasIPv6 ? ["127.0.0.1", "::1", "localhost"] : ["127.0.0.1", "localhost"];

        // where the IPv6 loopback is absent, the IPv4 one alone, reported as it is
        Assert.Equal(hasIPv6 ? "localhost" : "127.0.0.1", bound.Address);
        Assert.True(server.IsSecure("any"));

        var clients = new List<WebSocketTransportClient>();

        try
        {
            foreach (var host in hosts)
            {
                var client = new WebSocketTransportClient();

                clients.Add(client);

                await client.Connect(new WebSocketTransportClientConnectOptions { Host = host, Port = bound.Port, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                Assert.Equal((host, ReadyState.Open), (host, client.ReadyState));

                var handle = await Next(connections);
                var peer = Assert.Single(server.Clients, (entry) =>
                {
                    return entry.ConnectionHandle == handle;
                });

                if (host == "localhost")
                {
                    Assert.True(peer.Address is "127.0.0.1" or "::1");
                }
                else
                {
                    Assert.Equal(host, peer.Address);
                }

                Assert.True(server.IsSecure(handle));
            }

            Assert.Equal(hosts.Length, server.Clients.Count);
        }
        finally
        {
            foreach (var client in clients)
            {
                await client.DisposeAsync();
            }
        }

        await server.Stop().WaitAsync(Patience, Cancelled);

        if (hasIPv6)
        {
            using var free = HeldOnIPv6(bound.Port);

            Assert.True(free.IsBound);
        }
    }

    [Fact]
    public async Task Refuses_to_start_on_localhost_when_another_socket_holds_the_other_loopback_s_port_ending_closed()
    {
        if (!Addresses.HasIPv6Loopback())
        {
            return;
        }

        // * the capture itself: another process on [::1] would answer a client that reaches the
        // server by localhost over IPv6
        using var other = HeldOnIPv6(0);
        var port = ((IPEndPoint)other.LocalEndPoint!).Port;
        await using var server = new WebSocketTransportServer();

        await Assert.ThrowsAnyAsync<IOException>(() =>
        {
            return server.Start(new TransportServerStartOptions { Port = port, CancellationToken = Cancelled });
        });
        Assert.Equal(ReadyState.Closed, server.ReadyState);

        // nothing kept the IPv4 loopback's port
        using var probe = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);

        probe.Bind(new IPEndPoint(IPAddress.Loopback, port));
    }

    [Fact]
    public async Task Draws_a_port_on_localhost_again_when_the_IPv6_loopback_holds_the_one_drawn_on_IPv4()
    {
        if (!Addresses.HasIPv6Loopback())
        {
            return;
        }

        using var other = HeldOnIPv6(0);
        var held = ((IPEndPoint)other.LocalEndPoint!).Port;
        var drawn = new List<int>();
        var built = new List<WebApplication>();
        await using var server = new WebSocketTransportServer()
        {
            // the first port drawn free on IPv4, held on IPv6: drawn again
            Loopback = new LoopbackBinding
            {
                DrawPort = () =>
                {
                    drawn.Add(drawn.Count == 0 ? held : NonEphemeralPorts.Drawn());

                    return drawn[^1];
                },
            },
        };

        server.Built += built.Add;

        var bound = await server.Start(new TransportServerStartOptions { FindOpenPort = true, CancellationToken = Cancelled });

        Assert.Equal(("localhost", 2), (bound.Address, drawn.Count));
        Assert.Equal((held, drawn[1]), (drawn[0], bound.Port));
        Assert.Equal(2, built.Count);
        Assert.Throws<ObjectDisposedException>(() =>
        {
            return built[0].Services.GetService(typeof(IServer));
        });
        Assert.NotNull(built[1].Services.GetService(typeof(IServer)));

        // the abandoned listener releases IPv4 while the other process holds IPv6
        using (var probe = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp))
        {
            probe.Bind(new IPEndPoint(IPAddress.Loopback, held));
        }
        await server.Stop().WaitAsync(Patience, Cancelled);
        Assert.All(built, (application) =>
        {
            Assert.Throws<ObjectDisposedException>(() =>
            {
                return application.Services.GetService(typeof(IServer));
            });
        });
        using (var probe = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp))
        {
            probe.Bind(new IPEndPoint(IPAddress.Loopback, bound.Port));
        }
        using (var free = HeldOnIPv6(bound.Port))
        {
            Assert.Equal(bound.Port, ((IPEndPoint)free.LocalEndPoint!).Port);
        }

        // eight draws at most, then the last error; a supplied port is never drawn again
        foreach (var findOpenPort in new[] { true, false })
        {
            var draws = 0;
            var abandoned = new List<WebApplication>();
            await using var refused = new WebSocketTransportServer
            {
                Loopback = new LoopbackBinding
                {
                    DrawPort = () =>
                    {
                        draws += 1;

                        return held;
                    },
                },
            };

            refused.Built += abandoned.Add;

            var failure = await Assert.ThrowsAnyAsync<IOException>(() =>
            {
                return refused.Start(new TransportServerStartOptions { FindOpenPort = findOpenPort, Port = held, CancellationToken = Cancelled });
            });

            Assert.True(Loopbacks.IsInUse(failure));
            Assert.Equal(ReadyState.Closed, refused.ReadyState);
            Assert.Equal(findOpenPort ? 8 : 0, draws);
            Assert.Equal(findOpenPort ? 8 : 1, abandoned.Count);
            Assert.All(abandoned, (application) =>
            {
                Assert.Throws<ObjectDisposedException>(() =>
                {
                    return application.Services.GetService(typeof(IServer));
                });
            });
            using var probe = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);

            probe.Bind(new IPEndPoint(IPAddress.Loopback, held));
        }
    }

    [Fact]
    public async Task Listens_on_127_0_0_1_alone_where_the_IPv6_loopback_is_absent_and_reports_127_0_0_1()
    {
        foreach (var refusal in new[] { SocketError.AddressNotAvailable, SocketError.AddressFamilyNotSupported })
        {
            // its bind refused for want of the address, as in a container with IPv6 off
            await using var server = new WebSocketTransportServer()
            {
                Loopback = new LoopbackBinding
                {
                    IPv6Refusal = (_) =>
                    {
                        return new SocketException((int)refusal);
                    },
                },
            };
            var bound = await server.Start(new TransportServerStartOptions { FindOpenPort = true, CancellationToken = Cancelled });
            string[] hosts = ["127.0.0.1"];

            Assert.Equal("127.0.0.1", bound.Address);
            Assert.True(server.IsSecure("any"));

            foreach (var host in hosts)
            {
                await using var client = new WebSocketTransportClient();

                await client.Connect(new WebSocketTransportClientConnectOptions { Host = host, Port = bound.Port, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                Assert.Equal((host, ReadyState.Open), (host, client.ReadyState));
            }

            // the IPv6 loopback's port is left alone
            if (Addresses.HasIPv6Loopback())
            {
                using var free = HeldOnIPv6(bound.Port);
            }
        }
    }

    [Fact]
    public async Task Refuses_to_start_on_an_address_that_is_no_bare_IP_address_ending_closed()
    {
        foreach (var address in Addresses.NotListening)
        {
            await using var server = new WebSocketTransportServer();
            var refused = await Assert.ThrowsAsync<ArgumentException>(() =>
            {
                return server.Start(new TransportServerStartOptions { Address = address, FindOpenPort = true, CancellationToken = Cancelled });
            });

            Assert.Equal((address, nameof(TransportServerStartOptions.Address), ReadyState.Closed), (address, refused.ParamName, server.ReadyState));
            Assert.StartsWith($"a server listens on an IP address, or on localhost, both loopbacks, not \"{address}\"", refused.Message, StringComparison.Ordinal);
        }

        // localhost, both loopbacks, or the IPv4 one alone where the IPv6 one is absent
        foreach (var address in Addresses.NamedListening)
        {
            await using var server = new WebSocketTransportServer();

            Assert.Equal(Addresses.HasIPv6Loopback() ? address : "127.0.0.1", (await server.Start(new TransportServerStartOptions { Address = address, FindOpenPort = true, CancellationToken = Cancelled })).Address);
            await server.Stop();
        }

        foreach (var address in Addresses.Listening.Where((address) =>
        {
            return Socket.OSSupportsIPv6 || !address.Contains(':', StringComparison.Ordinal);
        }))
        {
            await using var server = new WebSocketTransportServer();

            Assert.Equal(address, (await server.Start(new TransportServerStartOptions { Address = address, FindOpenPort = true, CancellationToken = Cancelled })).Address);
            await server.Stop();
        }
    }

    [Fact]
    public async Task Is_secure_on_the_IPv6_loopback_or_an_address_in_127_0_0_0_8_and_not_on_a_wildcard()
    {
        var addresses = OnTheLoopbackOrNot.Where((address) =>
        {
            return Socket.OSSupportsIPv6 || !address.Contains(':', StringComparison.Ordinal);
        });
        var secured = new List<(string Address, bool IsSecure)>();

        foreach (var address in addresses)
        {
            await using var server = new WebSocketTransportServer();

            await server.Start(new TransportServerStartOptions { Address = address, FindOpenPort = true, CancellationToken = Cancelled });
            secured.Add((address, server.IsSecure("any")));
            await server.Stop();
        }

        Assert.Equal(
            addresses.Select((address) =>
            {
                return (address, address is "::1" or "127.0.0.1" or "127.0.0.2");
            }),
            secured);
    }

    [Fact]
    public async Task Refuses_an_upgrade_403_before_its_handshake_marked_host_refused_for_a_host_it_does_not_take_and_origin_refused_for_an_origin_neither_its_own_nor_among_those_it_takes_its_body_empty_its_date_written_whatever_its_method_its_upgrade_or_its_form()
    {
        await StartDated(new WebSocketTransportServerOptions { Hosts = ["bead.test"], Origins = ["https://bead.example"] });

        // a host not taken, whatever else the request holds: a page that rebinds its name reaches
        // the address with any method and no upgrade
        await AssertAnswered(
            [
                UpgradeRequest(("elsewhere.test", null)),
                UpgradeRequest(("elsewhere.test", "http://elsewhere.test")),
                HandshakeOf("POST / HTTP/1.1", "Host: elsewhere.test"),
                HandshakeOf("GET / HTTP/1.1", "Host: elsewhere.test", "Upgrade", "Connection", "Sec-WebSocket-Key", "Sec-WebSocket-Version"),
                HandshakeOf("POST / HTTP/1.1", "Host: elsewhere.test", "Upgrade", "Connection", "Sec-WebSocket-Key", "Sec-WebSocket-Version", "Content-Length: 0"),
                HandshakeOf("PUT /bead HTTP/1.1", "Host: elsewhere.test", "Upgrade", "Connection", "Sec-WebSocket-Key", "Sec-WebSocket-Version", "Content-Length: 0"),
                HandshakeOf("HEAD / HTTP/1.1", "Host: elsewhere.test"),
                HandshakeOf("GET / HTTP/1.1", "Host: elsewhere.test", "Sec-WebSocket-Key: dGVzdA=="),
                HandshakeOf("GET / HTTP/1.1", "Host: elsewhere.test", "Sec-WebSocket-Version: 8"),
                HandshakeOf("GET / HTTP/1.1", "Host: elsewhere.test", "Sec-WebSocket-Version: 14"),
                HandshakeOf("GET / HTTP/1.1", "Host: "),
            ],
            (403, RefusedWith(WebSocketRefusals.Host)));

        // a host taken, from an origin neither its own nor among those it takes
        await AssertAnswered(
            [UpgradeRequest(("bead.test", "https://elsewhere.test")), UpgradeRequest(("bead.test", "http://elsewhere.test:80"))],
            (403, RefusedWith(WebSocketRefusals.Origin)));
        Assert.True(_connections.Reader.Count == 0);
    }

    // spec 15.2; RFC 9110 §10.1.1: every answer at a WebSocket's address comes from its head
    [Fact]
    public async Task Ignores_Expect_at_a_WebSocket_s_address_and_judges_the_request_before_its_answer_with_no_100_and_no_417()
    {
        await StartDated(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        // * its first answer the refusal, marked and told, whatever the Expect: a host it does not
        // take, then a request from a host it takes that asks no WebSocket
        foreach (var expectation in new[] { "Expect: foo", "Expect: 100-continue" })
        {
            await AssertAnswered([HandshakeOf("GET / HTTP/1.1", "Host: elsewhere.test", expectation)], (403, RefusedWith(WebSocketRefusals.Host)));
            await AssertAnswered(
                [HandshakeOf("GET / HTTP/1.1", "Upgrade", "Connection", "Sec-WebSocket-Key", "Sec-WebSocket-Version", expectation)],
                (426, RefusedWith(WebSocketRefusals.Upgrade, ("connection", "upgrade, close"), ("upgrade", "websocket"))));
        }

        await Until(() =>
        {
            return _refusals.Count == 4;
        });

        // an upgrade it takes, its Expect ignored: 101, nothing told
        Assert.Equal(101, await StatusOf(HandshakeOf("GET / HTTP/1.1", "Expect: foo")));
        Assert.StartsWith("type=WS;", await Next(_connections), StringComparison.Ordinal);
        Assert.Equal(
            [WebSocketRefusals.Host, WebSocketRefusals.Upgrade, WebSocketRefusals.Host, WebSocketRefusals.Upgrade],
            _refusals.Select((refusal) =>
            {
                return refusal.Reason;
            }));
    }

    [Fact]
    public async Task Takes_an_upgrade_with_no_Origin_from_its_own_origin_and_from_one_among_those_it_takes()
    {
        await Start(new WebSocketTransportServerOptions { Origins = ["https://bead.example"] });

        foreach (var origin in new[] { null, $"http://127.0.0.1:{_port}", $"https://127.0.0.1:{_port}", "https://bead.example" })
        {
            using var client = new ClientWebSocket();

            if (origin is not null)
            {
                client.Options.SetRequestHeader("Origin", origin);
            }

            await client.ConnectAsync(UriOf(_port), Cancelled);

            Assert.Equal(WebSocketState.Open, client.State);
            Assert.StartsWith("type=WS;", await Next(_connections), StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task Reads_the_Host_of_an_upgrade_as_it_came_an_IDN_page_s_own_in_punycode_and_one_of_invalid_punycode_taken_or_refused_host_refused_never_a_500()
    {
        // an upgrade taken: its 101, then its connection
        async Task Upgraded((string Host, string? Origin) from)
        {
            using var tcp = await OpenTcp();
            var stream = tcp.GetStream();

            await stream.WriteAsync(UpgradeRequest(from), Cancelled);
            await ReadHead(stream);

            Assert.StartsWith("type=WS;", await Next(_connections), StringComparison.Ordinal);
        }

        // a page on an IDN host, its Host and its Origin in punycode as a browser writes them both,
        // and a Host of punycode that decodes to none, taken where every host is; under *, no page is
        // the server's own by a host * alone takes (spec 15.12)
        var page = ("xn--bad-bma.test:8080", "http://xn--bad-bma.test:8080");

        await Start(new WebSocketTransportServerOptions { Hosts = ["*"] });

        var notOwn = new[] { await AnswerOf(page), await AnswerOf(("xn--a", "http://xn--a")) };

        Assert.Equal([(403, "origin-refused"), (403, "origin-refused")], notOwn.Select((refusal) =>
        {
            return (refusal.Status, refusal.Fields["bead-refusal"]);
        }));

        foreach (var from in new (string Host, string? Origin)[] { ("xn--a", null), ("xn--a.test", null), ("xn---bad-cpa.test", null) })
        {
            await Upgraded(from);
        }

        // hosts name an IDN host as the field carries it, in punycode
        await Start(new WebSocketTransportServerOptions { Hosts = ["xn--bad-bma.test"] });
        await Upgraded(page);
        await Upgraded(("XN--BAD-BMA.test:8080", null));

        var refusals = new[] { await AnswerOf(("xn--a.test", null)), await AnswerOf(("xn---bad-cpa.test", null)), await AnswerOf(("xn--a", null)) };

        Assert.Equal([(403, "host-refused"), (403, "host-refused"), (403, "host-refused")], refusals.Select((refusal) =>
        {
            return (refusal.Status, refusal.Fields["bead-refusal"]);
        }));
    }

    // spec 15.12
    [Fact]
    public void Refuses_as_it_is_built_a_hosts_entry_with_a_port_and_an_origins_entry_that_is_a_star_or_null()
    {
        var port = Assert.Throws<ArgumentException>(() =>
        {
            return new WebSocketTransportServer(new WebSocketTransportServerOptions { Hosts = ["bead.test", "bead.test:8080"] });
        });
        var star = Assert.Throws<ArgumentException>(() =>
        {
            return new WebSocketTransportServer(new WebSocketTransportServerOptions { Origins = ["*"] });
        });
        var opaque = Assert.Throws<ArgumentException>(() =>
        {
            return new WebSocketTransportServer(new WebSocketTransportServerOptions { Hosts = ["*"], Origins = ["https://bead.test", "null"] });
        });

        Assert.Equal(("Hosts", "Origins", "Origins"), (port.ParamName, star.ParamName, opaque.ParamName));
        Assert.Throws<ArgumentException>(() => { return new WebSocketTransportServer(new WebSocketTransportServerOptions { Hosts = ["bead.test:8080"] }); });
        Assert.Throws<ArgumentException>(() => { return new WebSocketTransportServer(new WebSocketTransportServerOptions { Hosts = ["bead.test", "*"] }); });
        Assert.Throws<ArgumentException>(() => { return new WebSocketTransportServer(new WebSocketTransportServerOptions { Origins = ["https://bead.test/"] }); });
        Assert.Throws<ArgumentException>(() => { return new WebSocketTransportServer(new WebSocketTransportServerOptions { Origins = ["null"] }); });
        Assert.Contains("\"bead.test:8080\"", port.Message, StringComparison.Ordinal);
        Assert.Contains("no wildcard of origins", star.Message, StringComparison.Ordinal);
        Assert.Contains("a sandboxed frame of any site", opaque.Message, StringComparison.Ordinal);
        Assert.Null(Record.Exception(() =>
        {
            return new WebSocketTransportServer(new WebSocketTransportServerOptions { Hosts = ["*"], Origins = ["https://bead.test"] });
        }));
    }

    // spec 15.12
    [Fact]
    public void Refuses_as_it_is_built_a_trustedProxies_entry_that_is_a_name_or_a_network_of_prefix_0_or_an_unnamedProxies_past_8()
    {
        var name = Assert.Throws<ArgumentException>(() =>
        {
            return new WebSocketTransportServer(new WebSocketTransportServerOptions { TrustedProxies = ["127.0.0.1", "proxy.internal"] });
        });

        Assert.Equal("TrustedProxies", name.ParamName);
        Assert.Contains("\"proxy.internal\"", name.Message, StringComparison.Ordinal);

        foreach (var entry in new[] { "0.0.0.0/0", "::/0" })
        {
            var everyone = Assert.Throws<ArgumentException>(() =>
            {
                return new WebSocketTransportServer(new WebSocketTransportServerOptions { TrustedProxies = [entry] });
            });

            Assert.Equal("TrustedProxies", everyone.ParamName);
            Assert.Contains("would trust what every client writes", everyone.Message, StringComparison.Ordinal);
        }

        Assert.Null(Record.Exception(() =>
        {
            return new WebSocketTransportServer(new WebSocketTransportServerOptions { TrustedProxies = ["127.0.0.1", "10.0.0.0/8", "::1", "fd00::/8"] });
        }));

        // the proxies it counts, those the list does not name, 8 at most
        foreach (var count in new[] { 9, -1 })
        {
            Assert.Equal("UnnamedProxies", Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return new WebSocketTransportServer(new WebSocketTransportServerOptions { UnnamedProxies = count });
            }).ParamName);
        }

        Assert.Null(Record.Exception(() =>
        {
            return new WebSocketTransportServer(new WebSocketTransportServerOptions { TrustedProxies = ["10.0.0.0/8"], UnnamedProxies = 8 });
        }));
    }

    [Fact]
    public async Task Refuses_a_method_but_GET_or_HEAD_405_after_its_host_and_before_its_upgrade_is_read_its_Allow_naming_GET_and_HEAD_marked_method_refused()
    {
        await StartDated(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        // a handshake under another method, one of version 8 among them, or none at all; a CONNECT,
        // whose Host Kestrel holds to its target
        await AssertAnswered(
            [
                HandshakeOf("POST / HTTP/1.1"),
                HandshakeOf("PUT / HTTP/1.1"),
                HandshakeOf("OPTIONS / HTTP/1.1"),
                HandshakeOf("POST / HTTP/1.1", "Sec-WebSocket-Version: 8"),
                HandshakeOf("DELETE / HTTP/1.1", "Upgrade", "Connection", "Sec-WebSocket-Key", "Sec-WebSocket-Version"),
                HandshakeOf("POST / HTTP/1.1", "Upgrade", "Connection", "Sec-WebSocket-Key", "Sec-WebSocket-Version", "Content-Length: 0"),
                HandshakeOf("CONNECT bead.test:80 HTTP/1.1", "Host: bead.test:80"),
            ],
            (405, RefusedWith(WebSocketRefusals.Method, ("allow", "GET, HEAD"))));
        Assert.True(_connections.Reader.Count == 0);
    }

    [Fact]
    public async Task Answers_a_request_that_asks_no_WebSocket_426_marked_upgrade_required_its_Upgrade_naming_websocket_its_Connection_upgrade_and_close()
    {
        await StartDated(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        // no upgrade at all; an Upgrade missing or naming no websocket; a Connection missing or
        // naming no upgrade; a HEAD, which cannot switch, its body none and its length 0; an
        // HTTP/1.0 request, whose Upgrade is ignored
        await AssertAnswered(
            [
                HandshakeOf("GET / HTTP/1.1", "Upgrade", "Connection", "Sec-WebSocket-Key", "Sec-WebSocket-Version"),
                HandshakeOf("GET / HTTP/1.1", "Upgrade: h2c"),
                HandshakeOf("GET / HTTP/1.1", "Upgrade"),
                HandshakeOf("GET / HTTP/1.1", "Upgrade: websocket/13"),
                HandshakeOf("GET / HTTP/1.1", "Connection"),
                HandshakeOf("GET / HTTP/1.1", "Connection: keep-alive"),
                HandshakeOf("GET / HTTP/1.1", "Connection: upgraded"),
                HandshakeOf("GET / HTTP/1.1", "Upgrade: h2c", "Sec-WebSocket-Version: 8"),
                HandshakeOf("GET / HTTP/1.1", "Upgrade", "Sec-WebSocket-Version: 8"),
                HandshakeOf("HEAD / HTTP/1.1"),
                HandshakeOf("HEAD / HTTP/1.1", "Upgrade", "Connection", "Sec-WebSocket-Key", "Sec-WebSocket-Version"),
                HandshakeOf("GET / HTTP/1.0"),
                HandshakeOf("GET / HTTP/1.0", "Upgrade: websocket, h2c"),
                HandshakeOf("GET / HTTP/1.0", "Upgrade", "Connection", "Sec-WebSocket-Key", "Sec-WebSocket-Version"),
            ],
            (426, RefusedWith(WebSocketRefusals.Upgrade, ("connection", "upgrade, close"), ("upgrade", "websocket"))));
        Assert.True(_connections.Reader.Count == 0);
    }

    [Fact]
    public async Task Refuses_a_malformed_upgrade_400_marked_malformed_before_its_origin_is_judged_its_body_empty()
    {
        await StartDated(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        // a key missing, not base64, of 4 or 17 bytes, twice, empty, or with a space inside; two
        // versions; subprotocols that are no list of tokens, or none; content, by its length or in
        // chunks; a bad key from an origin not taken; two Authorization lines, which are no list to
        // combine, from no page or from an origin not taken
        await AssertAnswered(
            [
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Key"),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Key: not a key at all!!!!!=="),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Key: dGVzdA=="),
                HandshakeOf("GET / HTTP/1.1", $"Sec-WebSocket-Key: {Convert.ToBase64String(new byte[17])}"),
                HandshakeOf("GET / HTTP/1.1", $"Sec-WebSocket-Key: {Key}", $"Sec-WebSocket-Key: {Key}"),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Key: "),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Key: dGhlIHNhbXBs ZSBub25jZQ=="),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Version: 13"),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Protocol: a b"),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Protocol: "),
                [.. HandshakeOf("GET / HTTP/1.1", "Content-Length: 5"), .. "hello"u8],
                [.. HandshakeOf("GET / HTTP/1.1", "Transfer-Encoding: chunked"), .. "5\r\nhello\r\n0\r\n\r\n"u8],
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Key: dGVzdA==", "Origin: https://elsewhere.test"),
                HandshakeOf("GET / HTTP/1.1", $"Authorization: {Bearer}", $"Authorization: {Bearer}"),
                HandshakeOf("GET / HTTP/1.1", $"Authorization: {Bearer}", $"Authorization: {Bearer}", "Origin: https://elsewhere.test"),
            ],
            (400, RefusedWith(WebSocketRefusals.Malformed)));
        Assert.True(_connections.Reader.Count == 0);
    }

    // spec 15.1
    [Fact]
    public async Task Refuses_an_upgrade_over_a_Unix_socket_400_marked_malformed_which_tells_no_address()
    {
        // the peer metadata of a Unix socket is scripted, while Kestrel parses the upgrade on a real one
        var scripted = new WebSocketTransportServer(new WebSocketTransportServerOptions { Hosts = ["bead.test"], Clock = new FakeTimeProvider(Now) });

        scripted.Built += (application) =>
        {
            application.Use((context, next) =>
            {
                context.Connection.RemoteIpAddress = null;

                return next(context);
            });
        };
        await Start(scripted);

        await AssertAnswered([HandshakeOf("GET / HTTP/1.1")], (400, RefusedWith(WebSocketRefusals.Malformed)));
        Assert.True(_connections.Reader.Count == 0);
    }

    [Fact]
    public async Task Answers_426_to_an_upgrade_of_a_version_but_13_or_of_none_marked_version_refused_naming_version_13_and_websocket_before_its_key_and_its_origin_are_judged()
    {
        await StartDated(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        // version 8, which RFC 6455 left behind and no browser sends, from an origin not taken, with
        // its own origin's field, or with a bad key; any other, none, or a list in one field line
        await AssertAnswered(
            [
                HandshakeOf("GET / HTTP/1.1", "Origin: https://elsewhere.test", "Sec-WebSocket-Version: 8"),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Origin: http://bead.test", "Sec-WebSocket-Version: 8"),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Version: 8"),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Key: dGVzdA==", "Sec-WebSocket-Version: 8"),
                HandshakeOf("GET / HTTP/1.1", "Origin: https://elsewhere.test", "Sec-WebSocket-Version: 7"),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Version"),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Version: 013"),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Version: 13, 8"),
                HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Version: 8, 13"),
            ],
            (426, RefusedWith(WebSocketRefusals.Version, ("connection", "upgrade, close"), ("upgrade", "websocket"), ("sec-websocket-version", "13"))));
        Assert.True(_connections.Reader.Count == 0);

        // version 13, from the server's own origin, upgrades
        using var tcp = await OpenTcp();
        var stream = tcp.GetStream();

        await stream.WriteAsync(UpgradeRequest(("bead.test", "http://bead.test")), Cancelled);
        await ReadHead(stream);

        Assert.StartsWith("type=WS;", await Next(_connections), StringComparison.Ordinal);
    }

    [Fact]
    public async Task Answers_a_request_without_a_Host_with_two_or_with_one_that_is_no_host_400_as_HTTP_does_unmarked()
    {
        var requests = new[]
        {
            HandshakeOf("GET / HTTP/1.1", "Host"),
            HandshakeOf("GET / HTTP/1.1", "Host: bead.test", "Host: elsewhere.test"),
            HandshakeOf("GET / HTTP/1.1", "Host: elsewhere.test", "Host: bead.test"),
            HandshakeOf("GET / HTTP/1.1", "Host: bad host"),
        };

        // its head is the HTTP server's own, whether the server takes every host or names some
        foreach (var hosts in new[] { null, new[] { "bead.test" } })
        {
            await Start(new WebSocketTransportServerOptions { Hosts = hosts });

            foreach (var request in requests)
            {
                var answer = await AnswerOf(request);

                Assert.Equal((400, false, ""), (answer.Status, answer.Fields.ContainsKey("bead-refusal"), answer.Body));
            }
        }

        Assert.True(_connections.Reader.Count == 0);
    }

    [Fact]
    public async Task Takes_whatever_its_hosts_the_hosts_every_server_takes_and_any_page_of_its_own_and_refuses_403_any_other_host_an_empty_one_and_none_before_its_method_and_its_upgrade()
    {
        // the targets in absolute-form of the judgement's twin, on the wire: Kestrel answers 400 a
        // scheme not in lower case before the judgement runs, as it answers any other target it does
        // not read (docs/support.md, "Leveled down")
        foreach (var hosts in new[] { null, [], new[] { "bead.test" } })
        {
            await Start(new WebSocketTransportServerOptions { Hosts = hosts });

            // a target in absolute-form names the authority, its Host ignored but for being one
            foreach (var taken in new[]
            {
                HandshakeOf("GET http://127.0.0.1:8080/ HTTP/1.1", "Origin: http://127.0.0.1:8080"),
                HandshakeOf("GET http://localhost/ HTTP/1.1", "Host: bad host"),
            })
            {
                using var tcp = await OpenTcp();
                var stream = tcp.GetStream();

                await stream.WriteAsync(taken, Cancelled);
                await ReadHead(stream);
            }

            var refused = await AnswerOf(HandshakeOf("GET http://rebind.example/ HTTP/1.1", "Host: 127.0.0.1"));

            Assert.Equal((403, WebSocketRefusals.Host), (refused.Status, refused.Fields.GetValueOrDefault("bead-refusal")));

            // what HTTP refuses of its own, first, unmarked
            foreach (var target in new[] { "http://a%41.test/", "http:///", "HTTP://127.0.0.1/", "ftp://127.0.0.1/", "http://localhost:/", "http://user@localhost/" })
            {
                var answer = await AnswerOf(HandshakeOf($"GET {target} HTTP/1.1"));

                Assert.Equal((target, 400, false), (target, answer.Status, answer.Fields.ContainsKey("bead-refusal")));
            }
        }
    }

    [Fact]
    public async Task Takes_an_upgrade_whose_Upgrade_lists_websocket_in_any_case_in_one_field_line_or_several_whose_Connection_names_upgrade_among_other_tokens_with_no_content()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        foreach (var request in new[]
        {
            HandshakeOf("GET / HTTP/1.1", "Upgrade: WebSocket"),
            HandshakeOf("GET / HTTP/1.1", "Upgrade: h2c, websocket"),
            HandshakeOf("GET / HTTP/1.1", "Upgrade: websocket, h2c"),
            HandshakeOf("GET / HTTP/1.1", "Upgrade: h2c", "Upgrade: websocket"),
            HandshakeOf("GET / HTTP/1.1", "Connection: keep-alive, upgrade"),
            HandshakeOf("GET / HTTP/1.1", "Connection: UPGRADE"),
            HandshakeOf("GET / HTTP/1.1", "Connection: keep-alive", "Connection: upgrade"),
            HandshakeOf("GET / HTTP/1.1", "Content-Length: 0"),
            HandshakeOf("GET / HTTP/1.1", "Content-Length: 00"),
            HandshakeOf("GET / HTTP/1.1", "Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA=="),
        })
        {
            using var tcp = await OpenTcp();
            var stream = tcp.GetStream();

            await stream.WriteAsync(request, Cancelled);
            await ReadHead(stream);

            Assert.StartsWith("type=WS;", await Next(_connections), StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task Delivers_a_message_sent_in_frames_as_one_and_names_its_connection()
    {
        var (client, connectionHandle) = await Connect();

        using (client)
        {
            await client.SendAsync(new byte[] { 0xA1, 0x11 }, WebSocketMessageType.Binary, false, Cancelled);
            await client.SendAsync(new byte[] { 0x00, 0x02 }, WebSocketMessageType.Binary, true, Cancelled);

            var (message, handle) = await Next(_messages);

            Assert.Equal(new byte[] { 0xA1, 0x11, 0x00, 0x02 }, message.Bytes.ToArray());
            Assert.False(message.IsText);
            Assert.Equal(connectionHandle, handle);
            Assert.Matches(@"^type=WS;ip=127\.0\.0\.1;port=\d+;ordinal=\d+$", connectionHandle);
        }
    }

    [Fact]
    public async Task Delivers_text_as_text_and_binary_as_bytes_stamping_the_activity()
    {
        var time = new FakeTimeProvider();

        await Start(new WebSocketTransportServerOptions { Clock = time });

        var (client, _) = await Connect();

        using (client)
        {
            Assert.Null(Assert.Single(_server.Clients).LastActivity);

            time.Advance(TimeSpan.FromSeconds(1));
            await client.SendAsync("hi"u8.ToArray(), WebSocketMessageType.Text, true, Cancelled);

            var (text, _) = await Next(_messages);

            Assert.True(text.IsText);
            Assert.Equal(time.GetUtcNow(), Assert.Single(_server.Clients).LastActivity);

            // each message stamps it again
            time.Advance(TimeSpan.FromSeconds(1));
            await client.SendAsync("bytes"u8.ToArray(), WebSocketMessageType.Binary, true, Cancelled);

            var (binary, _) = await Next(_messages);

            Assert.False(binary.IsText);
            Assert.Equal("bytes"u8.ToArray(), binary.Bytes.ToArray());
            Assert.Equal(time.GetUtcNow(), Assert.Single(_server.Clients).LastActivity);
        }
    }

    [Fact]
    public async Task Sends_to_a_connection_in_order_one_message_at_a_time()
    {
        var (client, connectionHandle) = await Connect();

        using (client)
        {
            await Task.WhenAll(Enumerable.Range(1, 20).Select((index) =>
            {
                return _server.Send(new TransportMessage(new[] { (byte)index }, false), connectionHandle);
            }));

            for (var index = 1; index <= 20; index += 1)
            {
                var (result, bytes) = await ReceiveOf(client);

                Assert.Equal(WebSocketMessageType.Binary, result.MessageType);
                Assert.Equal(new[] { (byte)index }, bytes);
            }
        }
    }

    [Fact]
    public async Task Answers_a_close_at_once_and_says_it_was_clean()
    {
        var (client, connectionHandle) = await Connect();

        using (client)
        {
            await client.CloseAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled).WaitAsync(TimeSpan.FromSeconds(2), Cancelled);

            // well within the close timeout, 5 s, which only a peer that never answers waits out
            Assert.Equal((true, connectionHandle), await Next(_closes, TimeSpan.FromSeconds(2)));
            Assert.Empty(_server.ConnectionHandles);
        }
    }

    // what a server tells of a connection, in order, from the events a test listens to
    private static (string Name, string? ConnectionHandle)[] NamesOf(IEnumerable<(string Name, Exception? Reason, string? ConnectionHandle)> events)
    {
        return [.. events.Select((told) =>
        {
            return (told.Name, told.ConnectionHandle);
        })];
    }

    // what the server tells of its connections from now on: each error, and each close, clean or not
    private ConcurrentQueue<(string Name, Exception? Reason, string? ConnectionHandle)> Told()
    {
        var events = new ConcurrentQueue<(string Name, Exception? Reason, string? ConnectionHandle)>();

        _server.Error += (reason, connectionHandle) =>
        {
            events.Enqueue(("error", reason, connectionHandle));
        };
        _server.Close += (wasClean, connectionHandle) =>
        {
            events.Enqueue((wasClean ? "clean close" : "close", null, connectionHandle));
        };

        return events;
    }

    // spec 15.3
    [Fact]
    public async Task Fails_with_1009_a_message_past_its_bound_telling_one_error_that_names_maximumMessageBytes_then_an_unclean_close_even_when_the_peer_answers_1000()
    {
        await Start(new WebSocketTransportServerOptions { MaximumMessageBytes = 64 });

        var told = Told();
        var (client, connectionHandle) = await Connect();

        using (client)
        {
            await client.SendAsync(new byte[100], WebSocketMessageType.Binary, true, Cancelled);

            var (result, _) = await ReceiveOf(client);

            Assert.Equal((WebSocketMessageType.Close, WebSocketCloseStatus.MessageTooBig), (result.MessageType, result.CloseStatus));
            // ! the peer answers 1000, which the server does not read: the close is its own 1009's
            await client.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled);
            Assert.Equal((false, connectionHandle), await Next(_closes));
            // ! the fixture's close listener runs before this one: wait for this one's
            await Until(() =>
            {
                return told.Count == 2;
            });

            Assert.Equal([("error", connectionHandle), ("close", connectionHandle)], NamesOf(told));
            Assert.Equal(
                $"{connectionHandle} is closed with 1009: a message past its maximumMessageBytes, 64 bytes",
                Assert.IsType<InvalidDataException>(told.First().Reason).Message);
            Assert.True(_messages.Reader.Count == 0);
        }
    }

    // spec 15.3
    [Fact]
    public async Task Fails_with_1009_a_peer_that_never_answers_telling_one_error_then_an_unclean_close_once_its_close_timeout_passed()
    {
        await Start(new WebSocketTransportServerOptions { MaximumMessageBytes = 64, CloseTimeout = TimeSpan.FromMilliseconds(200) });

        var told = Told();
        var (client, connectionHandle) = await Connect();

        using (client)
        {
            var watch = Stopwatch.StartNew();

            // it reads nothing more, so it never answers the 1009: dropped at the close timeout, 2 s
            // well past the 200 ms asked, and well before the 5 s a close timeout left at its default
            // would take
            await client.SendAsync(new byte[100], WebSocketMessageType.Binary, true, Cancelled);

            Assert.Equal((false, connectionHandle), await Next(_closes, TimeSpan.FromSeconds(2)));
            Assert.True(watch.Elapsed >= TimeSpan.FromMilliseconds(150), $"closed after {watch.Elapsed}");
            await Until(() =>
            {
                return told.Count == 2;
            });

            Assert.Equal([("error", connectionHandle), ("close", connectionHandle)], NamesOf(told));
            Assert.Equal(
                $"{connectionHandle} is closed with 1009: a message past its maximumMessageBytes, 64 bytes",
                Assert.IsType<InvalidDataException>(told.First().Reason).Message);
        }
    }

    // spec 15.1
    [Fact]
    public async Task Closes_with_1009_and_drops_behind_maximumUnsentBytes_a_connection_whose_error_listener_throws_telling_its_close_all_the_same_and_dropping_what_it_threw()
    {
        PausedWebSocket? paused = null;

        await Start(new WebSocketTransportServer(new WebSocketTransportServerOptions { Heartbeat = Timeout.InfiniteTimeSpan, MaximumMessageBytes = 64, MaximumUnsentBytes = 65_536 })
        {
            Accepted = (socket, connectionHandle) =>
            {
                paused = new PausedWebSocket(socket);

                return (paused, connectionHandle);
            },
        });

        var reported = new ConcurrentQueue<string>();

        _server.Error += (_, _) =>
        {
            throw new InvalidOperationException("an error listener that throws");
        };
        _server.Error += (reason, _) =>
        {
            reported.Enqueue(reason.Message);
        };

        var (tooBig, tooBigHandle) = await Connect();

        using (tooBig)
        {
            await tooBig.SendAsync(new byte[100], WebSocketMessageType.Binary, true, Cancelled);

            var (result, _) = await ReceiveOf(tooBig);

            Assert.Equal((WebSocketMessageType.Close, WebSocketCloseStatus.MessageTooBig), (result.MessageType, result.CloseStatus));
            await tooBig.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled);
            Assert.Equal((false, tooBigHandle), await Next(_closes));
        }

        var (behind, behindHandle) = await Connect();

        using (behind)
        {
            paused!.Pause();

            for (var sent = 0; sent < 8 && _server.ConnectionHandles.Contains(behindHandle); sent += 1)
            {
                _ = _server.Send(new TransportMessage(new byte[16_384], false), behindHandle);
            }

            Assert.Equal((false, behindHandle), await Next(_closes));
        }

        // * what the listener threw is dropped: the listener after it told each end, and nothing else
        Assert.Equal(
            [
                $"{tooBigHandle} is closed with 1009: a message past its maximumMessageBytes, 64 bytes",
                $"{behindHandle} is dropped: what waits for its socket would pass maximumUnsentBytes, 65536 bytes",
            ],
            reported);
        Assert.Empty(_server.ConnectionHandles);
    }

    [Fact]
    public async Task Closes_with_1009_a_message_past_an_envelope_s_limit_16778240_bytes_when_told_no_bound()
    {
        var (client, connectionHandle) = await Connect();

        using (client)
        {
            // an envelope's limit is taken whole, one byte more closes
            await client.SendAsync(new byte[EnvelopeLimit], WebSocketMessageType.Binary, true, Cancelled);

            Assert.Equal(EnvelopeLimit, (await Next(_messages)).Message.Bytes.Length);

            var sending = client.SendAsync(new byte[EnvelopeLimit + 1], WebSocketMessageType.Binary, true, Cancelled);
            var (result, _) = await ReceiveOf(client);

            Assert.Equal((WebSocketMessageType.Close, WebSocketCloseStatus.MessageTooBig), (result.MessageType, result.CloseStatus));
            // what is left of the message goes, or fails as the socket goes: either way it is heard no more
            client.Abort();
            await Task.WhenAny(sending).WaitAsync(Patience, Cancelled);
            Assert.Equal((false, connectionHandle), await Next(_closes));
            Assert.Empty(_server.Clients);
            Assert.Empty(_server.ConnectionHandles);
            Assert.True(_messages.Reader.Count == 0);
        }
    }

    // spec 15.3
    [Fact]
    public async Task Refuses_a_message_bound_outside_64_to_1073741823_as_its_transport_is_built()
    {
        var culture = CultureInfo.CurrentCulture;

        try
        {
            // * its number written alike in every culture
            CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo("sv-SE");

            foreach (var maximumMessageBytes in new[] { 63, 0, -1, 1_073_741_824 })
            {
                Assert.Equal(
                    string.Create(CultureInfo.InvariantCulture, $"MaximumMessageBytes is a whole number from 64 to 1073741823, not {maximumMessageBytes}"),
                    Assert.Throws<ArgumentException>(() =>
                    {
                        return new WebSocketTransportServer(new WebSocketTransportServerOptions { MaximumMessageBytes = maximumMessageBytes });
                    }).Message);
            }
        }
        finally
        {
            CultureInfo.CurrentCulture = culture;
        }

        // both ends of its range taken
        foreach (var maximumMessageBytes in new[] { 64, 1_073_741_823 })
        {
            await using var server = new WebSocketTransportServer(new WebSocketTransportServerOptions { MaximumMessageBytes = maximumMessageBytes });

            Assert.Equal(maximumMessageBytes, server.MaximumMessageBytes);
        }
    }

    [Fact]
    public async Task Drops_a_connection_that_never_answers_its_close_once_close_timeout_has_passed_telling_no_error()
    {
        await Start(new WebSocketTransportServerOptions { CloseTimeout = TimeSpan.FromMilliseconds(200) });

        var told = Told();
        var (client, connectionHandle) = await Connect();

        using (client)
        {
            // the client reads nothing, so it never answers; 2 s is well past the 200 ms asked, and
            // well before the 5 s a close timeout left at its default would take
            await _server.CloseConnection(connectionHandle).WaitAsync(TimeSpan.FromSeconds(2), Cancelled);

            Assert.Equal((false, connectionHandle), await Next(_closes, TimeSpan.FromSeconds(2)));
            await Until(() =>
            {
                return !told.IsEmpty;
            });

            // its own abort, past its close timeout, is no error on the connection
            Assert.Equal([("close", connectionHandle)], NamesOf(told));
        }
    }

    // what a close timeout holds or refuses is the durations' file's to play: infinite arms no
    // timer, and a peer that does not answer its close is waited on without end
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Drops_a_peer_that_does_not_answer_its_close_at_its_close_timeout_not_at_its_heartbeat(bool sendsPong)
    {
        await Start(new WebSocketTransportServerOptions { Heartbeat = TimeSpan.FromMilliseconds(300), CloseTimeout = TimeSpan.FromSeconds(3) });
        var (peer, _) = await Upgraded(UpgradeRequest());
        using (peer)
        {
            var handle = await Next(_connections);
            var stream = peer.GetStream();
            Assert.Equal(0x9, (await FrameFrom(stream))?.Opcode);
            var began = Stopwatch.StartNew();
            var closing = _server.CloseConnection(handle);
            Assert.Equal(0x8, (await FrameFrom(stream))?.Opcode);
            if (sendsPong)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(450), Cancelled);
                await stream.WriteAsync(PongOf([1]), Cancelled);
            }

            Assert.Null(await FrameFrom(stream));
            Assert.Equal((false, handle), await Next(_closes));
            Assert.InRange(began.Elapsed.TotalMilliseconds, 2_900, 8_000);
            await closing.WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task Waits_on_its_peer_without_end_for_a_close_timeout_of_infinity_arming_no_timer()
    {
        await Start(new WebSocketTransportServerOptions { CloseTimeout = Timeout.InfiniteTimeSpan });

        var (client, connectionHandle) = await Connect();

        using (client)
        {
            var closing = _server.CloseConnection(connectionHandle);

            await Task.Delay(TimeSpan.FromMilliseconds(50), Cancelled);
            Assert.False(closing.IsCompleted);
            Assert.Equal(WebSocketCloseStatus.NormalClosure, await AnswerClose(client));
            await closing.WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task Closes_each_connection_with_1001_as_it_stops()
    {
        var (client, _) = await Connect();

        using (client)
        {
            var receiving = ReceiveOf(client);
            var stopping = _server.Stop();
            var (result, _) = await receiving;

            Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, result.CloseStatus);
            await client.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled);
            await stopping.WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task Keeps_a_connection_whose_connection_listener_throws_its_messages_heard_the_throw_reported_with_it()
    {
        var server = new WebSocketTransportServer();
        var thrown = new InvalidOperationException("a connection listener that throws");
        var errors = Channel.CreateUnbounded<(Exception Reason, string? ConnectionHandle)>();

        // before the tests' own listeners, which are told all the same
        server.Connection += (_) =>
        {
            throw thrown;
        };
        server.Error += (reason, connectionHandle) =>
        {
            errors.Writer.TryWrite((reason, connectionHandle));
        };
        await Start(server);

        var (client, connectionHandle) = await Connect();

        using (client)
        {
            Assert.Equal((thrown, connectionHandle), await Next(errors));

            await client.SendAsync(Encoding.UTF8.GetBytes("still here"), WebSocketMessageType.Text, true, Cancelled);

            var (text, textOn) = await Next(_messages);

            Assert.True(text.IsText);
            Assert.Null(text.Credential);
            Assert.Equal("still here", Encoding.UTF8.GetString(text.Bytes.Span));
            Assert.Equal(connectionHandle, textOn);
            await client.SendAsync(new byte[] { 1 }, WebSocketMessageType.Binary, true, Cancelled);

            var (message, heardOn) = await Next(_messages);

            Assert.False(message.IsText);
            Assert.Null(message.Credential);
            Assert.Equal(new byte[] { 1 }, message.Bytes.ToArray());
            Assert.Equal(connectionHandle, heardOn);
            Assert.Equal([connectionHandle], _server.ConnectionHandles);
            Assert.True(_closes.Reader.Count == 0);
            Assert.Equal(WebSocketState.Open, client.State);
        }
    }

    [Fact]
    public async Task Hears_the_next_message_after_a_message_listener_throws_the_throw_reported_with_its_connection()
    {
        var server = new WebSocketTransportServer();
        var thrown = new InvalidOperationException("a message listener that throws");
        var errors = Channel.CreateUnbounded<(Exception Reason, string? ConnectionHandle)>();
        var throws = 1;

        // before the tests' own listeners, which are told all the same
        server.Message += (_, _) =>
        {
            if (Interlocked.Exchange(ref throws, 0) == 1)
            {
                throw thrown;
            }
        };
        server.Error += (reason, connectionHandle) =>
        {
            errors.Writer.TryWrite((reason, connectionHandle));
        };
        await Start(server);

        var (client, connectionHandle) = await Connect();

        using (client)
        {
            foreach (var (bytes, type) in new[]
            {
                (Encoding.UTF8.GetBytes("first"), WebSocketMessageType.Text),
                (new byte[] { 1 }, WebSocketMessageType.Binary),
                (Encoding.UTF8.GetBytes("second"), WebSocketMessageType.Text),
                (new byte[] { 2 }, WebSocketMessageType.Binary),
            })
            {
                await client.SendAsync(bytes, type, true, Cancelled);

                var (message, heardOn) = await Next(_messages);

                Assert.Equal(bytes, message.Bytes.ToArray());
                Assert.Equal(type == WebSocketMessageType.Text, message.IsText);
                Assert.Null(message.Credential);
                Assert.Equal(connectionHandle, heardOn);
            }
            Assert.Equal((thrown, connectionHandle), await Next(errors));
            Assert.True(errors.Reader.Count == 0);
            Assert.Equal([connectionHandle], _server.ConnectionHandles);
            Assert.True(_closes.Reader.Count == 0);
            Assert.Single(_server.Clients);
            Assert.Equal(WebSocketState.Open, client.State);
        }
    }

    // spec 15.1, 15.2.8
    [Fact]
    public async Task Refuses_an_upgrade_that_comes_before_its_start_settled_503_busy_told_when_to_come_back()
    {
        var bound = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var server = new WebSocketTransportServer
        {
            Bound = () =>
            {
                bound.SetResult();

                return release.Task;
            },
        };
        var start = NonEphemeral();
        var starting = Start(server, start);

        try
        {
            await bound.Task.WaitAsync(Patience, Cancelled);
            _port = start.Port;

            var (status, fields, _) = await AnswerOf(UpgradeRequest(("127.0.0.1", null)));

            Assert.Equal((503, WebSocketRefusals.Busy, "1"), (status, fields.GetValueOrDefault("bead-refusal"), fields.GetValueOrDefault("retry-after")));

            // * a connection told late would be told by now
            await Task.Delay(Late, Cancelled);
            Assert.Equal((0, ReadyState.Connecting), (_connections.Reader.Count, server.ReadyState));
            Assert.Empty(server.Clients);
        }
        finally
        {
            // ! its stop would wait for the start held
            release.SetResult();
        }

        await starting.WaitAsync(Patience, Cancelled);

        var (client, _) = await Connect();

        using (client)
        {
            Assert.Single(server.Clients);
        }
    }

    // spec 15.2.8
    [Fact]
    public async Task Refuses_an_upgrade_that_comes_as_it_stops_503_busy_told_when_to_come_back()
    {
        await StartDated(new WebSocketTransportServerOptions());

        var (client, connectionHandle) = await Connect();
        (int Status, Dictionary<string, string> Fields, string Body)? refused = null;

        // the stop under way, its connection's close told: an upgrade comes, Kestrel still serving
        _server.Close += (_, _) =>
        {
            refused = AnswerOf(UpgradeRequest(("127.0.0.1", null))).GetAwaiter().GetResult();
        };

        using (client)
        {
            var answering = AnswerClose(client);

            await Task.Run(_server.Stop, Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await answering.WaitAsync(Patience, Cancelled));
        }

        static string FieldsOf(Dictionary<string, string> fields)
        {
            return string.Join("; ", fields.OrderBy((field) =>
            {
                return field.Key;
            }, StringComparer.Ordinal).Select((field) =>
            {
                return $"{field.Key}: {field.Value}";
            }));
        }

        var (status, fields, body) = refused!.Value;

        // marked, never stored nor sniffed, its connection closed, and told when to come back
        Assert.Equal(
            (503, FieldsOf(RefusedWith(WebSocketRefusals.Busy, ("retry-after", "1"))), ""),
            (status, FieldsOf(fields), body));
        Assert.Equal((false, connectionHandle), await Next(_closes));
        Assert.True(_connections.Reader.Count == 0);
        Assert.Empty(_server.Clients);
    }

    [Fact]
    public async Task Closes_going_away_a_connection_whose_accept_a_stop_crossed()
    {
        WebSocketTransportServer server = null!;

        server = new WebSocketTransportServer
        {
            Accepted = (socket, peerHandle) =>
            {
                // the stop begins as the accept registers: the connection is closed with its own
                _ = server.Stop();

                return (socket, peerHandle);
            },
        };

        await Start(server);

        using var client = new ClientWebSocket();

        await client.ConnectAsync(UriOf(_port), Cancelled);

        var connectionHandle = await Next(_connections);

        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await AnswerClose(client));
        Assert.Equal((false, connectionHandle), await Next(_closes));
        await server.Stop().WaitAsync(Patience, Cancelled);
        Assert.Empty(_server.ConnectionHandles);
        Assert.Empty(_server.Clients);
        Assert.True(_closes.Reader.Count == 0);
        Assert.Equal(ReadyState.Closed, _server.ReadyState);

        // a second accept registers after the stop's snapshot, while a silent peer's close holds it
        using var releaseAccept = new ManualResetEventSlim();
        using var releaseStop = new ManualResetEventSlim();
        var accepted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var snapshotClosed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var arrivals = 0;
        var crossing = new WebSocketTransportServer(new WebSocketTransportServerOptions { CloseTimeout = TimeSpan.FromMilliseconds(50) })
        {
            Accepted = (socket, peerHandle) =>
            {
                if (Interlocked.Increment(ref arrivals) == 2)
                {
                    accepted.TrySetResult();
                    Assert.True(releaseAccept.Wait(Patience, Cancelled));
                }

                return (socket, peerHandle);
            },
        };

        await Start(crossing);

        var (silent, silentHandle) = await Connect();

        using (silent)
        using (var late = new ClientWebSocket())
        {
            crossing.Close += (_, connection) =>
            {
                if (connection == silentHandle)
                {
                    snapshotClosed.TrySetResult();
                    Assert.True(releaseStop.Wait(Patience, Cancelled));
                }
            };

            var connecting = late.ConnectAsync(UriOf(_port), Cancelled);

            try
            {
                await accepted.Task.WaitAsync(Patience, Cancelled);

                var stopping = crossing.Stop();
                var (close, _) = await ReceiveOf(silent);

                Assert.Equal((WebSocketMessageType.Close, WebSocketCloseStatus.EndpointUnavailable), (close.MessageType, close.CloseStatus));
                await snapshotClosed.Task.WaitAsync(Patience, Cancelled);
                Assert.Equal((false, silentHandle), await Next(_closes));
                Assert.False(stopping.IsCompleted);
                Assert.Equal(ReadyState.Closing, crossing.ReadyState);
                releaseAccept.Set();
                await connecting.WaitAsync(Patience, Cancelled);

                var lateHandle = await Next(_connections);

                Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await AnswerClose(late));
                Assert.Equal((false, lateHandle), await Next(_closes));
                releaseStop.Set();
                await stopping.WaitAsync(Patience, Cancelled);
                Assert.Empty(crossing.ConnectionHandles);
                Assert.Empty(crossing.Clients);
                Assert.True(_closes.Reader.Count == 0);
                Assert.Equal(ReadyState.Closed, crossing.ReadyState);
            }
            finally
            {
                releaseAccept.Set();
                releaseStop.Set();
            }
        }
    }

    [Fact]
    public async Task Hands_every_envelope_of_a_connection_its_upgrade_s_Authorization_as_it_came_and_trimmed_and_carries_none_toward_its_client()
    {
        var upgrades = Channel.CreateUnbounded<Microsoft.AspNetCore.Http.HttpRequest>();
        var snapshot = new WebSocketTransportServer(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });
        snapshot.Built += (application) =>
        {
            application.Use((context, next) => { upgrades.Writer.TryWrite(context.Request); return next(context); });
        };
        await Start(snapshot);

        // its spaces and tabs around it removed, its auth-scheme kept, beside each envelope
        using (var tcp = await OpenTcp())
        {
            await tcp.GetStream().WriteAsync((byte[])[.. HandshakeOf("GET / HTTP/1.1", $"Authorization:  \t{Bearer}\t "), .. TextFrame("first"), .. TextFrame("second")], Cancelled);

            var first = await Next(_messages);
            var second = await Next(_messages);

            Assert.Equal((Bearer, Bearer), (first.Message.Credential, second.Message.Credential));
            Assert.Equal((await Next(_connections), first.ConnectionHandle), (first.ConnectionHandle, second.ConnectionHandle));
            Assert.False(_server.CarriesCredential(first.ConnectionHandle));
            var request = await Next(upgrades);
            request.Headers.Authorization = "Bearer another";
            await tcp.GetStream().WriteAsync(TextFrame("after"), Cancelled);
            var after = await Next(_messages);
            Assert.Equal((Bearer, "after"), (after.Message.Credential, Encoding.ASCII.GetString(after.Message.Bytes.Span)));

            using var padded = await OpenTcp();
            await padded.GetStream().WriteAsync((byte[])[.. HandshakeOf("GET / HTTP/1.1", "Authorization:  \tInterop sub=bob\t "), .. TextFrame("three")], Cancelled);
            var other = await Next(_messages);
            Assert.Equal(("Interop sub=bob", "three"), (other.Message.Credential, Encoding.ASCII.GetString(other.Message.Bytes.Span)));
            Assert.NotEqual(first.ConnectionHandle, other.ConnectionHandle);
            await Next(_connections);
        }

        // none from an upgrade that carries none, or an empty one
        foreach (var fields in new string[][] { [], ["Authorization: "] })
        {
            using var tcp = await OpenTcp();

            await tcp.GetStream().WriteAsync((byte[])[.. HandshakeOf("GET / HTTP/1.1", fields), .. TextFrame("bare")], Cancelled);

            var drawn = await Next(_connections);
            var (message, from) = await Next(_messages);

            Assert.Equal((drawn, (string?)null), (from, message.Credential));
        }

        // nothing toward its client: the envelope alone goes
        var (client, connectionHandle) = await Connect();

        using (client)
        {
            await _server.Send(new TransportMessage("down"u8.ToArray(), false) { Credential = Bearer }, connectionHandle).WaitAsync(Patience, Cancelled);

            var (result, bytes) = await ReceiveOf(client);

            Assert.Equal((WebSocketMessageType.Binary, "down"), (result.MessageType, Encoding.ASCII.GetString(bytes)));
        }
    }

    [Fact]
    public async Task Names_a_connection_to_its_listeners_by_its_handle_and_nothing_of_its_credential()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        using var tcp = await OpenTcp();

        await tcp.GetStream().WriteAsync((byte[])[.. HandshakeOf("GET / HTTP/1.1", $"Authorization: {Bearer}"), .. TextFrame("up")], Cancelled);

        // the handle alone, as its client was drawn: the credential stays beside the envelopes
        var connectionHandle = await Next(_connections);

        Assert.StartsWith("type=WS;ip=127.0.0.1;port=", connectionHandle, StringComparison.Ordinal);
        Assert.DoesNotContain("mF_9", connectionHandle, StringComparison.Ordinal);
        Assert.DoesNotContain("mF_9", string.Join(",", HandlesOf(_server.Clients)), StringComparison.Ordinal);
        Assert.Equal(Bearer, (await Next(_messages)).Message.Credential);
    }

    [Fact]
    public async Task Carries_no_credential_from_an_upgrade_that_carries_an_Origin_its_own_or_one_it_takes_whatever_its_Authorization()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"], Origins = ["https://bead.example"] });

        // ! a page's browser writes its own authentication on its upgrade, a page of any origin's
        foreach (var origin in new[] { "http://bead.test", "https://bead.example" })
        {
            using var tcp = await OpenTcp();

            await tcp.GetStream().WriteAsync((byte[])[.. HandshakeOf("GET / HTTP/1.1", $"Origin: {origin}", $"Authorization: {Bearer}"), .. TextFrame("page")], Cancelled);

            var (message, _) = await Next(_messages);

            Assert.Equal(("page", (string?)null), (Encoding.ASCII.GetString(message.Bytes.Span), message.Credential));
        }

        // from no page, the same Authorization is carried
        using (var tcp = await OpenTcp())
        {
            await tcp.GetStream().WriteAsync((byte[])[.. HandshakeOf("GET / HTTP/1.1", $"Authorization: {Bearer}"), .. TextFrame("service")], Cancelled);
            Assert.Equal(Bearer, (await Next(_messages)).Message.Credential);
        }
    }

    [Fact]
    public async Task Resolves_a_send_for_a_handle_nobody_holds()
    {
        await _server.Send(new TransportMessage(new byte[] { 1 }, false), "type=WS;ip=127.0.0.1;port=1;ordinal=1").WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Listens_on_localhost_port_80_and_pings_once_silent_for_30_seconds_when_told_nothing()
    {
        var start = new TransportServerStartOptions();
        var options = new WebSocketTransportServerOptions();

        Assert.Equal(("localhost", 80, false), (start.Address, start.Port, start.FindOpenPort));
        Assert.Equal(TimeSpan.FromSeconds(30), options.Heartbeat);
        Assert.Equal(TimeSpan.FromSeconds(5), options.CloseTimeout);
        Assert.Null(options.MaximumMessageBytes);
        Assert.Equal(EnvelopeLimit, _server.MaximumMessageBytes);

        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        await using var server = new WebSocketTransportServer(new WebSocketTransportServerOptions { Platform = clock });
        var bound = await server.Start(new TransportServerStartOptions { FindOpenPort = true, CancellationToken = Cancelled });
        Assert.Equal(Addresses.HasIPv6Loopback() ? "localhost" : "127.0.0.1", bound.Address);

        using var peer = new TcpClient();
        await peer.ConnectAsync(IPAddress.Loopback, bound.Port, Cancelled);
        var stream = peer.GetStream();
        await stream.WriteAsync(UpgradeRequest(), Cancelled);
        await ReadHead(stream);
        await clock.UntilArmed(TimeSpan.FromSeconds(30), Patience);
        await clock.Advance(TimeSpan.FromSeconds(30));
        Assert.Equal(0x9, (await FrameFrom(stream))?.Opcode);
    }

    [Fact]
    public async Task Starts_uninitialized_and_is_open_once_listening_on_a_port_the_system_picked()
    {
        await using var server = new WebSocketTransportServer();

        Assert.Equal(ReadyState.Uninitialized, server.ReadyState);

        var address = await server.Start(Loopback with { CancellationToken = Cancelled });

        Assert.Equal(ReadyState.Open, server.ReadyState);
        Assert.Equal("127.0.0.1", address.Address);
        Assert.True(address.Port > 0);
    }

    [Fact]
    public async Task Refuses_a_second_start_and_keeps_serving()
    {
        Assert.Equal("the transport server is already open", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return _server.Start(Loopback with { CancellationToken = Cancelled });
        })).Message);
        Assert.Equal(ReadyState.Open, _server.ReadyState);

        var (client, connectionHandle) = await Connect();

        using (client)
        {
            await client.SendAsync(new byte[] { 1 }, WebSocketMessageType.Binary, true, Cancelled);

            Assert.Equal(connectionHandle, (await Next(_messages)).ConnectionHandle);
        }
    }

    [Fact]
    public async Task Refuses_a_second_start_while_the_first_is_still_starting()
    {
        await using var server = new WebSocketTransportServer();
        using var gate = new ManualResetEventSlim();
        var building = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        // the first start held as it builds, as the TypeScript side's stub holds its start on a
        // gate: Kestrel binds without yielding, which leaves no other window to start again in
        server.Built += (_) =>
        {
            if (building.TrySetResult())
            {
                gate.Wait(Patience, Cancelled);
            }
        };

        var starting = Task.Run(() =>
        {
            return server.Start(Loopback with { CancellationToken = Cancelled });
        }, Cancelled);

        await building.Task.WaitAsync(Patience, Cancelled);
        Assert.Equal("the transport server is already connecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return server.Start(Loopback with { CancellationToken = Cancelled });
        })).Message);
        Assert.Equal(ReadyState.Connecting, server.ReadyState);
        gate.Set();

        var address = await starting.WaitAsync(Patience, Cancelled);
        using var client = new ClientWebSocket();

        await client.ConnectAsync(UriOf(address.Port), Cancelled);
    }

    // decision 0003: held as it builds, its bind not made yet, and held once it listens
    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task Stops_as_it_starts_its_start_failed_and_its_port_free_once_the_stop_settled(bool isDisposed, bool isBound)
    {
        await using var server = new WebSocketTransportServer();
        using var gate = new ManualResetEventSlim();
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var port = NonEphemeralPorts.Drawn();

        if (isBound)
        {
            server.Bound = () =>
            {
                return Task.Run(Hold, Cancelled);
            };
        }
        else
        {
            server.Built += (_) =>
            {
                Hold();
            };
        }

        var starting = Task.Run(() =>
        {
            return server.Start(new TransportServerStartOptions { Port = port, CancellationToken = Cancelled });
        }, Cancelled);
        Task stopping;

        try
        {
            await held.Task.WaitAsync(Patience, Cancelled);
            stopping = isDisposed ? server.DisposeAsync().AsTask() : server.Stop();
            Assert.Equal(ReadyState.Closing, server.ReadyState);
            await Task.Yield();
            Assert.False(stopping.IsCompleted, "its start under way");
        }
        finally
        {
            gate.Set();
        }

        await stopping.WaitAsync(Patience, Cancelled);
        AssertFree(port);
        Assert.Equal(ReadyState.Closed, server.ReadyState);
        Assert.Equal("the transport server stopped as it started", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return starting.WaitAsync(Patience, Cancelled);
        })).Message);

        // * past the 2 s of spec 15.12 and Kestrel's heartbeat: a listener that came back is seen
        await Task.Delay(Late, Cancelled);
        AssertFree(port);

        void Hold()
        {
            held.TrySetResult();
            gate.Wait(Patience, Cancelled);
        }
    }

    // a plain listener binds the port on each loopback, and lets it go
    private static void AssertFree(int port)
    {
        foreach (var address in Addresses.ReachedByLocalhost())
        {
            using var listener = new TcpListener(IPAddress.Parse(address), port);

            listener.Start();
        }
    }

    [Fact]
    public async Task Throws_on_a_port_taken_ending_closed_and_starts_again_on_a_free_one_and_after_a_stop()
    {
        await using var other = new WebSocketTransportServer();

        await Assert.ThrowsAnyAsync<IOException>(() =>
        {
            return other.Start(new TransportServerStartOptions { Address = "127.0.0.1", Port = _port, CancellationToken = Cancelled });
        });
        Assert.Equal(ReadyState.Closed, other.ReadyState);

        var address = await other.Start(Loopback with { CancellationToken = Cancelled });

        Assert.NotEqual(_port, address.Port);
        Assert.Equal(ReadyState.Open, other.ReadyState);

        await other.Stop().WaitAsync(Patience, Cancelled);
        await other.Start(Loopback with { CancellationToken = Cancelled });

        Assert.Equal(ReadyState.Open, other.ReadyState);
    }

    [Fact]
    public async Task A_start_that_fails_disposes_the_application_it_built()
    {
        await using var other = new WebSocketTransportServer();
        WebApplication? built = null;

        other.Built += (application) =>
        {
            built = application;
        };

        await Assert.ThrowsAnyAsync<IOException>(() =>
        {
            return other.Start(new TransportServerStartOptions { Address = "127.0.0.1", Port = _port, CancellationToken = Cancelled });
        });
        Assert.NotNull(built);
        Assert.Throws<ObjectDisposedException>(() =>
        {
            return built.Services.GetService(typeof(IServer));
        });
    }

    [Fact]
    public async Task A_cancelled_start_throws_disposes_what_it_built_and_can_start_again()
    {
        await using var other = new WebSocketTransportServer();
        using var source = new CancellationTokenSource();
        WebApplication? built = null;

        other.Built += (application) =>
        {
            built = application;
        };
        await source.CancelAsync();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return other.Start(Loopback with { CancellationToken = source.Token });
        });
        Assert.Equal(ReadyState.Closed, other.ReadyState);
        Assert.NotNull(built);
        Assert.Throws<ObjectDisposedException>(() =>
        {
            return built.Services.GetService(typeof(IServer));
        });

        var address = await other.Start(Loopback with { CancellationToken = Cancelled });

        Assert.NotEqual(0, address.Port);
    }

    [Fact]
    public async Task Stops_at_once_when_never_started_stops_twice_then_starts_again_and_accepts()
    {
        var never = new WebSocketTransportServer();
        var (before, beforeHandle) = await Connect();

        before.Dispose();
        Assert.Same(Task.CompletedTask, never.Stop());
        Assert.Equal(ReadyState.Uninitialized, never.ReadyState);
        await _server.Stop().WaitAsync(Patience, Cancelled);
        Assert.Same(Task.CompletedTask, _server.Stop());
        Assert.Equal(ReadyState.Closed, _server.ReadyState);
        _port = (await _server.Start(Loopback with { CancellationToken = Cancelled })).Port;

        var (client, connectionHandle) = await Connect();

        // the connection taken after the restart ranked after every one before it: none given twice
        using (client)
        {
            Assert.Equal([connectionHandle], _server.ConnectionHandles);
            Assert.True(OrdinalOf(connectionHandle) > OrdinalOf(beforeHandle), $"{beforeHandle} then {connectionHandle}");
        }
    }

    [Fact]
    public async Task Clients_is_a_copy_without_the_sockets()
    {
        // a socket of the tests' own, whose port is known
        using var first = await OpenTcp();

        await first.GetStream().WriteAsync(UpgradeRequest(), Cancelled);
        await ReadHead(first.GetStream());

        var firstHandle = await Next(_connections);
        var port = ((IPEndPoint)first.Client.LocalEndPoint!).Port;
        var clients = _server.Clients;

        Assert.Equal([new TransportServerClient { Address = "127.0.0.1", ConnectionHandle = firstHandle, LastActivity = null, Port = port, Type = TransportTypes.WebSocket }], clients);

        // in the order the connections came, whichever went in between — four, so a dictionary's
        // own order seldom passes for it; the copy taken before stays
        var (second, secondHandle) = await Connect();

        first.Dispose();
        await Next(_closes);

        var (third, thirdHandle) = await Connect();
        Assert.Equal([secondHandle, thirdHandle], HandlesOf(_server.Clients));
        Assert.Equal([firstHandle], HandlesOf(clients));

        var (fourth, fourthHandle) = await Connect();
        var (fifth, fifthHandle) = await Connect();

        using (second)
        using (third)
        using (fourth)
        using (fifth)
        {
            Assert.Equal([secondHandle, thirdHandle, fourthHandle, fifthHandle], HandlesOf(_server.Clients));
            Assert.Equal([firstHandle], HandlesOf(clients));
        }
    }

    [Fact]
    public async Task Counts_the_connections_it_holds_and_gives_their_handles_for_no_one_outside_the_process()
    {
        var (first, firstHandle) = await Connect();
        var (second, secondHandle) = await Connect();

        using (first)
        using (second)
        {
            var gauges = _server.Gauges();

            Assert.Empty(gauges.Anomalies);
            Assert.Equal(
                new Dictionary<string, long> { ["connections"] = 10_000, ["largestAddressConnections"] = 64, ["largestUnsentBytes"] = 184_551_424, ["messageBytes"] = 268_435_456 },
                gauges.Ceilings);
            Assert.Equal(new HashSet<string> { firstHandle, secondHandle }, new HashSet<string>(gauges.ConnectionHandles));
            Assert.Equal(
                new Dictionary<string, long> { ["connections"] = 2, ["largestAddressConnections"] = 2, ["largestUnsentBytes"] = 0, ["messageBytes"] = 0, ["unsentBytes"] = 0 },
                gauges.Counts);
        }
    }

    [Fact]
    public async Task Resolves_false_closing_a_handle_nobody_holds()
    {
        Assert.False(await _server.CloseConnection("type=WS;ip=0.0.0.0;port=1;ordinal=1").WaitAsync(Patience, Cancelled));
        Assert.True(_closes.Reader.Count == 0);
    }

    [Fact]
    public async Task Await_using_stops_it_closing_with_1001_and_refusing_what_comes_after()
    {
        using var client = new ClientWebSocket();
        var connected = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var server = new WebSocketTransportServer();
        var calls = new List<string>();

        server.Built += (_) =>
        {
            calls.Add("start");
        };
        server.Stopped += () =>
        {
            calls.Add("stop");
        };
        Task<WebSocketCloseStatus?> answering;
        int port;

        await using (server)
        {
            server.Connection += (_) =>
            {
                connected.TrySetResult();
            };
            port = (await server.Start(NonEphemeral())).Port;
            await client.ConnectAsync(UriOf(port), Cancelled);
            await connected.Task.WaitAsync(Patience, Cancelled);
            answering = AnswerClose(client);
        }

        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await answering.WaitAsync(Patience, Cancelled));
        Assert.Equal(ReadyState.Closed, server.ReadyState);
        Assert.Equal(["start", "stop"], calls);
        await AssertRefused(port);
    }

    [Fact]
    public async Task Shutdown_stops_it_as_Stop_does()
    {
        // the name every server's transport stops by, which only the C# side has
        await Start(new WebSocketTransportServer(), NonEphemeral());

        var (client, _) = await Connect();

        using (client)
        {
            var answering = AnswerClose(client);

            await _server.Shutdown().WaitAsync(Patience, Cancelled);

            Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await answering.WaitAsync(Patience, Cancelled));
            await AssertRefused(_port);
        }
    }

    [Fact]
    public async Task Stop_closes_every_connection_each_raising_its_close_before_it_resolves_and_stops_listening()
    {
        await Start(new WebSocketTransportServer(), NonEphemeral());

        var (first, firstHandle) = await Connect();
        var (second, secondHandle) = await Connect();

        using (first)
        using (second)
        {
            var answering = Task.WhenAll(AnswerClose(first), AnswerClose(second));

            await _server.Stop().WaitAsync(Patience, Cancelled);

            Assert.True(_closes.Reader.TryRead(out var one));
            Assert.True(_closes.Reader.TryRead(out var other));
            // each answered 1001 with 1001, going away: not a clean close
            Assert.Equal(
                new HashSet<(bool, string)> { (false, firstHandle), (false, secondHandle) },
                new HashSet<(bool, string)> { one, other });
            Assert.Empty(_server.ConnectionHandles);
            Assert.Empty(_server.Clients);
            Assert.Equal(ReadyState.Closed, _server.ReadyState);
            Assert.Equal([WebSocketCloseStatus.EndpointUnavailable, WebSocketCloseStatus.EndpointUnavailable], await answering.WaitAsync(Patience, Cancelled));
            await AssertRefused(_port);
        }
    }

    [Fact]
    public async Task Shares_a_stop_already_in_progress()
    {
        var (client, _) = await Connect();

        using (client)
        {
            var first = _server.Stop();
            var second = _server.Stop();

            Assert.Same(first, second);
            Assert.Equal(ReadyState.Closing, _server.ReadyState);

            // ! its peer answers only now: an answer before could end the first stop ahead of the second
            var answering = AnswerClose(client);

            await first.WaitAsync(Patience, Cancelled);
            await answering.WaitAsync(Patience, Cancelled);
            Assert.Equal(ReadyState.Closed, _server.ReadyState);
        }
    }

    [Fact]
    public async Task A_stop_reentered_from_a_close_listener_shares_the_stop_in_progress()
    {
        var reentered = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);

        _server.Close += (_, _) =>
        {
            reentered.TrySetResult(_server.Stop());
        };

        var (client, _) = await Connect();

        using (client)
        {
            var answering = AnswerClose(client);
            var stopping = _server.Stop();

            Assert.Same(stopping, await reentered.Task.WaitAsync(Patience, Cancelled));
            await stopping.WaitAsync(Patience, Cancelled);
            await answering.WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task A_stop_that_throws_still_ends_closed()
    {
        await using var server = new WebSocketTransportServer();

        server.Stopped += () =>
        {
            throw new IOException("stop failed");
        };

        var port = (await server.Start(NonEphemeral())).Port;

        Assert.Equal("stop failed", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return server.Stop().WaitAsync(Patience, Cancelled);
        })).Message);
        Assert.Equal(ReadyState.Closed, server.ReadyState);
        await AssertRefused(port);
    }

    // a heartbeat refused is the durations' file's to play
    [Fact]
    public async Task Pings_nothing_with_a_heartbeat_of_infinity()
    {
        var heartbeat = TimeSpan.FromMilliseconds(200);
        foreach (var isPinging in new[] { true, false })
        {
            var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
            await Start(new WebSocketTransportServerOptions
            {
                Heartbeat = isPinging ? heartbeat : Timeout.InfiniteTimeSpan,
                Platform = clock,
            });
            var (peer, stream, handle) = await Raw();
            using (peer)
            {
                if (isPinging)
                {
                    await clock.UntilArmed(heartbeat, Patience);
                    await clock.Advance(heartbeat);
                    Assert.Equal(0x9, (await FrameFrom(stream))?.Opcode);
                }
                else
                {
                    var reading = FrameFrom(stream);
                    await clock.Advance(heartbeat * 10);
                    Assert.False(reading.IsCompleted);
                    Assert.Equal([handle], _server.ConnectionHandles);
                }
            }
        }
    }

    [Fact]
    public async Task Refuses_a_close_timeout_past_the_longest_timer_and_runs_on_the_clock_it_is_given()
    {
        var time = new FakeTimeProvider();
        await using var given = new WebSocketTransportServer(new WebSocketTransportServerOptions { Clock = time });
        await using var none = new WebSocketTransportServer();

        Assert.Equal((time, TimeProvider.System), (given.Clock, none.Clock));

        // 2³¹ ms, one past what JavaScript's timers hold
        foreach (var closeTimeout in new[] { TimeSpan.FromMilliseconds(-2), Clocks.LongestTimer + TimeSpan.FromMilliseconds(1) })
        {
            Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return new WebSocketTransportServer(new WebSocketTransportServerOptions { CloseTimeout = closeTimeout });
            });
        }
    }

    [Fact]
    public async Task Meets_a_connection_already_registered_and_can_send_to_it()
    {
        var seen = new TaskCompletionSource<(bool IsRegistered, Task Sent)>(TaskCreationOptions.RunContinuationsAsynchronously);

        _server.Connection += (connectionHandle) =>
        {
            seen.TrySetResult((_server.ConnectionHandles.Contains(connectionHandle), _server.Send(new TransportMessage("hi"u8.ToArray(), false), connectionHandle)));
        };

        var (client, _) = await Connect();

        using (client)
        {
            var (isRegistered, sent) = await seen.Task.WaitAsync(Patience, Cancelled);

            Assert.True(isRegistered);
            await sent.WaitAsync(Patience, Cancelled);
            Assert.Equal("hi"u8.ToArray(), (await ReceiveOf(client)).Bytes);
        }
    }

    [Fact]
    public async Task Closes_one_connection_which_is_gone_once_it_resolves()
    {
        var (client, connectionHandle) = await Connect();

        using (client)
        using (var gate = new ManualResetEventSlim())
        {
            var heard = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            // a close listener that takes its time: the TypeScript side's close resolves once the
            // server's own close listeners ran, so this one must wait for it
            _server.Close += (_, _) =>
            {
                heard.TrySetResult();
                gate.Wait(Patience, Cancelled);
            };

            var answering = AnswerClose(client);
            var closing = _server.CloseConnection(connectionHandle);

            await heard.Task.WaitAsync(Patience, Cancelled);

            // the listener holds its gate: the close cannot have resolved before it is let go
            Assert.False(closing.IsCompleted);
            gate.Set();
            Assert.True(await closing.WaitAsync(Patience, Cancelled));
            Assert.Empty(_server.ConnectionHandles);
            Assert.Empty(_server.Clients);
            Assert.Equal((true, connectionHandle), await Next(_closes));
            Assert.Equal(WebSocketCloseStatus.NormalClosure, await answering.WaitAsync(Patience, Cancelled));
        }
    }

    [Fact]
    public async Task Raises_an_error_with_the_handle_then_that_connection_s_close_on_a_protocol_error()
    {
        var events = new ConcurrentQueue<(string Name, string? ConnectionHandle)>();
        var closed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Exception? error = null;

        _server.Error += (reason, connectionHandle) =>
        {
            error = reason;
            events.Enqueue(("error", connectionHandle));
        };
        _server.Close += (wasClean, connectionHandle) =>
        {
            events.Enqueue((wasClean ? "clean close" : "close", connectionHandle));
            closed.TrySetResult();
        };

        var (client, connectionHandle) = await Connect();

        using (client)
        {
            // a text frame that is not UTF-8
            await client.SendAsync(new byte[] { 0xFF, 0xFE }, WebSocketMessageType.Text, true, Cancelled);
            await Next(_closes);
            // ! the fixture's close listener runs before this one: wait for this one's, not the fixture's
            await closed.Task.WaitAsync(Patience, Cancelled);

            Assert.Equal([("error", connectionHandle), ("close", connectionHandle)], events);
            Assert.Equal(WebSocketError.Faulted, Assert.IsType<WebSocketException>(error).WebSocketErrorCode);
        }
    }

    // RFC 6455 §8.1: .NET fails a text message that is no UTF-8 with 1007, whole or at the first
    // fragment that breaks it, where `ws` waits for its last, and a close whose reason is no UTF-8
    // with 1002, where `ws` and the Rust side send 1007; rows of docs/support.md
    [Fact]
    public async Task Closes_with_1007_a_text_message_that_is_no_UTF_8_whole_or_at_the_first_fragment_that_breaks_it_and_with_1002_a_close_whose_reason_is_no_UTF_8()
    {
        await Start(new WebSocketTransportServerOptions { Heartbeat = Timeout.InfiniteTimeSpan, CloseTimeout = TimeSpan.FromMilliseconds(100) });

        var codes = new List<int>();

        // a text message whole; its first fragment, no FIN, then a ping, which no pong answers before
        // the close; a close whose reason is no UTF-8
        var sent = new[]
        {
            FrameOf((0x81, [0xFF, 0xFE])),
            FrameOf((0x01, [0xFF])).Concat(FrameOf((0x89, []))).ToArray(),
            FrameOf((0x88, [0x03, 0xE8, 0xFF, 0xFE])),
        };

        foreach (var frames in sent)
        {
            var (tcp, stream, connectionHandle) = await Raw();

            using (tcp)
            {
                await stream.WriteAsync(frames, Cancelled);
                codes.Add(await FirstCloseCodeOf(stream));

                // * its close answered, the connection is told unclean, and nothing of it handed on
                await stream.WriteAsync(FrameOf((0x88, [0x03, 0xE8])), Cancelled);
                Assert.Equal((false, connectionHandle), await Next(_closes));
                Assert.True(_messages.Reader.Count == 0);
            }
        }

        Assert.Equal([1007, 1007, 1002], codes);
    }

    [Fact]
    public async Task Tells_a_peer_that_drops_without_its_closing_handshake_by_its_unclean_close_alone_no_error()
    {
        var errors = new ConcurrentQueue<(Exception Reason, string? ConnectionHandle)>();

        _server.Error += (reason, connectionHandle) =>
        {
            errors.Enqueue((reason, connectionHandle));
        };

        // its socket ended with no close frame, then reset
        var drops = new Func<Task<string>>[]
        {
            async () =>
            {
                var (client, connectionHandle) = await Connect();

                using (client)
                {
                    client.Abort();
                }

                return connectionHandle;
            },
            async () =>
            {
                var (tcp, status) = await Upgraded(UpgradeRequest());
                var connectionHandle = await Next(_connections);

                using (tcp)
                {
                    Assert.Equal(101, status);
                    // a linger of 0: its close an abort, a reset sent rather than a FIN (RFC 9293 §3.10.5)
                    tcp.Client.LingerState = new LingerOption(true, 0);
                }

                return connectionHandle;
            },
        };

        foreach (var drop in drops)
        {
            var connectionHandle = await drop();

            // ! an error, were one told, comes before its close: the read's catch runs before its finally
            Assert.Equal((false, connectionHandle), await Next(_closes));
        }

        // and it keeps serving
        var (next, nextHandle) = await Connect();

        using (next)
        {
            await next.SendAsync("ping"u8.ToArray(), WebSocketMessageType.Text, true, Cancelled);

            var (message, messageHandle) = await Next(_messages);

            Assert.Equal(("ping", nextHandle), (Encoding.UTF8.GetString(message.Bytes.Span), messageHandle));
            Assert.True(_closes.Reader.Count == 0);
            Assert.Empty(errors);
        }
    }

    // docs/support.md, "A WebSocket server's close"
    [Fact]
    public async Task Tells_a_close_from_its_peer_with_no_status_code_as_its_platform_reads_it_clean_on_NET_which_reads_it_as_1000_unclean_on_ws_which_reads_1005()
    {
        var (tcp, status) = await Upgraded(UpgradeRequest());
        var connectionHandle = await Next(_connections);

        using (tcp)
        {
            Assert.Equal(101, status);
            // a close frame with no body, masked as a client's is (RFC 6455 §5.2, §5.5.1)
            await tcp.GetStream().WriteAsync(new byte[] { 0x88, 0x80, 0x01, 0x02, 0x03, 0x04 }, Cancelled);

            Assert.Equal((true, connectionHandle), await Next(_closes));
        }
    }

    [Fact]
    public async Task Raises_connection_before_a_frame_that_arrived_with_the_upgrade_request()
    {
        var events = new ConcurrentQueue<string>();
        var heard = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        _server.Connection += (_) =>
        {
            events.Enqueue("connection");
        };
        _server.Message += (message, _) =>
        {
            events.Enqueue($"message:{Encoding.UTF8.GetString(message.Bytes.Span)}");
            heard.TrySetResult();
        };

        using var tcp = await OpenTcp();

        await tcp.GetStream().WriteAsync((byte[])[.. UpgradeRequest(), .. TextFrame("early")], Cancelled);

        // its own listener's, not the one before it, whose turn may come first
        await heard.Task.WaitAsync(Patience, Cancelled);

        Assert.Equal(["connection", "message:early"], events);
    }

    [Fact]
    public async Task Stops_within_its_close_timeout_on_a_peer_that_never_finished_its_HTTP_request()
    {
        await Start(new WebSocketTransportServerOptions { CloseTimeout = TimeSpan.FromMilliseconds(200) });

        using var tcp = await OpenTcp();

        await tcp.GetStream().WriteAsync("GET / HTTP/1.1\r\nHost: x\r\n"u8.ToArray(), Cancelled);
        // long enough for Kestrel to start reading it, which is what keeps the connection busy
        await Task.Delay(100, Cancelled);

        var watch = Stopwatch.StartNew();

        await _server.Stop().WaitAsync(Patience, Cancelled);

        // Kestrel waits on a request it began to read, until the close timeout; the TypeScript side
        // waits on no peer that never upgraded
        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(1), $"{watch.Elapsed}");
    }

    [Fact(Skip = SamePort.Reason, SkipUnless = nameof(OpensTwoSocketsFromOnePort))]
    public async Task Names_each_connection_by_its_peer_s_port_and_the_rank_it_came_at_two_sockets_from_one_address_and_port_among_them_and_gives_no_handle_twice()
    {
        foreach (var wasClean in new[] { true, false })
        {
            await ListenEverywhere();

            // the previous iteration's remaining peer ends before the next server starts
            while (_closes.Reader.TryRead(out _))
            {
            }

            // two sockets from one address and port, to two addresses of the server, then a third from
            // it once the first is closed
            var (first, port) = await SamePort.Connect(new IPEndPoint(IPAddress.Loopback, _port), 0);
            var firstHandle = await Next(_connections);
            var (second, _) = await SamePort.Connect(new IPEndPoint(IPAddress.Parse("127.0.0.2"), _port), port);
            var secondHandle = await Next(_connections);

            using (first)
            using (second)
            {
                Assert.Equal(
                    (port, port),
                    (_server.Clients[0].Port, _server.Clients[1].Port));
                Assert.Equal([firstHandle, secondHandle], HandlesOf(_server.Clients));
                Assert.Equal(2, _server.Gauges().Counts["connections"]);

                if (wasClean)
                {
                    await first.CloseAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled).WaitAsync(Patience, Cancelled);
                }
                else
                {
                    first.Abort();
                }

                Assert.Equal((wasClean, firstHandle), await Next(_closes));

                var (third, _) = await SamePort.Connect(new IPEndPoint(IPAddress.Parse("127.0.0.3"), _port), port);
                var thirdHandle = await Next(_connections);

                using (third)
                {
                    var ordinal = OrdinalOf(firstHandle);

                    Assert.Equal(1, ordinal);

                    Assert.Equal(
                        [
                            $"type=WS;ip=127.0.0.1;port={port};ordinal={ordinal}",
                            $"type=WS;ip=127.0.0.1;port={port};ordinal={ordinal + 1}",
                            $"type=WS;ip=127.0.0.1;port={port};ordinal={ordinal + 2}",
                        ],
                        new[] { firstHandle, secondHandle, thirdHandle });
                    Assert.Equal([secondHandle, thirdHandle], HandlesOf(_server.Clients));
                    Assert.False(await _server.CloseConnection(firstHandle).WaitAsync(Patience, Cancelled));

                    var answering = AnswerClose(second);

                    Assert.True(await _server.CloseConnection(secondHandle).WaitAsync(Patience, Cancelled));
                    Assert.Equal(WebSocketCloseStatus.NormalClosure, await answering.WaitAsync(Patience, Cancelled));
                    Assert.Equal((true, secondHandle), await Next(_closes));
                    Assert.Equal(WebSocketState.Open, third.State);
                    Assert.Equal([thirdHandle], _server.ConnectionHandles);
                }
            }
        }
    }

    [Fact(Skip = SamePort.Reason, SkipUnless = nameof(OpensTwoSocketsFromOnePort))]
    public async Task Closes_each_of_two_sockets_from_one_address_and_port_on_its_own_each_its_own_close_told()
    {
        // its peer's close, clean, or its socket gone, unclean
        static async Task End(ClientWebSocket peer, bool wasClean)
        {
            if (wasClean)
            {
                await peer.CloseAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled).WaitAsync(Patience, Cancelled);
            }
            else
            {
                peer.Abort();
            }
        }

        // what its gauges count once the address's place a connection held is given back, as its
        // request ends, after its close is told
        async Task<string> CountsOnceHeldBy(int connections)
        {
            await Until(() =>
            {
                return _server.Gauges().Counts["largestAddressConnections"] == connections;
            });

            return CountsOf(_server);
        }

        await ListenEverywhere();

        // each ending in turn
        foreach (var wasClean in new[] { true, false })
        {
            var (older, port) = await SamePort.Connect(new IPEndPoint(IPAddress.Loopback, _port), 0);
            var olderHandle = await Next(_connections);
            var (newer, _) = await SamePort.Connect(new IPEndPoint(IPAddress.Parse("127.0.0.2"), _port), port);
            var newerHandle = await Next(_connections);

            using (older)
            using (newer)
            {
                Assert.NotEqual(olderHandle, newerHandle);
                await End(older, wasClean);

                Assert.Equal((wasClean, olderHandle), await Next(_closes));
                Assert.Equal(
                    (wasClean, "connections=1; largestAddressConnections=1; largestUnsentBytes=0; messageBytes=0; unsentBytes=0"),
                    (wasClean, await CountsOnceHeldBy(1)));

                // the newer stands, and is sent to
                await _server.Send(new TransportMessage(new byte[] { 1 }, false), newerHandle).WaitAsync(Patience, Cancelled);

                Assert.Equal(new byte[] { 1 }, (await ReceiveOf(newer)).Bytes);
                Assert.Equal([newerHandle], _server.ConnectionHandles);

                await End(newer, wasClean);

                Assert.Equal((wasClean, newerHandle), await Next(_closes));
                Assert.Empty(_server.ConnectionHandles);
                Assert.Equal(
                    (wasClean, "connections=0; largestAddressConnections=0; largestUnsentBytes=0; messageBytes=0; unsentBytes=0"),
                    (wasClean, await CountsOnceHeldBy(0)));
                Assert.True(_closes.Reader.Count == 0);
            }
        }
    }

    [Fact]
    public async Task Names_a_client_that_comes_over_IPv4_to_a_dual_stack_listener_by_its_IPv4_address()
    {
        await _server.Stop();
        _server = new WebSocketTransportServer();
        await Listen(new TransportServerStartOptions { Address = "::", FindOpenPort = true });

        var (client, connectionHandle) = await Connect();

        using (client)
        {
            Assert.Matches(@"^type=WS;ip=127\.0\.0\.1;port=\d+;ordinal=1$", connectionHandle);

            var peer = Assert.Single(_server.Clients);

            Assert.Equal(("127.0.0.1", connectionHandle), (peer.Address, peer.ConnectionHandle));
        }
    }

    // spec 15.12
    [Fact]
    public async Task Takes_a_client_s_address_from_X_Forwarded_For_only_from_a_proxy_it_names_and_names_its_connection_by_it()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"], TrustedProxies = ["127.0.0.1"] });

        var sockets = new List<TcpClient>();

        // an upgrade from an address of the loopback's, its X-Forwarded-For given, taken: the handle
        // its connection is named by, beside the socket's own port, which the server sees as its peer's
        async Task<(string ConnectionHandle, int Port)> DrawOf(string forwarded, IPAddress from)
        {
            var tcp = new TcpClient(new IPEndPoint(from, 0));

            sockets.Add(tcp);
            await tcp.ConnectAsync(IPAddress.Loopback, _port, Cancelled);
            await tcp.GetStream().WriteAsync(HandshakeOf("GET / HTTP/1.1", $"X-Forwarded-For: {forwarded}"), Cancelled);
            await ReadHead(tcp.GetStream());

            return (await Next(_connections), ((IPEndPoint)tcp.Client.LocalEndPoint!).Port);
        }

        try
        {
            var walked = await DrawOf("203.0.113.9, 198.51.100.7", IPAddress.Loopback);
            // what is no address is not taken, nor what only a lenient parse reads as one
            var noAddress = await DrawOf("evil;ordinal=1", IPAddress.Loopback);
            var lenient = await DrawOf("1", IPAddress.Loopback);
            // an IPv6 address as RFC 7239 writes a node, its port dropped, held as RFC 5952 writes it
            var bracketed = await DrawOf("[2001:DB8::1]:443", IPAddress.Loopback);
            // nor what a peer it does not name forwards: one of another address of the loopback's
            var foreign = await DrawOf("192.0.2.1", IPAddress.Parse("127.0.0.2"));
            var ordinal = OrdinalOf(walked.ConnectionHandle);

            Assert.Equal(
                [
                    $"type=WS;ip=198.51.100.7;port={walked.Port};ordinal={ordinal}",
                    $"type=WS;ip=127.0.0.1;port={noAddress.Port};ordinal={ordinal + 1}",
                    $"type=WS;ip=127.0.0.1;port={lenient.Port};ordinal={ordinal + 2}",
                    $"type=WS;ip=2001:db8::1;port={bracketed.Port};ordinal={ordinal + 3}",
                    $"type=WS;ip=127.0.0.2;port={foreign.Port};ordinal={ordinal + 4}",
                ],
                new[] { walked.ConnectionHandle, noAddress.ConnectionHandle, lenient.ConnectionHandle, bracketed.ConnectionHandle, foreign.ConnectionHandle });
            Assert.Equal(
                [("198.51.100.7", walked.Port), ("127.0.0.1", noAddress.Port), ("127.0.0.1", lenient.Port), ("2001:db8::1", bracketed.Port), ("127.0.0.2", foreign.Port)],
                _server.Clients.Select((client) =>
                {
                    return (client.Address, client.Port);
                }));

            // and a refusal tells the client's address so read, its field's lines joined, beside the
            // socket's port; what is no address ends the walk at the proxy that wrote it
            var upgrade = $"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {Key}\r\nSec-WebSocket-Version: 13\r\n";
            var lines = await RefusalOf($"GET / HTTP/1.1\r\nHost: rebind.example\r\n{upgrade}X-Forwarded-For: 203.0.113.9\r\nX-Forwarded-For: 198.51.100.7\r\n\r\n");
            var unknown = await RefusalOf($"GET / HTTP/1.1\r\nHost: rebind.example\r\n{upgrade}X-Forwarded-For: unknown\r\n\r\n");

            await Until(() =>
            {
                return _refusals.Count == 2;
            });

            Assert.Equal(
                [
                    new TransportServerRefusal { Address = "198.51.100.7", Authority = "rebind.example", Port = lines.Port, Reason = WebSocketRefusals.Host, Status = 403 },
                    new TransportServerRefusal { Address = "127.0.0.1", Authority = "rebind.example", Port = unknown.Port, Reason = WebSocketRefusals.Host, Status = 403 },
                ],
                _refusals);
        }
        finally
        {
            foreach (var socket in sockets)
            {
                socket.Dispose();
            }
        }
    }

    [Fact]
    public async Task Answers_once_a_ping_it_reads_between_its_close_and_its_peer_s()
    {
        await Start(new WebSocketTransportServerOptions { CloseTimeout = TimeSpan.FromSeconds(2), Heartbeat = Timeout.InfiniteTimeSpan });
        var (peer, stream, handle) = await Raw();
        using (peer)
        {
            var closing = _server.CloseConnection(handle);
            Assert.Equal(0x8, (await FrameFrom(stream))?.Opcode);
            await stream.WriteAsync(FrameOf((0x89, "bead"u8.ToArray())), Cancelled);
            var pong = await FrameFrom(stream);
            Assert.NotNull(pong);
            Assert.Equal(0xA, pong.Value.Opcode);
            Assert.Equal("bead"u8.ToArray(), pong.Value.Payload);
            await stream.WriteAsync(FrameOf((0x88, new byte[] { 0x03, 0xe8 })), Cancelled);
            Assert.Null(await FrameFrom(stream));
            Assert.True(await closing.WaitAsync(Patience, Cancelled));
        }
    }

    [Fact]
    public async Task Ends_its_answer_to_its_peer_s_close_at_its_close_timeout_its_peer_reading_nothing_the_close_told_as_the_peer_said()
    {
        await Start(new WebSocketTransportServerOptions
        {
            Heartbeat = Timeout.InfiniteTimeSpan,
            CloseTimeout = TimeSpan.FromSeconds(1),
            MaximumUnsentBytes = 67_108_864,
            MinimumSendBytesPerSecond = 0,
        });

        var told = Told();
        var (tcp, _) = await Upgraded(UpgradeRequest());
        using (tcp)
        {
            var connectionHandle = await Next(_connections);
            QueueMessages(connectionHandle);
            await tcp.GetStream().WriteAsync(FrameOf((0x88, new byte[] { 0x03, 0xe8 })), Cancelled);
            Assert.Equal((true, connectionHandle), await Next(_closes, TimeSpan.FromSeconds(5)));
            Assert.Equal([("clean close", connectionHandle)], NamesOf(told));
        }
    }

    private void QueueMessages(string connectionHandle)
    {
        var message = new TransportMessage(new byte[65_536], false);
        for (var index = 0; index < 480; index += 1)
        {
            _ = _server.Send(message, connectionHandle);
        }
    }

    [Fact]
    public async Task Ends_a_connection_whose_drop_throws_at_the_close_timeout_of_its_answer_to_its_peer_s_close_telling_what_it_threw_once_and_its_close_unclean()
    {
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await Start(new WebSocketTransportServer(new WebSocketTransportServerOptions
        {
            Heartbeat = Timeout.InfiniteTimeSpan,
            CloseTimeout = TimeSpan.FromMilliseconds(200),
            MaximumUnsentBytes = 67_108_864,
            MinimumSendBytesPerSecond = 0,
        })
        {
            Accepted = (socket, connectionHandle) =>
            {
                return (new StubbornWebSocket(socket) { HeldCloseOutput = held.Task, RefusesAbort = true }, connectionHandle);
            },
        });

        var told = Told();
        var (tcp, _) = await Upgraded(UpgradeRequest());
        using (tcp)
        {
            var connectionHandle = await Next(_connections);
            try
            {
                await tcp.GetStream().WriteAsync(FrameOf((0x88, new byte[] { 0x03, 0xe8 })), Cancelled);
                Assert.Equal((false, connectionHandle), await Next(_closes, TimeSpan.FromSeconds(5)));
                Assert.Equal([("error", connectionHandle), ("close", connectionHandle)], NamesOf(told));
                Assert.Equal("abort refused", told.First().Reason?.Message);
            }
            finally
            {
                held.TrySetResult();
            }
        }
    }

    [Fact]
    public async Task Drops_a_connection_whose_close_throws_and_still_resolves_its_close_to_true()
    {
        StubbornWebSocket? stubborn = null;

        await Start(new WebSocketTransportServer(new WebSocketTransportServerOptions { CloseTimeout = TimeSpan.FromMilliseconds(200) })
        {
            Accepted = (socket, connectionHandle) =>
            {
                stubborn = new StubbornWebSocket(socket);

                return (stubborn, connectionHandle);
            },
        });

        var told = Told();
        var (client, connectionHandle) = await Connect();

        using (client)
        {
            // the close never went out, so nothing answers it: the socket is dropped at the close timeout
            Assert.True(await _server.CloseConnection(connectionHandle).WaitAsync(TimeSpan.FromSeconds(2), Cancelled));
            Assert.Equal(WebSocketState.Aborted, stubborn?.State);
            Assert.Empty(_server.ConnectionHandles);
            Assert.Empty(_server.Clients);
            Assert.Equal((false, connectionHandle), await Next(_closes));
            // a close that cannot go out is its peer's I/O, which no error tells (spec 15.1); an error
            // would be told before the close just heard
            Assert.DoesNotContain(told, (each) =>
            {
                return each.Name == "error";
            });
        }
    }

    [Fact]
    public async Task Ends_a_connection_whose_drop_throws_at_its_close_timeout_telling_what_it_threw_once_and_its_close_at_a_close_and_at_a_stop()
    {
        var stubborn = new ConcurrentQueue<StubbornWebSocket>();

        await Start(new WebSocketTransportServer(new WebSocketTransportServerOptions { CloseTimeout = TimeSpan.FromMilliseconds(200) })
        {
            Accepted = (socket, connectionHandle) =>
            {
                var refusing = new StubbornWebSocket(socket) { Closes = true, RefusesAbort = true };

                stubborn.Enqueue(refusing);

                return (refusing, connectionHandle);
            },
        });

        var told = Told();
        // neither peer reads, so neither answers its close
        var (closed, closedHandle) = await Connect();
        var (stopped, stoppedHandle) = await Connect();

        using (closed)
        using (stopped)
        {
            Assert.True(await _server.CloseConnection(closedHandle).WaitAsync(Patience, Cancelled));
            await _server.Stop().WaitAsync(Patience, Cancelled);

            Assert.Empty(_server.ConnectionHandles);
            Assert.Empty(_server.Clients);
            Assert.Equal(
                [("error", "abort refused", closedHandle), ("close", null, closedHandle), ("error", "abort refused", stoppedHandle), ("close", null, stoppedHandle)],
                told.Select((each) =>
                {
                    return (each.Name, each.Reason?.Message, each.ConnectionHandle);
                }));
            Assert.All(stubborn, (socket) =>
            {
                Assert.Equal(WebSocketState.Aborted, socket.State);
            });
        }
    }

    [Fact]
    public async Task Pings_each_connection_silent_for_its_heartbeat_with_data_of_its_own_keeps_one_that_echoes_it_and_drops_one_that_left_it_unanswered()
    {
        // a beat of a second: the peer that answers has that long for its pong, which a loaded runner
        // may take more than half a second to send
        await Start(new WebSocketTransportServerOptions { Heartbeat = TimeSpan.FromSeconds(1) });

        // the first reads nothing, so it answers no ping; the second, always reading, answers each
        var told = Told();
        var (silent, silentStream, silentHandle) = await Raw();
        var (answering, answeringHandle) = await Connect();
        await using var transport = new WebSocketTransportClient();
        await transport.Connect(new WebSocketTransportClientConnectOptions { Host = "127.0.0.1", Port = _port, CancellationToken = Cancelled });
        var transportHandle = await Next(_connections);

        using (silent)
        using (answering)
        {
            var reading = answering.ReceiveAsync(new byte[16], Cancelled);

            var ping = await FrameFrom(silentStream);
            Assert.Equal(0x9, ping?.Opcode);
            Assert.Equal([0, 0, 0, 0, 0, 0, 0, 1], ping!.Value.Payload);

            Assert.Equal((false, silentHandle), await Next(_closes, Patience));
            // a few beats more, and the one that answers is still there
            await Task.Delay(3_000, Cancelled);

            Assert.Equal(new[] { answeringHandle, transportHandle }.Order(StringComparer.Ordinal), _server.ConnectionHandles.Order(StringComparer.Ordinal));
            Assert.Equal(ReadyState.Open, transport.ReadyState);
            Assert.True(_closes.Reader.Count == 0);
            Assert.False(reading.IsCompleted);
            // a peer the heartbeat dropped, gone without a word, is no error on its connection
            Assert.Equal([("close", silentHandle)], NamesOf(told));
        }
    }

    // the next frame the server sends on `stream`, its opcode and its payload, unmasked as a
    // server's is; none once its socket ended or was reset
    private static async Task<(int Opcode, byte[] Payload)?> FrameFrom(Stream stream)
    {
        try
        {
            var head = new byte[2];

            await stream.ReadExactlyAsync(head, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

            var length = (long)(head[1] & 0x7F);

            if (length >= 126)
            {
                var extended = new byte[length == 126 ? 2 : 8];

                await stream.ReadExactlyAsync(extended, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
                length = extended.Aggregate(0L, (sum, octet) =>
                {
                    return (sum << 8) | octet;
                });
            }

            var payload = new byte[length];

            await stream.ReadExactlyAsync(payload, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

            return (head[0] & 0x0F, payload);
        }
        catch (Exception reason) when (reason is EndOfStreamException or IOException)
        {
            return null;
        }
    }

    // a masked pong carrying `payload`, as a client sends one
    private static byte[] PongOf(byte[] payload)
    {
        return FrameOf((0x8A, payload));
    }

    // spec 15.3 and 15.12
    [Fact]
    public async Task Drops_a_connection_it_pauses_past_twice_its_heartbeat_by_its_own_heartbeat_its_peer_answering_every_ping()
    {
        await Start(new WebSocketTransportServerOptions { Heartbeat = TimeSpan.FromMilliseconds(200) });

        var (tcp, _) = await Upgraded(UpgradeRequest());
        var connectionHandle = await Next(_connections);

        // * paused within the hand of a message, as a router at its bound pauses: it reads nothing
        // more of its peer, the echo of its ping among it
        _server.Message += (_, handle) =>
        {
            _server.Pause(handle);
        };

        using (tcp)
        {
            var stream = tcp.GetStream();

            await stream.WriteAsync(FrameOf((0x82, [1])), Cancelled);

            var ping = await FrameFrom(stream);

            Assert.Equal(0x9, ping?.Opcode);
            await stream.WriteAsync(PongOf(ping!.Value.Payload), Cancelled);
            Assert.Null(await FrameFrom(stream));

            // told closed, unclean, while still paused
            Assert.Equal((false, connectionHandle), await Next(_closes));
        }
    }

    // spec 15.3 and 15.12
    [Fact]
    public async Task Drops_a_connection_it_pauses_between_messages_past_twice_its_heartbeat_by_its_own_heartbeat_its_peer_answering_every_ping()
    {
        await Start(new WebSocketTransportServerOptions { Heartbeat = TimeSpan.FromMilliseconds(200) });

        var (tcp, _) = await Upgraded(UpgradeRequest());
        var connectionHandle = await Next(_connections);

        using (tcp)
        {
            var stream = tcp.GetStream();
            var frame = await FrameFrom(stream);

            // * paused once it pinged, outside the hand of a message, as a router pauses on another
            // connection's turn: its read already waits on its peer, and reads nothing more of it
            _server.Pause(connectionHandle);

            for (var pings = 0; frame is { Opcode: 0x9 } ping && pings < 20; pings += 1)
            {
                await stream.WriteAsync(PongOf(ping.Payload), Cancelled);
                frame = await FrameFrom(stream);
            }

            Assert.Null(frame);

            // told closed, unclean, while still paused
            Assert.Equal((false, connectionHandle), await Next(_closes));
        }
    }

    // spec 15.3 and 15.12: a paused connection reads nothing of its socket, whose end it meets at
    // once all the same
    [Fact]
    public async Task Tells_the_close_of_a_connection_it_pauses_at_once_when_its_peer_ends_it_by_a_FIN_or_a_reset()
    {
        // * no heartbeat, never resumed: its socket's end alone tells its close
        await Start(new WebSocketTransportServerOptions { Heartbeat = Timeout.InfiniteTimeSpan });

        foreach (var isReset in new[] { false, true })
        {
            var (tcp, _) = await Upgraded(UpgradeRequest());
            var connectionHandle = await Next(_connections);

            using (tcp)
            {
                _server.Pause(connectionHandle);
                await Task.Delay(50, Cancelled);

                if (isReset)
                {
                    // a linger of 0: its close an abort, a reset sent rather than a FIN (RFC 9293 §3.10.5)
                    tcp.Client.LingerState = new LingerOption(true, 0);
                    tcp.Client.Close();
                }
                else
                {
                    tcp.Client.Shutdown(SocketShutdown.Send);
                }

                Assert.Equal((false, connectionHandle), await Next(_closes));
            }
        }
    }

    // spec 15.1 and 15.12: its socket's end, which ends a paused connection at once, drops
    // nothing of one not paused
    [Fact]
    public async Task Delivers_each_of_300_messages_its_peer_sends_in_one_write_with_its_close_and_its_end_then_tells_its_close_clean()
    {
        await Start(new WebSocketTransportServerOptions());

        var (tcp, _) = await Upgraded(UpgradeRequest());
        var connectionHandle = await Next(_connections);
        var bytes = new List<byte>();

        for (var index = 0; index < 300; index += 1)
        {
            bytes.AddRange(FrameOf((0x82, [(byte)(index >> 8), (byte)index])));
        }

        bytes.AddRange(FrameOf((0x88, [0x03, 0xE8])));

        using (tcp)
        {
            await tcp.GetStream().WriteAsync(bytes.ToArray(), Cancelled);
            tcp.Client.Shutdown(SocketShutdown.Send);
            Assert.Equal((true, connectionHandle), await Next(_closes));
        }

        for (var index = 0; index < 300; index += 1)
        {
            var (message, _) = await Next(_messages);

            Assert.Equal([(byte)(index >> 8), (byte)index], message.Bytes.ToArray());
        }
    }

    // spec 15.3
    [Fact]
    public async Task Takes_only_the_pong_that_echoes_its_ping_8_bytes_of_a_count_from_1_never_an_empty_one_another_s_or_an_earlier_ping_s()
    {
        await Start(new WebSocketTransportServerOptions { Heartbeat = TimeSpan.FromMilliseconds(200) });

        var (tcp, _) = await Upgraded(UpgradeRequest());
        var connectionHandle = await Next(_connections);
        byte[] first = [0, 0, 0, 0, 0, 0, 0, 1];

        using (tcp)
        {
            var stream = tcp.GetStream();
            var ping = await FrameFrom(stream);

            Assert.Equal(0x9, ping?.Opcode);
            Assert.Equal(first, ping!.Value.Payload);
            await stream.WriteAsync(PongOf(first), Cancelled);
            ping = await FrameFrom(stream);
            Assert.Equal(0x9, ping?.Opcode);
            Assert.Equal([0, 0, 0, 0, 0, 0, 0, 2], ping!.Value.Payload);
            await stream.WriteAsync(PongOf([]), Cancelled);
            await stream.WriteAsync(PongOf("other"u8.ToArray()), Cancelled);
            await stream.WriteAsync(PongOf(first), Cancelled);
            Assert.Null(await FrameFrom(stream));
            Assert.Equal((false, connectionHandle), await Next(_closes));
        }
    }

    // spec 15.3: the ping goes behind what its socket holds alone, so the 400 messages of 64 KiB the
    // transport holds pass what any loopback's buffers hold
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Pings_ahead_of_what_it_holds_unsent_so_a_silent_reader_behind_a_backlog_reads_the_ping_before_the_backlog_s_end_and_is_kept(bool isSecured)
    {
        var heartbeat = TimeSpan.FromSeconds(1);
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        await Start(new WebSocketTransportServerOptions { Heartbeat = heartbeat, MaximumUnsentBytes = 67_108_864, MinimumSendBytesPerSecond = 0, Platform = clock });

        await using var front = isSecured ? TlsFront.Start(_port, new TlsFrontOptions { IsRequiring = false, Protocol = SslProtocols.Tls12 }) : null;
        var tcp = new TcpClient();
        using (tcp)
        {
            await tcp.ConnectAsync(IPAddress.Loopback, front?.Port ?? _port, Cancelled);
            using var secured = isSecured ? new SslStream(tcp.GetStream()) : null;
            if (secured is not null)
            {
                using var authority = X509Certificate2.CreateFromPem(Pki.Read("root.pem"));
                var policy = new X509ChainPolicy { TrustMode = X509ChainTrustMode.CustomRootTrust, RevocationMode = X509RevocationMode.NoCheck };
                policy.CustomTrustStore.Add(authority);
                await secured.AuthenticateAsClientAsync(new SslClientAuthenticationOptions { TargetHost = "localhost", CertificateChainPolicy = policy, EnabledSslProtocols = SslProtocols.Tls12 }, Cancelled);
            }

            Stream stream = (Stream?)secured ?? tcp.GetStream();
            Assert.Equal(101, await UpgradeStatus(stream, UpgradeRequest()));
            var connectionHandle = await Next(_connections);
            await clock.UntilArmed(heartbeat, Patience);
            var order = new List<int>();

            // it reads nothing, and is handed the backlog
            for (var index = 0; index < 400; index += 1)
            {
                _ = _server.Send(new TransportMessage(new byte[65_536], false), connectionHandle);
            }

            await clock.Advance(heartbeat);

            while (order.Count < 401)
            {
                var frame = await FrameFrom(stream);

                Assert.NotNull(frame);
                order.Add(frame.Value.Opcode);

                if (frame.Value.Opcode == 0x9)
                {
                    await stream.WriteAsync(PongOf(frame.Value.Payload), Cancelled);
                }
                else
                {
                    Assert.Equal(0x2, frame.Value.Opcode);
                    Assert.Equal(65_536, frame.Value.Payload.Length);
                }
            }

            Assert.InRange(order.IndexOf(0x9), 0, 399);

            await stream.WriteAsync(FrameOf((0x82, new byte[] { 1 })), Cancelled);
            _ = await Next(_messages);
            await clock.Advance(heartbeat);
            var next = await FrameFrom(stream);

            Assert.Equal(0x9, next?.Opcode);
            Assert.Equal([0, 0, 0, 0, 0, 0, 0, 2], next!.Value.Payload);
            Assert.Equal(0, _closes.Reader.Count);
        }
    }

    [Fact]
    public async Task Keeps_a_peer_whose_echo_waits_behind_a_frame_longer_than_its_heartbeat_each_read_of_that_frame_starting_its_wait_again()
    {
        await Start(new WebSocketTransportServerOptions { Heartbeat = TimeSpan.FromMilliseconds(300) });

        var (tcp, _) = await Upgraded(UpgradeRequest());
        var connectionHandle = await Next(_connections);

        using (tcp)
        {
            var stream = tcp.GetStream();
            var ping = await FrameFrom(stream);

            Assert.Equal(0x9, ping?.Opcode);

            // a frame of 4,096 bytes in 16 parts, one every 30 ms, past its heartbeat, its echo after it
            byte[] frame = [0x82, 0x80 | 126, 0x10, 0x00, 0, 0, 0, 0, .. new byte[4_096]];
            var part = (frame.Length + 39) / 40;

            for (var at = 0; at < frame.Length; at += part)
            {
                await stream.WriteAsync(frame.AsMemory(at, Math.Min(part, frame.Length - at)), Cancelled);
                await Task.Delay(30, Cancelled);
            }

            await stream.WriteAsync(PongOf(ping!.Value.Payload), Cancelled);
            _ = await Next(_messages);
            Assert.Equal(0x9, (await FrameFrom(stream))?.Opcode);
            Assert.Contains(connectionHandle, _server.ConnectionHandles);
            Assert.Equal(0, _closes.Reader.Count);
        }
    }

    // an upgrade from behind a proxy that writes the client's address, as a socket of its own
    private static byte[] UpgradeFrom(string forwarded)
    {
        return Encoding.ASCII.GetBytes(
            $"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Forwarded-For: {forwarded}\r\n" +
            $"Sec-WebSocket-Key: {Convert.ToBase64String(RandomNumberGenerator.GetBytes(16))}\r\nSec-WebSocket-Version: 13\r\n\r\n");
    }

    // a socket upgraded, held open: the status of its answer's head, read to its blank line
    private async Task<(TcpClient Socket, int Status)> Upgraded(byte[] request)
    {
        var tcp = await OpenTcp();
        return (tcp, await UpgradeStatus(tcp.GetStream(), request));
    }

    private static async Task<int> UpgradeStatus(Stream stream, byte[] request)
    {
        var head = new StringBuilder();
        var octet = new byte[1];

        await stream.WriteAsync(request, Cancelled);

        while (!head.ToString().EndsWith("\r\n\r\n", StringComparison.Ordinal))
        {
            await stream.ReadExactlyAsync(octet, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
            head.Append((char)octet[0]);
        }

        return int.Parse(head.ToString().Split(' ')[1], CultureInfo.InvariantCulture);
    }

    [Fact]
    public async Task Bounds_its_connections_and_those_of_one_address_refusing_an_upgrade_past_them_503_busy_before_its_101_with_Retry_After_and_takes_one_once_a_connection_closes()
    {
        await Start(new WebSocketTransportServerOptions { MaximumConnections = 2, MaximumConnectionsPerAddress = 1, TrustedProxies = ["127.0.0.1"], Clock = new FakeTimeProvider(Now) });

        // one address's one place taken, then another's: the server's two
        var (first, firstStatus) = await Upgraded(UpgradeFrom("192.0.2.1"));
        var (second, secondStatus) = await Upgraded(UpgradeFrom("192.0.2.2"));

        using (second)
        {
            using (first)
            {
                Assert.Equal((101, 101), (firstStatus, secondStatus));

                // past the first address's bound, then past the server's: 503 busy, no 101
                foreach (var forwarded in new[] { "192.0.2.1", "198.51.100.7" })
                {
                    var (status, fields, body) = await AnswerOf(UpgradeFrom(forwarded));

                    Assert.Equal((503, WebSocketRefusals.Busy, "1", ""), (status, fields["bead-refusal"], fields["retry-after"], body));
                }

                Assert.Equal(
                    [(503, WebSocketRefusals.Busy, "192.0.2.1"), (503, WebSocketRefusals.Busy, "198.51.100.7")],
                    _refusals.Select((refusal) =>
                    {
                        return (refusal.Status, refusal.Reason, refusal.Address!);
                    }));
                Assert.Equal((2, 1), (_server.Gauges().Counts["connections"], _server.Gauges().Counts["largestAddressConnections"]));
            }

            // a connection gone gives its place back
            await Next(_closes);

            var (again, againStatus) = await Upgraded(UpgradeFrom("192.0.2.1"));

            using (again)
            {
                Assert.Equal(101, againStatus);
            }
        }
    }

    [Fact]
    public async Task Takes_no_more_upgrades_than_its_places_when_they_cross()
    {
        await Start(new WebSocketTransportServerOptions { MaximumConnections = 4 });

        // sixteen at once against four places
        var clients = Enumerable.Range(0, 16).Select((_) =>
        {
            return new ClientWebSocket();
        }).ToList();

        try
        {
            var outcomes = await Task.WhenAll(clients.Select(async (client) =>
            {
                try
                {
                    await client.ConnectAsync(UriOf(_port), Cancelled);

                    return true;
                }
                catch (WebSocketException)
                {
                    return false;
                }
            }));

            Assert.Equal((4, 12), (outcomes.Count((taken) =>
            {
                return taken;
            }), outcomes.Count((taken) =>
            {
                return !taken;
            })));

            // ! a client holds its 101 before the server holds its connection: the gauge is read
            // once each of the four has told its connection
            for (var told = 0; told < 4; told += 1)
            {
                Assert.StartsWith("type=WS;", await Next(_connections), StringComparison.Ordinal);
            }

            Assert.Equal(4, _server.Gauges().Counts["connections"]);
            Assert.All(_refusals, (refusal) =>
            {
                Assert.Equal((503, WebSocketRefusals.Busy), (refusal.Status, refusal.Reason));
            });
        }
        finally
        {
            foreach (var client in clients)
            {
                client.Dispose();
            }
        }
    }

    [Fact]
    public void Refuses_a_MaximumConnections_or_a_MaximumConnectionsPerAddress_that_is_not_a_whole_number_above_0()
    {
        foreach (var (name, options) in new (string, WebSocketTransportServerOptions)[]
        {
            (nameof(WebSocketTransportServerOptions.MaximumConnections), new() { MaximumConnections = 0 }),
            (nameof(WebSocketTransportServerOptions.MaximumConnections), new() { MaximumConnections = -1 }),
            (nameof(WebSocketTransportServerOptions.MaximumConnectionsPerAddress), new() { MaximumConnectionsPerAddress = 0 }),
            (nameof(WebSocketTransportServerOptions.MaximumConnectionsPerAddress), new() { MaximumConnectionsPerAddress = int.MinValue }),
        })
        {
            Assert.Equal(name, Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return new WebSocketTransportServer(options);
            }).ParamName);
        }

        // a place at once holds; and by default, 10,000 in all, 64 an address
        _ = new WebSocketTransportServer(new WebSocketTransportServerOptions { MaximumConnections = 1, MaximumConnectionsPerAddress = 1 });
        Assert.Equal((10_000, 64), (new WebSocketTransportServerOptions().MaximumConnections, new WebSocketTransportServerOptions().MaximumConnectionsPerAddress));
    }

    [Fact]
    public async Task Keeps_a_client_that_reads_through_a_burst_of_answers_to_the_calls_it_has_it_answer_each_of_chunkBytes()
    {
        await Start(new WebSocketTransportServerOptions());

        var reported = new ConcurrentQueue<Exception>();

        _server.Error += (reason, _) =>
        {
            reported.Enqueue(reason);
        };

        var (client, connectionHandle) = await Connect();

        using (client)
        {
            // the answers to as many calls as a connection has answered at once, each of a chunk, in
            // one turn: given the time their bytes take at the rate, never dropped
            var answer = new byte[LimitDefaults.ChunkBytes];
            var sending = Enumerable.Range(0, LimitDefaults.MaximumAnsweringCalls).Select((_) =>
            {
                return _server.Send(new TransportMessage(answer, false), connectionHandle);
            }).ToList();
            var buffer = new byte[LimitDefaults.ChunkBytes];

            Assert.InRange(_server.Gauges().Counts["largestUnsentBytes"], 0, (long)LimitDefaults.MaximumAnsweringCalls * LimitDefaults.ChunkBytes);

            for (var received = 0; received < LimitDefaults.MaximumAnsweringCalls; received += 1)
            {
                var length = 0;
                ValueWebSocketReceiveResult result;

                do
                {
                    result = await client.ReceiveAsync(buffer.AsMemory(length), Cancelled).AsTask().WaitAsync(Patience, Cancelled);
                    length += result.Count;
                }
                while (!result.EndOfMessage);

                Assert.Equal(LimitDefaults.ChunkBytes, length);
            }

            await Task.WhenAll(sending).WaitAsync(Patience, Cancelled);
            Assert.Equal(WebSocketState.Open, client.State);
            Assert.Equal(0, _server.Gauges().Counts["unsentBytes"]);
            Assert.Empty(reported);
            Assert.True(_closes.Reader.Count == 0);
        }
    }

    // spec 15.12.11 and 15.12.12
    [Fact]
    public async Task Drops_a_client_that_stops_reading_once_its_socket_holds_what_waits_for_it_past_its_deadline_and_reports_it()
    {
        PausedWebSocket? paused = null;

        // ! a client that stops reading, its socket's sends held: a platform that takes every send
        // into its own buffers, Windows', never holds them itself
        await Start(new WebSocketTransportServer(new WebSocketTransportServerOptions { SendGracePeriod = TimeSpan.FromMilliseconds(200) })
        {
            Accepted = (socket, connectionHandle) =>
            {
                paused = new PausedWebSocket(socket);

                return (paused, connectionHandle);
            },
        });

        var reported = new ConcurrentQueue<(Exception Reason, string? ConnectionHandle)>();

        _server.Error += (reason, connectionHandle) =>
        {
            reported.Enqueue((reason, connectionHandle));
        };

        var (client, connectionHandle) = await Connect();

        using (client)
        {
            paused!.Pause();

            // what waits for its socket, past its deadline of 200 ms: dropped at the next check
            _ = _server.Send(new TransportMessage(new byte[16], false), connectionHandle);

            Assert.Equal(16, _server.Gauges().Counts["largestUnsentBytes"]);
            Assert.Equal((false, connectionHandle), await Next(_closes));
            Assert.Equal(connectionHandle, Assert.Single(reported).ConnectionHandle);
            Assert.Equal(
                $"{connectionHandle} is dropped: what waits for its socket was not taken by its deadline, at minimumSendBytesPerSecond 240 past sendGracePeriod 200 ms",
                Assert.IsType<IOException>(Assert.Single(reported).Reason).Message);
            Assert.Empty(_server.ConnectionHandles);
        }
    }

    // spec 15.12.13
    [Fact]
    public async Task Drops_a_client_once_what_waits_for_it_would_pass_maximumUnsentBytes_the_bytes_it_holds_never_past_them_its_close_unclean_and_reports_it()
    {
        PausedWebSocket? paused = null;

        await Start(new WebSocketTransportServer(new WebSocketTransportServerOptions { Heartbeat = Timeout.InfiniteTimeSpan, MaximumUnsentBytes = 65_536 })
        {
            Accepted = (socket, connectionHandle) =>
            {
                paused = new PausedWebSocket(socket);

                return (paused, connectionHandle);
            },
        });

        var reported = new ConcurrentQueue<(Exception Reason, string? ConnectionHandle)>();

        _server.Error += (reason, connectionHandle) =>
        {
            reported.Enqueue((reason, connectionHandle));
        };

        var (client, connectionHandle) = await Connect();

        using (client)
        {
            paused!.Pause();

            // sixteen KiB at a time, each sampled under the bound, until one would pass it
            var samples = new List<long>();

            for (var sent = 0; sent < 8 && _server.ConnectionHandles.Count > 0; sent += 1)
            {
                _ = _server.Send(new TransportMessage(new byte[16_384], false), connectionHandle);
                samples.Add(_server.Gauges().Counts["largestUnsentBytes"]);
            }

            Assert.Equal((false, connectionHandle), await Next(_closes));
            Assert.All(samples, (sample) =>
            {
                Assert.InRange(sample, 0, 65_536);
            });
            Assert.Equal(65_536, samples.Max());
            Assert.Equal(connectionHandle, Assert.Single(reported).ConnectionHandle);
            Assert.Equal(
                $"{connectionHandle} is dropped: what waits for its socket would pass maximumUnsentBytes, 65536 bytes",
                Assert.IsType<IOException>(Assert.Single(reported).Reason).Message);
        }
    }

    /// <summary>
    /// A socket whose sends wait, once paused, until it is aborted: a client that stops reading. The
    /// rest is the socket it wraps.
    /// </summary>
    private sealed class PausedWebSocket(WebSocket socket) : WebSocket
    {
        private readonly TaskCompletionSource _aborted = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private volatile bool _isPaused;

        public override WebSocketCloseStatus? CloseStatus
        {
            get
            {
                return socket.CloseStatus;
            }
        }

        public override string? CloseStatusDescription
        {
            get
            {
                return socket.CloseStatusDescription;
            }
        }

        public override WebSocketState State
        {
            get
            {
                return socket.State;
            }
        }

        public override string? SubProtocol
        {
            get
            {
                return socket.SubProtocol;
            }
        }

        public void Pause()
        {
            _isPaused = true;
        }

        public override void Abort()
        {
            _aborted.TrySetException(new WebSocketException("aborted"));
            socket.Abort();
        }

        public override Task CloseAsync(WebSocketCloseStatus closeStatus, string? statusDescription, CancellationToken cancellationToken)
        {
            return socket.CloseAsync(closeStatus, statusDescription, cancellationToken);
        }

        public override Task CloseOutputAsync(WebSocketCloseStatus closeStatus, string? statusDescription, CancellationToken cancellationToken)
        {
            return socket.CloseOutputAsync(closeStatus, statusDescription, cancellationToken);
        }

        public override void Dispose()
        {
            socket.Dispose();
        }

        public override Task<WebSocketReceiveResult> ReceiveAsync(ArraySegment<byte> buffer, CancellationToken cancellationToken)
        {
            return socket.ReceiveAsync(buffer, cancellationToken);
        }

        public override ValueTask<ValueWebSocketReceiveResult> ReceiveAsync(Memory<byte> buffer, CancellationToken cancellationToken)
        {
            return socket.ReceiveAsync(buffer, cancellationToken);
        }

        public override Task SendAsync(ArraySegment<byte> buffer, WebSocketMessageType messageType, bool endOfMessage, CancellationToken cancellationToken)
        {
            return _isPaused ? _aborted.Task : socket.SendAsync(buffer, messageType, endOfMessage, cancellationToken);
        }

        public override ValueTask SendAsync(ReadOnlyMemory<byte> buffer, WebSocketMessageType messageType, bool endOfMessage, CancellationToken cancellationToken)
        {
            return _isPaused ? new ValueTask(_aborted.Task) : socket.SendAsync(buffer, messageType, endOfMessage, cancellationToken);
        }
    }

    [Fact]
    public void Refuses_a_MaximumUnsentBytes_a_MinimumSendBytesPerSecond_or_a_SendGracePeriod_it_cannot_hold_as_it_is_built()
    {
        foreach (var (options, name, refusal) in new (WebSocketTransportServerOptions, string, string)[]
        {
            (new() { MaximumUnsentBytes = 0 }, nameof(WebSocketTransportServerOptions.MaximumUnsentBytes), "MaximumUnsentBytes is a whole number above 0, not 0"),
            (new() { MinimumSendBytesPerSecond = -1 }, nameof(WebSocketTransportServerOptions.MinimumSendBytesPerSecond), "MinimumSendBytesPerSecond is a whole number, not -1"),
            (new() { SendGracePeriod = Timeout.InfiniteTimeSpan }, nameof(WebSocketTransportServerOptions.SendGracePeriod), "SendGracePeriod is a number of milliseconds from 1 to 2147483647, not infinite"),
        })
        {
            var refused = Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return new WebSocketTransportServer(options);
            });

            Assert.Equal((name, true), (refused.ParamName, refused.Message.StartsWith(refusal[..refusal.LastIndexOf(", not ", StringComparison.Ordinal)], StringComparison.Ordinal)));
        }

        // 0 holds no pace; a transport built alone holds what a peer that keeps every rule can be owed
        Assert.Equal(184_551_424, new WebSocketTransportServer(new WebSocketTransportServerOptions { MinimumSendBytesPerSecond = 0 }).MaximumUnsentBytes);
    }

    // spec 15.12.17
    [Fact]
    public async Task Reads_no_message_of_a_paused_connection_holds_the_rest_of_its_read_and_hands_it_in_order_once_resumed()
    {
        await Start(new WebSocketTransportServerOptions { Heartbeat = Timeout.InfiniteTimeSpan });

        var heard = new ConcurrentQueue<uint>();

        _server.Message += (message, connectionHandle) =>
        {
            heard.Enqueue(System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(message.Bytes.Span));

            // * a router at its bound pauses within the hand
            if (heard.Count == 3)
            {
                _server.Pause(connectionHandle);
            }
        };

        var (client, connectionHandle) = await Connect();

        using (client)
        {
            // many messages, coalesced into the reads of its socket
            for (var index = 0u; index < 2_000; index += 1)
            {
                var bytes = new byte[4];

                System.Buffers.Binary.BinaryPrimitives.WriteUInt32BigEndian(bytes, index);
                await client.SendAsync(bytes, WebSocketMessageType.Binary, true, Cancelled);
            }

            var watch = Stopwatch.StartNew();

            while (heard.Count < 3 && watch.Elapsed < Patience)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(5), Cancelled);
            }

            await Task.Delay(TimeSpan.FromMilliseconds(100), Cancelled);

            // * its socket read no more: no message started past the pause
            Assert.Equal(3, heard.Count);

            _server.Resume(connectionHandle);
            watch.Restart();

            while (heard.Count < 2_000 && watch.Elapsed < Patience)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(5), Cancelled);
            }

            Assert.Equal(Enumerable.Range(0, 2_000).Select((index) =>
            {
                return (uint)index;
            }), heard);
        }
    }

    // spec 15.12.17; RFC 6455 §7.1.1
    [Fact]
    public async Task A_paused_connection_closes_cleanly()
    {
        await Start(new WebSocketTransportServerOptions { CloseTimeout = TimeSpan.FromSeconds(2), Heartbeat = Timeout.InfiniteTimeSpan });

        var (client, connectionHandle) = await Connect();

        using (client)
        {
            _server.Pause(connectionHandle);
            await client.SendAsync(new byte[4], WebSocketMessageType.Binary, true, Cancelled);
            await Task.Delay(TimeSpan.FromMilliseconds(50), Cancelled);

            var watch = Stopwatch.StartNew();
            var closing = _server.CloseConnection(connectionHandle);

            // a pause its router asks as it closes is let be
            _server.Pause(connectionHandle);

            // * it read its peer's Close, its own pause opened: clean, long before its close timeout
            Assert.Equal(WebSocketCloseStatus.NormalClosure, await AnswerClose(client));
            await closing.WaitAsync(Patience, Cancelled);
            Assert.Equal((true, connectionHandle), await Next(_closes));
            Assert.InRange(watch.Elapsed, TimeSpan.Zero, TimeSpan.FromMilliseconds(1_500));

            // what it held dropped with it
            Assert.True(_messages.Reader.Count == 0);
        }
    }

    // decision 0003
    [Fact]
    public async Task Refuses_a_start_once_disposed_its_state_kept_and_disposes_once_stopping_it_first()
    {
        var server = new WebSocketTransportServer();

        await server.Start(Loopback with { CancellationToken = Cancelled });

        // * two disposes: one stop, shared
        await Task.WhenAll(server.DisposeAsync().AsTask(), server.DisposeAsync().AsTask());
        Assert.Equal(ReadyState.Closed, server.ReadyState);

        // * a start after it: its application's misuse, its state kept
        Assert.Equal("the transport server is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return server.Start(Loopback with { CancellationToken = Cancelled });
        })).Message);
        Assert.Equal(ReadyState.Closed, server.ReadyState);
    }

    // spec 9.11: the twin of "a WebSocket server transport takes the procedures it is given"
    [Fact]
    public async Task A_WebSocket_server_transport_takes_the_procedures_it_is_given()
    {
        var transport = new WebSocketTransportServer(new WebSocketTransportServerOptions { Procedures = [InteropProcedures.Echo.Procedure.Address] });
        await using var server = new Server<string>(transport);
        await using var client = new WebSocketClient();

        var interop = new InteropClient(client);

        InteropHandlers.Offer(server);

        var port = (await transport.Start(new TransportServerStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled })).Port;

        await client.Connect(new WebSocketTransportClientConnectOptions { Host = "127.0.0.1", Port = port, CancellationToken = Cancelled });

        Assert.True(transport.NamesProcedures());
        Assert.Equal("\"x\"", (await Called(interop.Echo)).GetRawText());

        // * one it does not take is answered as one to no resolver, its service known by echo
        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return Called(interop.Fail);
        });

        Assert.Equal(((ushort)ProtocolCode.ProcedureUnknown, "no procedure 2 in service 1"), (refused.Code, refused.Failure.Detail));

        // an address out of its range refused as it is built (spec 9.12)
        Assert.Equal(
            "a WebSocket transport server takes 0/1, out of its range: a service and a procedure are from 1 to 65535, service 0 the protocol's (spec 9.12, 16.2, 16.3) (Parameter 'options')",
            Assert.Throws<ArgumentException>(() =>
            {
                return new WebSocketTransportServer(new WebSocketTransportServerOptions { Procedures = [new ProcedureAddress(0, 1)] });
            }).Message);
    }

    // * the head is Kestrel's to read: what it takes, waits for and refuses, as the Rust side's own read

    // the status of what the server answers a request on a socket of its own, its head read alone:
    // a 101's once it came, a refusal's once the server let go of the socket
    private async Task<int> StatusOf(byte[] request)
    {
        using var tcp = await OpenTcp();

        return await StatusOf(tcp, request);
    }

    private static async Task<int> StatusOf(TcpClient tcp, byte[] request)
    {
        var stream = tcp.GetStream();
        var answer = new List<byte>();
        var buffer = new byte[4096];

        await stream.WriteAsync(request, Cancelled);

        while (!Encoding.Latin1.GetString([.. answer]).Contains("\r\n\r\n", StringComparison.Ordinal))
        {
            var read = await stream.ReadAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

            if (read == 0)
            {
                break;
            }

            answer.AddRange(buffer[..read]);
        }

        return int.Parse(Encoding.Latin1.GetString([.. answer]).Split(' ')[1], CultureInfo.InvariantCulture);
    }

    // RFC 6455 §1.3's handshake at bead.test, its octets one a character (ISO-8859-1)
    private static byte[] Latin1HandshakeOf(string start, params string[] fields)
    {
        return Encoding.Latin1.GetBytes(Encoding.ASCII.GetString(HandshakeOf(start)).Replace("\r\n\r\n", $"\r\n{string.Concat(fields.Select((field) =>
        {
            return $"{field}\r\n";
        }))}\r\n", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Reads_a_head_whole_its_method_its_target_and_its_fields_as_they_came_an_octet_past_ASCII_in_one_it_reads_refused_400_unmarked()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        Assert.Equal(101, await StatusOf(Latin1HandshakeOf("GET /bead?x=1 HTTP/1.1", "X-Other:  caf\t")));
        Assert.Equal(400, await StatusOf(Latin1HandshakeOf("GET / HTTP/1.1", "accept: café")));
    }

    [Fact]
    public async Task Waits_for_a_head_not_whole()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        var whole = HandshakeOf("GET / HTTP/1.1");
        using var tcp = await OpenTcp();
        var stream = tcp.GetStream();
        var buffer = new byte[64];

        await stream.WriteAsync(whole.AsMemory(0, whole.Length - 1), Cancelled);

        var reading = stream.ReadAsync(buffer, Cancelled).AsTask();

        await Task.Delay(200, Cancelled);

        Assert.False(reading.IsCompleted);
        Assert.Empty(_server.Clients);

        await stream.WriteAsync(whole.AsMemory(whole.Length - 1), Cancelled);

        var read = await reading.WaitAsync(Patience, Cancelled);

        Assert.StartsWith("HTTP/1.1 101 ", Encoding.ASCII.GetString(buffer, 0, read), StringComparison.Ordinal);
    }

    // spec 15.12: a socket at its address reads its upgrade's head whole within its headers
    // timeout, from its open, or is closed
    [Fact]
    public async Task Closes_a_socket_silent_from_its_open_at_a_WebSocket_s_address_past_headers_timeout()
    {
        await Start(new WebSocketTransportServerOptions { HeadersTimeout = TimeSpan.FromSeconds(1) });

        using var tcp = await OpenTcp();
        var silent = Stopwatch.StartNew();
        var buffer = new byte[1024];

        // what comes dropped, a 408 or nothing: its end past its time from its open, and within 5
        // seconds of it
        try
        {
            while (await tcp.GetStream().ReadAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled) > 0)
            {
                // a 408 or not, as its platform writes it
            }
        }
        catch (IOException)
        {
            // its reset
        }

        Assert.InRange(silent.Elapsed, TimeSpan.FromMilliseconds(900), TimeSpan.FromMilliseconds(5000));
        Assert.Empty(_server.Clients);
    }

    // spec 15.12: an upgraded socket is its heartbeat's, never its headers timeout's
    [Fact]
    public async Task Keeps_an_upgraded_WebSocket_silent_past_headers_timeout()
    {
        var transport = new WebSocketTransportServer(new WebSocketTransportServerOptions { HeadersTimeout = TimeSpan.FromMilliseconds(200), Procedures = [InteropProcedures.Echo.Procedure.Address] });
        await using var server = new Server<string>(transport);
        await using var client = new WebSocketClient();
        var interop = new InteropClient(client);

        InteropHandlers.Offer(server);

        var port = (await transport.Start(new TransportServerStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled })).Port;

        await client.Connect(new WebSocketTransportClientConnectOptions { Host = "127.0.0.1", Port = port, CancellationToken = Cancelled });

        // * nothing written past its 101 for its headers timeout, the 2 seconds its close may take
        // and a second more, past Kestrel's heartbeat: still open, and a message then echoed by
        // its router
        await Task.Delay(TimeSpan.FromMilliseconds(200 + 3000), Cancelled);
        Assert.Single(transport.Clients);
        Assert.Equal("\"x\"", (await Called(interop.Echo)).GetRawText());
    }

    [Fact]
    public async Task Answers_408_a_head_that_did_not_come_within_its_headers_timeout_unmarked()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"], HeadersTimeout = TimeSpan.FromMilliseconds(100) });

        var (status, reason, _) = await RefusalOf("GET / HTTP/1.1\r\nHost: bead.test\r\n");

        Assert.Equal((408, (string?)null), (status, reason));
        Assert.Empty(_refusals);
    }

    [Fact]
    public async Task Refuses_431_a_head_past_32_KiB_of_fields_414_a_request_line_past_8_KiB_and_431_past_100_fields_as_Kestrel_bounds_them()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        var fields = Enumerable.Range(0, 95).Select((index) =>
        {
            return $"X-{index}: {index}";
        }).ToArray();

        var answers = new List<int>();

        foreach (var request in new[]
        {
            Latin1HandshakeOf("GET / HTTP/1.1", $"X-Pad: {new string('a', 32_000)}"),
            Latin1HandshakeOf("GET / HTTP/1.1", $"X-Pad: {new string('a', 32_768)}"),
            Latin1HandshakeOf($"GET /{new string('a', 8_192)} HTTP/1.1"),
            Latin1HandshakeOf("GET / HTTP/1.1", fields),
            Latin1HandshakeOf("GET / HTTP/1.1", [.. fields, "X-Last: 1"]),
        })
        {
            answers.Add(await StatusOf(request));
        }

        Assert.Equal([101, 431, 414, 101, 431], answers);
    }

    // spec 15.2, 15.12; RFC 9110 §8.6
    [Fact]
    public async Task Answers_400_unmarked_a_Content_Length_past_2_63_1_before_its_host_is_judged_and_closes_its_connection()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        var answers = new List<(string Length, int Status, string? Refusal, string Path, string Body)>();

        // 2⁶³ − 1, its close asked; then 2⁶³ in 19 digits and in 23, 19 nines, 2⁶⁴ − 2, 2⁶⁴ − 1,
        // 2⁶⁴ and 23 nines; each on an upgrade from a host it does not take, read to its socket's close
        string[] lengths =
        [
            "9223372036854775807",
            "9223372036854775808",
            "00009223372036854775808",
            "9999999999999999999",
            "18446744073709551614",
            "18446744073709551615",
            "18446744073709551616",
            "99999999999999999999999",
        ];

        foreach (var length in lengths)
        {
            var close = length == lengths[0] ? "Connection: close" : "Connection: Upgrade";
            var (status, fields, body) = await AnswerOf(HandshakeOf("GET / HTTP/1.1", "Host: elsewhere.test", close, $"Content-Length: {length}"));

            answers.Add((length, status, fields.GetValueOrDefault("bead-refusal"), string.Join(" ", PathFields.Where(fields.ContainsKey)), body));
        }

        // Kestrel counts to 2⁶³ − 1, and answers its own 400 past it before anything is judged
        Assert.Equal(lengths.Select((length) =>
        {
            return length == lengths[0] ? (length, 403, WebSocketRefusals.Host, "cache-control x-content-type-options", "") : (length, 400, (string?)null, "", "");
        }), answers);
    }

    // spec 15.2, 15.12: the row "A signed `Content-Length`" of docs/support.md
    [Fact]
    public async Task Takes_an_upgrade_under_a_signed_Content_Length_plus_0_or_minus_0_as_Kestrel_does_the_judgement_reading_the_0_Kestrel_wrote()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        // ! Kestrel reads a sign before the digits as the number, where RFC 9110 §8.6 holds a length
        // to digits alone, and hands the judgement the 0 it wrote in its place
        foreach (var length in (string[])["+0", "-0"])
        {
            using var tcp = await OpenTcp();

            await tcp.GetStream().WriteAsync(HandshakeOf("GET / HTTP/1.1", $"Content-Length: {length}"), Cancelled);
            await ReadHead(tcp.GetStream());
        }

        Assert.Empty(_refusals);
    }

    // spec 15.2, 15.12; RFC 9112 §9.6: the row "A request's head held to `headersTimeout`, and an
    // answer's close in stages, as each platform does them" of docs/support.md
    [Fact]
    public async Task Closes_in_stages_a_refusal_of_an_upgrade_whose_body_is_still_coming_its_client_reading_the_refusal_as_it_goes_on_sending()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        // an upgrade that lists a coding before its chunked, refused 400 unmarked, its head alone,
        // a chunk of its body sent every 200 ms as the refusal is read
        using var tcp = await OpenTcp();
        var socket = tcp.Client;
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var chunk = Encoding.ASCII.GetBytes($"40\r\n{new string('a', 64)}\r\n");

        await socket.SendAsync(HandshakeOf("GET / HTTP/1.1", "Transfer-Encoding: gzip, chunked"), Cancelled);

        var sending = Task.Run(
            async () =>
            {
                try
                {
                    while (!stop.IsCancellationRequested)
                    {
                        await socket.SendAsync(chunk, stop.Token);
                        await Task.Delay(TimeSpan.FromMilliseconds(200), TimeProvider.System, stop.Token);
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
            var came = new StringBuilder();
            var buffer = new byte[65_536];

            while (!came.ToString().Contains("\r\n\r\n", StringComparison.Ordinal))
            {
                var read = await socket.ReceiveAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

                Assert.NotEqual(0, read);
                came.Append(Encoding.ASCII.GetString(buffer, 0, read));
            }

            var answered = TimeProvider.System.GetTimestamp();

            try
            {
                while (await socket.ReceiveAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled) > 0)
                {
                    // what follows its answer: nothing
                }
            }
            catch (SocketException)
            {
                // ! Kestrel's close, a reset once its client sends on: its write side ends with it
            }

            var closedWithin = TimeProvider.System.GetElapsedTime(answered);

            // the refusal whole, which closes its connection, then its close within the linger's 2 s
            Assert.StartsWith("HTTP/1.1 400 ", came.ToString(), StringComparison.Ordinal);
            Assert.Contains("\r\nConnection: close\r\n", came.ToString(), StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("bead-refusal", came.ToString(), StringComparison.OrdinalIgnoreCase);
            Assert.True(closedWithin < TimeSpan.FromSeconds(3), $"closed past 3 s: {closedWithin}");
        }
        finally
        {
            await stop.CancelAsync();
            await sending;
        }
    }

    // RFC 9112 §3.2; spec 15.12
    [Fact]
    public async Task Upgrades_no_request_whose_target_is_in_none_of_HTTP_s_four_forms()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        // ! Kestrel reads a name with no path as the authority-form CONNECT alone takes (RFC 9112
        // §3.2.3), and answers it 405 naming CONNECT; the others 400, each before the transport
        (string Target, int Status)[] targets =
        [
            ("http:localhost/", 400),
            ("localhost/", 400),
            ("?x", 400),
            ("localhost:80", 405),
            ("x:y", 405),
            ("mailto:a@b", 405),
            ("a", 405),
        ];

        foreach (var expected in targets)
        {
            Assert.Equal(expected, (expected.Target, await StatusOf(HandshakeOf($"GET {expected.Target} HTTP/1.1"))));
        }

        Assert.Empty(_server.Clients);
        Assert.Equal(101, await StatusOf(HandshakeOf("GET http://bead.test/ HTTP/1.1")));
    }

    [Fact]
    public async Task Refuses_400_a_head_HTTP_does_not_read_a_control_character_in_its_target_or_a_value_among_it_and_a_version_but_1_x_505()
    {
        await Start(new WebSocketTransportServerOptions { Hosts = ["bead.test"] });

        var answers = new List<int>();

        foreach (var malformed in new[]
        {
            Latin1HandshakeOf("GET /a\u0001b HTTP/1.1"),
            Latin1HandshakeOf("GET /a\u007fb HTTP/1.1"),
            Latin1HandshakeOf("GET /a b HTTP/1.1"),
            Latin1HandshakeOf("GET / HTTP/1.1", "X-Other: a\u0007b"),
            Latin1HandshakeOf("GET / HTTP/1.1", "no colon"),
            Latin1HandshakeOf("GET / HTTP/1.1", "bad name: x"),
            Latin1HandshakeOf("G(T / HTTP/1.1"),
        })
        {
            answers.Add(await StatusOf(malformed));
        }

        Assert.Equal([400, 400, 400, 400, 400, 400, 400], answers);
        Assert.Equal(505, await StatusOf(Latin1HandshakeOf("GET / HTTP/2.0")));
        Assert.Empty(_server.Clients);
    }

    [Fact]
    public async Task Dispose_stops_it_closing_with_1001_and_refusing_what_comes_after()
    {
        var (client, _) = await Connect();

        using (client)
        {
            var closing = AnswerClose(client);

            await _server.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

            Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await closing.WaitAsync(Patience, Cancelled));
            await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            {
                return _server.Start(Loopback with { CancellationToken = Cancelled });
            });
            Assert.Equal(ReadyState.Closed, _server.ReadyState);
        }
    }

    [Fact]
    public void Pings_once_silent_for_HEARTBEAT_when_told_nothing()
    {
        Assert.Equal(TimeSpan.FromSeconds(30), new WebSocketTransportServerOptions().Heartbeat);
    }

    [Fact]
    public async Task Refuses_a_text_message_before_it_goes_its_connection_kept_spec_15_2()
    {
        var (client, connectionHandle) = await Connect();

        using (client)
        {
            // judged ahead of its handle, so for one nobody holds as for one it does
            foreach (var handle in new[] { connectionHandle, "nobody" })
            {
                Assert.Equal("a WebSocket connection carries envelopes, as bytes (Parameter 'message')", (await Assert.ThrowsAsync<ArgumentException>(() =>
                {
                    return _server.Send(new TransportMessage("text"u8.ToArray(), true), handle).WaitAsync(Patience, Cancelled);
                })).Message);
            }

            // the bytes sent next come first and alone
            await _server.Send(new TransportMessage("bytes"u8.ToArray(), false), connectionHandle).WaitAsync(Patience, Cancelled);

            var (result, bytes) = await ReceiveOf(client);

            Assert.Equal((WebSocketMessageType.Binary, true, "bytes"), (result.MessageType, result.EndOfMessage, Encoding.ASCII.GetString(bytes)));
            Assert.Equal([connectionHandle], _server.ConnectionHandles);
        }
    }
}
