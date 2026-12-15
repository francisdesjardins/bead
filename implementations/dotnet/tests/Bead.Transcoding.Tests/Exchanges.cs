using System.Globalization;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Bead.Transcoding.Http;
using Bead.Transcoding.V1;
using static Bead.Transcoding.Tests.TranscodingFile;

namespace Bead.Transcoding.Tests;

/// <summary>
/// <c>transcoding.json</c>'s exchanges, each against a gateway of the Transcoding service in
/// process, its server joined, over a real socket: a socket of the test's own writes each request's
/// octets, an exchange to a socket, and reads its response as a client reads one.
/// </summary>
internal static partial class Exchanges
{
    private const string Host = "127.0.0.1";

    // the language a row of the support matrix names when it excuses this side from an exchange
    private const string Language = "C#";

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    /// <summary>
    /// Each exchange played but those a row of the support matrix excuses this side from, what parts
    /// from the file told in <paramref name="parted"/>.
    /// </summary>
    public static async Task Play(List<string> parted)
    {
        foreach (var entry in Root.GetProperty("exchanges").EnumerateArray())
        {
            if (IsExcused(entry))
            {
                continue;
            }

            var name = entry.GetProperty("name").GetString()!;

            try
            {
                await PlayOne(entry, parted);
            }
            catch (Exception reason) when (reason is IOException or SocketException or TimeoutException or FormatException or InvalidOperationException)
            {
                parted.Add($"exchanges: {name}: {reason.GetType().Name}, {reason.Message}");
            }
        }
    }

    /// <summary>A gateway of the Transcoding service, built of the file's defaults and <paramref name="given"/> beside them.</summary>
    public static HttpGatewayOptions OptionsOf(MemoryTransportServer memory, JsonElement? given)
    {
        var defaults = Root.GetProperty("defaults");
        long Count(string name)
        {
            return given is { } case_ && case_.TryGetProperty(name, out var value) ? value.GetInt64() : defaults.GetProperty(name).GetInt64();
        }

        TimeSpan Time(string name)
        {
            return TimeSpan.FromMilliseconds(Count(name));
        }

        string Text(string name)
        {
            return given is { } case_ && case_.TryGetProperty(name, out var value) ? value.GetString()! : defaults.GetProperty(name).GetString()!;
        }

        // * every member the TypeScript side hands its gateway, the entry's own over the defaults
        JsonElement Member(string name)
        {
            return given is { } case_ && case_.TryGetProperty(name, out var value) ? value : defaults.GetProperty(name);
        }

        IReadOnlyList<string> List(string name)
        {
            return [.. Member(name).EnumerateArray().Select((item) =>
            {
                return item.GetString()!;
            })];
        }

        var options = new HttpGatewayOptions
        {
            Transport = memory,
            Routes = HttpRoutes.All,
            Document = Member("document").GetBoolean() ? Document : null,
            ProblemTypes = Member("problemTypes").ValueKind == JsonValueKind.Null ? null : Member("problemTypes").GetString(),
            Origins = List("origins"),
            Authorization = Text("authorization") == "bearer-jwt" ? GatewayAuthorization.BearerJwt : GatewayAuthorization.Elsewhere,
            Challenge = Text("challenge"),
            Timeout = Time("timeout"),
            Window = (int)Count("window"),
            Heartbeat = Time("heartbeat"),
            MaximumExchanges = (int)Count("maximumExchanges"),
            MaximumExchangesPerAddress = (int)Count("maximumExchangesPerAddress"),
            MaximumConnections = (int)Count("maximumConnections"),
            MaximumConnectionsPerAddress = (int)Count("maximumConnectionsPerAddress"),
            BodyBytesBudget = Count("bodyBytesBudget"),
            MaximumBodyBytes = (int)Count("maximumBodyBytes"),
            HeadersTimeout = Time("headersTimeout"),
            MinimumBodyBytesPerSecond = (int)Count("minimumBodyBytesPerSecond"),
            BodyGracePeriod = Time("bodyGracePeriod"),
            MinimumSendBytesPerSecond = (int)Count("minimumSendBytesPerSecond"),
            SendGracePeriod = Time("sendGracePeriod"),
            MaximumUnsentBytes = Count("maximumUnsentBytes"),
        };

        // ! the hosts and the proxies the gateway's own defaults hold, given only where an entry names
        // them, so that a policy beside these options stays the one place they are given
        bool IsNamed(string name)
        {
            return given is { } case_ && case_.TryGetProperty(name, out _);
        }

        if (IsNamed("hosts"))
        {
            options = options with { Hosts = List("hosts") };
        }

        if (IsNamed("trustedProxies"))
        {
            options = options with { TrustedProxies = List("trustedProxies") };
        }

        if (IsNamed("unnamedProxies"))
        {
            options = options with { UnnamedProxies = (int)Count("unnamedProxies") };
        }

        return options;
    }

    // whether a row of the support matrix excuses this side from an exchange
    private static bool IsExcused(JsonElement entry)
    {
        return entry.TryGetProperty("differs", out var differs) && differs.EnumerateArray().Any((row) =>
        {
            return row.GetProperty("language").GetString() == Language;
        });
    }

    private static async Task PlayOne(JsonElement entry, List<string> parted)
    {
        var name = entry.GetProperty("name").GetString()!;

        await using var service = await TranscodingService.Start();
        await using var gateway = new HttpGateway(OptionsOf(service.Memory, entry.TryGetProperty("options", out var options) ? options : null));

        var address = await gateway.Start(new HttpGatewayStartOptions { Address = Host, FindOpenPort = true });
        var host = $"{Host}:{address.Port.ToString(CultureInfo.InvariantCulture)}";
        var sockets = new Dictionary<string, Opened>(StringComparer.Ordinal);
        var captured = new Dictionary<string, string>(StringComparer.Ordinal);

        try
        {
            foreach (var step in entry.GetProperty("steps").EnumerateArray())
            {
                if (step.TryGetProperty("send", out var send) && !send.TryGetProperty("head", out _))
                {
                    // * the rest of a body on the socket its exchange's send opened, awaited: no
                    // request of its own, and a write its socket refuses parts the exchange
                    await sockets[step.GetProperty("on").GetString()!].Rest(Hex(StringOf(send, "body")!));
                }
                else if (step.TryGetProperty("send", out send))
                {
                    var on = step.GetProperty("on").GetString()!;
                    var head = Substituted(send.GetProperty("head").GetString()!, (host, captured));
                    var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };

                    await socket.ConnectAsync(Host, address.Port);
                    // ! a send writes its head and body together, as the other players do: HTTP
                    // can refuse the head and close before a second write, whose reset erases the
                    // unread refusal (RFC 9112 §9.6). Each head character is one octet.
                    byte[] octets = [.. Encoding.Latin1.GetBytes(head), .. StringOf(send, "body") is { } body ? Hex(body) : []];

                    using var output = new NetworkStream(socket, ownsSocket: false);

                    await output.WriteAsync(octets);

                    sockets[on] = new Opened(socket);
                    sockets[on].Methods.Enqueue(head.Split(' ')[0]);
                }
                else if (step.TryGetProperty("behind", out var behind))
                {
                    var opened = sockets[step.GetProperty("on").GetString()!];
                    var octets = new List<byte>();

                    foreach (var request in behind.EnumerateArray())
                    {
                        var head = Substituted(request.GetProperty("head").GetString()!, (host, captured));

                        octets.AddRange(Encoding.Latin1.GetBytes(head));
                        octets.AddRange(StringOf(request, "body") is { } body ? Hex(body) : []);
                        opened.Methods.Enqueue(head.Split(' ')[0]);
                    }

                    opened.Behind([.. octets]);
                }
                else if (step.TryGetProperty("expect", out var expect))
                {
                    var on = step.GetProperty("on").GetString()!;
                    var opened = sockets[on];

                    // * its socket's end, its server's FIN or its reset, and nothing more on it
                    if (expect.TryGetProperty("end", out _))
                    {
                        var past = await opened.Reader.UntilEnd().WaitAsync(Patience);

                        if (past.Length > 0)
                        {
                            parted.Add($"exchanges: {name}: {past.Length} octets past its responses, then its end");
                        }

                        continue;
                    }

                    // * the next response, in the order of the requests written on its socket; an
                    // interim one, a 1xx other than a 101, answers no request, so its request's
                    // response is read after it
                    if (!opened.Methods.TryPeek(out var method))
                    {
                        throw new InvalidOperationException("a response past the requests written on its socket");
                    }

                    if (!IsInterim(expect.GetProperty("status").GetInt32()))
                    {
                        opened.Methods.Dequeue();
                    }

                    var parts = await Expect(expect, (opened.Reader, method, captured)).WaitAsync(Patience);

                    parted.AddRange(parts.Select((part) =>
                    {
                        return $"exchanges: {name}: {part}";
                    }));
                }
                else if (step.TryGetProperty("close", out var close))
                {
                    sockets[close.GetString()!].Socket.Close();
                }
                else if (step.TryGetProperty("until", out var counts))
                {
                    // * each count it names, waited on until it is that count, as the TypeScript side waits
                    foreach (var count in counts.EnumerateObject())
                    {
                        var until = count.Value.GetInt32();
                        var since = TimeProvider.System.GetTimestamp();

                        int Held()
                        {
                            return count.Name switch
                            {
                                "hanging" => service.Hanging,
                                "cancelled" => service.Cancelled,
                                "requires" => service.Requires,
                                "reported" => service.Reported,
                                _ => throw new InvalidOperationException($"no count {count.Name}"),
                            };
                        }

                        while (Held() != until)
                        {
                            if (TimeProvider.System.GetElapsedTime(since) > Patience)
                            {
                                throw new TimeoutException($"{count.Name} never reached {until}");
                            }

                            await Task.Delay(TimeSpan.FromMilliseconds(10), TimeProvider.System);
                        }
                    }
                }
                else if (step.TryGetProperty("wait", out var wait))
                {
                    // * so many milliseconds on the real clock, which an exchange marked realTime plays on
                    await Task.Delay(TimeSpan.FromMilliseconds(wait.GetInt32()), TimeProvider.System);
                }
                else
                {
                    // ! a step this player does not know fails its exchange, never passes unplayed
                    throw new InvalidOperationException($"a step no test plays: {step.GetRawText()}");
                }
            }
        }
        finally
        {
            foreach (var opened in sockets.Values)
            {
                opened.Socket.Dispose();
            }
        }
    }

    // an interim response (RFC 9110, section 15.2): a 101 is the answer to an upgrade
    private static bool IsInterim(int status)
    {
        return status is >= 100 and < 200 and not 101;
    }

    private static string Substituted(string text, (string Host, Dictionary<string, string> Captured) with)
    {
        var substituted = text.Replace("{host}", with.Host, StringComparison.Ordinal);

        foreach (var (name, value) in with.Captured)
        {
            substituted = substituted.Replace("{" + name + "}", value, StringComparison.Ordinal);
        }

        return substituted;
    }

    // what a response parts from what a step expects of it: its status, its fields, its body
    private static async Task<List<string>> Expect(JsonElement expect, (Reader Reader, string Method, Dictionary<string, string> Captured) on)
    {
        var (reader, method, captured) = on;
        var parts = new List<string>();
        var (status, fields) = await reader.ReadHead();
        var etag = $"\"{Convert.ToHexStringLower(SHA256.HashData(Document))}\"";

        if (status != expect.GetProperty("status").GetInt32())
        {
            parts.Add($"status {status}");
        }

        foreach (var field in expect.GetProperty("fields").EnumerateObject())
        {
            var held = fields.GetValueOrDefault(field.Name);

            switch (field.Value.ValueKind)
            {
                case JsonValueKind.Null:
                    if (held is not null)
                    {
                        parts.Add($"{field.Name}: {held}, where none is");
                    }

                    break;
                case JsonValueKind.String:
                    if (held != field.Value.GetString())
                    {
                        parts.Add($"{field.Name}: {held ?? "none"}");
                    }

                    break;
                default:
                    if (held != etag)
                    {
                        parts.Add($"{field.Name}: {held ?? "none"}, no tag of the document");
                    }

                    if (StringOf(field.Value, "capture") is { } capture && held is not null)
                    {
                        captured[capture] = held;
                    }

                    break;
            }
        }

        if (StringOf(expect, "stream") is { } stream)
        {
            var begun = Encoding.UTF8.GetString(await reader.ReadPrefix((fields, Encoding.UTF8.GetByteCount(stream))));

            if (begun != stream)
            {
                parts.Add($"stream {begun}");
            }

            return parts;
        }

        var body = method == "HEAD" ? [] : await reader.ReadBody((status, fields));

        if (StringOf(expect, "bodyBytes") is { } bytes)
        {
            if (!body.SequenceEqual(Hex(bytes)))
            {
                parts.Add($"body {Convert.ToHexString(body)}");
            }

            return parts;
        }

        var text = Encoding.UTF8.GetString(body);
        var expected = expect.GetProperty("body").GetString()!.Replace("{document}", Encoding.UTF8.GetString(Document), StringComparison.Ordinal);

        // * every refusal's words the companion's, byte for byte (7.7)
        if (text != expected)
        {
            parts.Add($"body {text}");
        }

        return parts;
    }

    // a socket an exchange's send opened: its reader, the methods of the requests written on it
    // whose responses no expect read yet, in their order, a HEAD's framed as one, and its last write
    // behind
    private sealed class Opened(Socket socket)
    {
        private Task _written = Task.CompletedTask;

        public Socket Socket { get; } = socket;

        public Reader Reader { get; } = new(socket);

        public Queue<string> Methods { get; } = new();

        // requests written behind what it carried, in one write from a task of its own that no step
        // awaits, after any written behind before it; a write its socket refuses, its server having
        // ended it, fails no step
        public void Behind(byte[] octets)
        {
            _written = WriteAfter((_written, octets));
        }

        // the rest of a request's body, after any write behind, awaited: a write its socket
        // refuses throws
        public async Task Rest(byte[] octets)
        {
            await _written;
            await Socket.SendAsync(octets);
        }

        private async Task WriteAfter((Task Before, byte[] Octets) write)
        {
            await write.Before;

            try
            {
                await Socket.SendAsync(write.Octets);
            }
            catch (Exception reason) when (reason is SocketException or ObjectDisposedException)
            {
                // refused, its socket ended or the exchange done
            }
        }
    }

    // a response read off a socket: its head, then its body by its length, de-chunked, or to its end
    internal sealed class Reader(Socket socket)
    {
        private readonly List<byte> _came = [];

        // what comes past the responses read, until its socket ends, a reset ending it as its end does
        public async Task<byte[]> UntilEnd()
        {
            try
            {
                while (await Fill())
                {
                    // to its end
                }
            }
            catch (SocketException)
            {
                // its reset
            }

            return Take(_came.Count);
        }

        public async Task<(int Status, Dictionary<string, string> Fields)> ReadHead()
        {
            var statusLine = await ReadLine();
            var fields = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

            for (var line = await ReadLine(); line.Length > 0; line = await ReadLine())
            {
                var colon = line.IndexOf(':', StringComparison.Ordinal);
                var name = line[..colon].Trim().ToLowerInvariant();
                var value = line[(colon + 1)..].Trim();

                fields[name] = fields.TryGetValue(name, out var before) ? $"{before}, {value}" : value;
            }

            return (int.Parse(statusLine.Split(' ')[1], CultureInfo.InvariantCulture), fields);
        }

        public async Task<byte[]> ReadBody((int Status, Dictionary<string, string> Fields) head)
        {
            if (head.Status is (>= 100 and < 200) or 204 or 304)
            {
                return [];
            }

            if (head.Fields.TryGetValue("transfer-encoding", out var coding) && coding.EndsWith("chunked", StringComparison.OrdinalIgnoreCase))
            {
                var body = new List<byte>();

                for (var size = SizeOf(await ReadLine()); size > 0; size = SizeOf(await ReadLine()))
                {
                    body.AddRange(await ReadExactly(size));
                    await ReadLine();
                }

                // ! the last chunk's trailers and empty line belong to this response
                while ((await ReadLine()).Length > 0)
                {
                    // trailers
                }

                return [.. body];
            }

            if (head.Fields.TryGetValue("content-length", out var length))
            {
                return await ReadExactly(int.Parse(length, CultureInfo.InvariantCulture));
            }

            while (await Fill())
            {
                // to its end
            }

            return Take(_came.Count);
        }

        // the first bytes of a body that does not end, de-chunked
        public async Task<byte[]> ReadPrefix((Dictionary<string, string> Fields, int Count) asked)
        {
            var body = new List<byte>();
            var isChunked = asked.Fields.TryGetValue("transfer-encoding", out var coding) && coding.EndsWith("chunked", StringComparison.OrdinalIgnoreCase);

            while (body.Count < asked.Count)
            {
                if (!isChunked)
                {
                    body.AddRange(await ReadExactly(asked.Count - body.Count));

                    continue;
                }

                var size = SizeOf(await ReadLine());

                if (size == 0)
                {
                    break;
                }

                body.AddRange(await ReadExactly(size));
                await ReadLine();
            }

            return [.. body.Take(asked.Count)];
        }

        private static int SizeOf(string line)
        {
            var semicolon = line.IndexOf(';', StringComparison.Ordinal);

            return int.Parse(semicolon < 0 ? line : line[..semicolon], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
        }

        private async Task<bool> Fill()
        {
            var buffer = new byte[65_536];
            var count = await socket.ReceiveAsync(buffer);

            _came.AddRange(buffer.AsSpan(0, count));

            return count > 0;
        }

        private async Task<string> ReadLine()
        {
            while (true)
            {
                var at = _came.IndexOf((byte)'\n');

                if (at >= 0)
                {
                    var line = Encoding.ASCII.GetString(Take(at + 1));

                    return line.TrimEnd('\r', '\n');
                }

                if (!await Fill())
                {
                    throw new IOException("the socket ended before its line");
                }
            }
        }

        private async Task<byte[]> ReadExactly(int count)
        {
            while (_came.Count < count)
            {
                if (!await Fill())
                {
                    throw new IOException("the socket ended before its body");
                }
            }

            return Take(count);
        }

        private byte[] Take(int count)
        {
            var taken = _came.GetRange(0, count).ToArray();

            _came.RemoveRange(0, count);

            return taken;
        }
    }
}
