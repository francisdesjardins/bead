using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography.X509Certificates;
using System.Text;

namespace Bead.Transport.Http.Tests;

/// <summary>
/// What a request over TLS was answered: over HTTP/2, its status and its mark, or the code its
/// stream was reset with, or its session ended with, nothing written; over HTTP/1.1, its status.
/// </summary>
internal sealed record TlsAnswer(int? Status, string? Refusal, uint? Reset, uint? Ended = null);

/// <summary>
/// How a stream answered over HTTP/2 came to its end, its client's side left open: whether its
/// answer came whole, END_STREAM on its HEADERS or on a DATA behind them, and the code a RST_STREAM
/// then reset it with, none when no reset came within its bound.
/// </summary>
internal sealed record TlsEnd(bool IsWhole, uint? Reset);

/// <summary>
/// What came of one stream of a session: its DATA's octets, whether its END_STREAM came, and the code
/// a RST_STREAM reset it with.
/// </summary>
internal sealed record TlsStream(int Stream, int Octets, bool IsWhole, uint? Reset);

/// <summary>
/// A socket of the tests' own over TLS, trusting the certificate given alone, which writes by hand
/// what <see cref="HttpClient"/> will not, since it derives <c>:authority</c> from its URI and judges
/// a <c>Host</c> itself: over HTTP/2 (RFC 9113), offered by ALPN, its preface, an empty SETTINGS and
/// one HEADERS frame of the fields given, each a literal never indexed, never Huffman-coded (RFC
/// 7541 §6.2.3); over HTTP/1.1, a head as it is given.
/// </summary>
internal sealed class TlsWire : IAsyncDisposable
{
    // constants

    // the client's connection preface (RFC 9113 §3.4)
    private static readonly byte[] Preface = Encoding.ASCII.GetBytes("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");

    private const byte Data = 0x0;
    private const byte Headers = 0x1;
    private const byte ResetStream = 0x3;
    private const byte Settings = 0x4;
    private const byte Ping = 0x6;
    private const byte GoAway = 0x7;
    private const byte WindowUpdate = 0x8;
    private const byte EndStream = 0x1;
    private const byte EndHeaders = 0x4;
    private const byte Acknowledged = 0x1;
    private const ushort InitialWindowSize = 0x4;

    // the most a frame carries before a server's SETTINGS raise it (RFC 9113 §4.2)
    private const int FrameBytes = 16_384;

    // the fields of RFC 7541's static table a response's status is written by (Appendix A)
    private static readonly Dictionary<int, int> StaticStatuses = new() { [8] = 200, [9] = 204, [10] = 206, [11] = 304, [12] = 400, [13] = 404, [14] = 500 };

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    // how often a session that only pings writes its PING
    private static readonly TimeSpan PingEvery = TimeSpan.FromMilliseconds(100);

    private readonly TcpClient _tcp;
    private readonly SslStream _tls;

    // since its handshake ended, where a server's idle time counts from
    private readonly Stopwatch _secured = Stopwatch.StartNew();
    private int _nextStream = 1;

    // whether the last HEADERS a stream was answered with ended it
    private bool _isEnded;

    // what came of each stream Taken read, by its number
    private readonly Dictionary<int, TlsStream> _streams = [];

    /// <summary>
    /// The window its SETTINGS give each stream (RFC 9113 §6.5.2), set before its first request; the
    /// protocol's own 65,535 octets when null.
    /// </summary>
    public uint? InitialWindow { get; set; }

    private TlsWire(TcpClient tcp, SslStream tls)
    {
        _tcp = tcp;
        _tls = tls;
    }

    // helpers

    /// <summary>
    /// The raw bytes given written, then what comes read and dropped: how long after its handshake
    /// its server ended it, or reset it, or null when it did not within the bound, counted from there.
    /// </summary>
    public async Task<TimeSpan?> EndsAfterRaw(byte[] prefix, TimeSpan within)
    {
        using var bound = BoundOf(within);

        try
        {
            await _tls.WriteAsync(prefix, bound.Token);
        }
        catch (IOException)
        {
            return _secured.Elapsed;
        }

        return await Ended(bound);
    }

    /// <summary>
    /// The last stream each GOAWAY of the session names, read to its socket's end within the bound given.
    /// </summary>
    public async Task<List<int>> LastStreams(TimeSpan within)
    {
        var named = new List<int>();

        using var bound = BoundOf(within);

        try
        {
            while (await ReadFrameWithin(bound.Token) is { } frame)
            {
                if (frame.Type == GoAway)
                {
                    named.Add(BinaryPrimitives.ReadInt32BigEndian(frame.Payload) & 0x7FFF_FFFF);
                }
            }

            throw new TimeoutException($"its socket did not end within {within}");
        }
        catch (IOException)
        {
            return named;
        }
    }

    /// <summary>
    /// The connection's preface and an empty SETTINGS, then a PING each 100 ms and nothing else: how
    /// long after its handshake its server ended it, or reset it, or null when it did not within the
    /// bound, counted from there.
    /// </summary>
    public async Task<TimeSpan?> EndsWhilePinging(TimeSpan within)
    {
        using var bound = BoundOf(within);
        var ended = Ended(bound);

        try
        {
            byte[] opening = [.. Preface, .. FrameOf((Settings, 0, 0), [])];

            await _tls.WriteAsync(opening, bound.Token);

            for (var count = 1L; !ended.IsCompleted; count += 1)
            {
                var data = new byte[8];

                BinaryPrimitives.WriteInt64BigEndian(data, count);
                await _tls.WriteAsync(FrameOf((Ping, 0, 0), data), bound.Token);
                await Task.WhenAny(ended, Task.Delay(PingEvery, bound.Token));
            }
        }
        catch (Exception reason) when (reason is IOException or OperationCanceledException && !Cancelled.IsCancellationRequested)
        {
            // its socket ended under a write, or its bound passed: its read says which
        }

        return await ended;
    }

    // a bound of `within` counted from its handshake's end
    private CancellationTokenSource BoundOf(TimeSpan within)
    {
        var bound = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);

        bound.CancelAfter(within - _secured.Elapsed);

        return bound;
    }

    // what comes read and dropped until its end or its reset: how long after its handshake it came,
    // or null once its bound passed
    private async Task<TimeSpan?> Ended(CancellationTokenSource bound)
    {
        var buffer = new byte[4096];

        try
        {
            while (await _tls.ReadAsync(buffer, bound.Token) != 0)
            {
                // dropped
            }

            return _secured.Elapsed;
        }
        catch (OperationCanceledException) when (!Cancelled.IsCancellationRequested && bound.IsCancellationRequested)
        {
            return null;
        }
        catch (IOException)
        {
            return _secured.Elapsed;
        }
    }

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    // a frame: its length, its type, its flags and its stream (RFC 9113 §4.1), then its payload
    private static byte[] FrameOf((byte Type, byte Flags, int Stream) head, byte[] payload)
    {
        var frame = new byte[9 + payload.Length];

        frame[0] = (byte)(payload.Length >> 16);
        frame[1] = (byte)(payload.Length >> 8);
        frame[2] = (byte)payload.Length;
        frame[3] = head.Type;
        frame[4] = head.Flags;
        BinaryPrimitives.WriteInt32BigEndian(frame.AsSpan(5), head.Stream);
        payload.CopyTo(frame, 9);

        return frame;
    }

    // a header block of literals never indexed, each name and value of fewer than 127 octets
    private static byte[] BlockOf(IReadOnlyList<(string Name, string Value)> fields)
    {
        var block = new List<byte>();

        foreach (var (name, value) in fields)
        {
            // ! a length past 126 would take more than its one octet's prefix
            Assert.True(name.Length < 127 && value.Length < 127, name);
            block.Add(0x10);
            block.Add((byte)name.Length);
            block.AddRange(Encoding.Latin1.GetBytes(name));
            block.Add((byte)value.Length);
            block.AddRange(Encoding.Latin1.GetBytes(value));
        }

        return [.. block];
    }

    private async Task<byte[]> ReadExactly(int length)
    {
        var bytes = new byte[length];

        await _tls.ReadExactlyAsync(bytes, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

        return bytes;
    }

    private async Task<(byte Type, byte Flags, int Stream, byte[] Payload)> ReadFrame()
    {
        var head = await ReadExactly(9);
        var length = (head[0] << 16) | (head[1] << 8) | head[2];

        return (head[3], head[4], BinaryPrimitives.ReadInt32BigEndian(head.AsSpan(5)) & 0x7FFF_FFFF, await ReadExactly(length));
    }

    // a frame read within the bound given, null once it passed
    private async Task<(byte Type, byte Flags, int Stream, byte[] Payload)?> ReadFrameWithin(CancellationToken bound)
    {
        try
        {
            return await ReadFrame().WaitAsync(bound);
        }
        catch (OperationCanceledException) when (!Cancelled.IsCancellationRequested && bound.IsCancellationRequested)
        {
            return null;
        }
    }

    // the connection's preface and its SETTINGS, empty but for the window given, the server's own
    // acknowledged
    private async Task Begin()
    {
        var settings = Array.Empty<byte>();

        if (InitialWindow is { } window)
        {
            settings = new byte[6];
            BinaryPrimitives.WriteUInt16BigEndian(settings, InitialWindowSize);
            BinaryPrimitives.WriteUInt32BigEndian(settings.AsSpan(2), window);
        }

        await _tls.WriteAsync(Preface, Cancelled);
        await _tls.WriteAsync(FrameOf((Settings, 0, 0), settings), Cancelled);

        // ! the server's SETTINGS acknowledged before the request goes, so nothing is written once a
        // session may end: a write that meets a session Kestrel ended draws a reset, which takes its
        // GOAWAY, unread, with it
        while (true)
        {
            var (type, flags, _, _) = await ReadFrame();

            if (type == Settings && (flags & Acknowledged) == 0)
            {
                await _tls.WriteAsync(FrameOf((Settings, Acknowledged, 0), []), Cancelled);

                break;
            }
        }
    }

    // a POST on the next client stream, its HEADERS of the flags given, and what came of it
    private async Task<TlsAnswer> Asked(IReadOnlyList<(string Name, string Value)> fields, byte flagged)
    {
        return await AnswerOf(await Headed(fields, flagged));
    }

    // a POST on the next client stream, its HEADERS of the flags given, nothing read: its stream
    private async Task<int> Headed(IReadOnlyList<(string Name, string Value)> fields, byte flagged)
    {
        // ! a pseudo-header the fields given name takes the place of its default, every one before
        // any regular field (RFC 9113 §8.3); a CONNECT names no :scheme and no :path (§8.5)
        (string Name, string Value)[] defaults = fields.Contains((":method", "CONNECT")) ? [] : [(":method", "POST"), (":scheme", "https"), (":path", "/bead")];
        (string, string)[] request = [.. defaults.Where((field) =>
        {
            return !fields.Any((given) =>
            {
                return given.Name == field.Name;
            });
        }), .. fields];
        var streamId = _nextStream;

        _nextStream += 2;
        await _tls.WriteAsync(FrameOf((Headers, flagged, streamId), BlockOf(request)), Cancelled);

        return streamId;
    }

    // what came of a stream next: its HEADERS, its reset, or its session's end
    private async Task<TlsAnswer> AnswerOf(int streamId)
    {
        while (true)
        {
            var (type, flags, stream, payload) = await ReadFrame();

            if (type == Settings && (flags & Acknowledged) == 0)
            {
                await _tls.WriteAsync(FrameOf((Settings, Acknowledged, 0), []), Cancelled);
            }
            else if (stream == streamId && type == ResetStream)
            {
                return new TlsAnswer(null, null, BinaryPrimitives.ReadUInt32BigEndian(payload));
            }
            else if (type == GoAway)
            {
                // the session ended before any answer, the stream with it: its code after the last
                // stream id
                return new TlsAnswer(null, null, null, BinaryPrimitives.ReadUInt32BigEndian(payload.AsSpan(4)));
            }
            else if (stream == streamId && type == Headers)
            {
                _isEnded = (flags & EndStream) != 0;

                return new HeaderBlock(payload).Answer();
            }
        }
    }

    // definition

    /// <summary>A socket connected to the port given and its TLS shaken hands, offering the protocol given.</summary>
    public static async Task<TlsWire> Open(int port, (X509Certificate2 Certificate, SslApplicationProtocol Protocol) tls)
    {
        var tcp = new TcpClient();

        try
        {
            await tcp.ConnectAsync(IPAddress.Loopback, port, Cancelled);

            var stream = new SslStream(tcp.GetStream());

            await stream.AuthenticateAsClientAsync(new SslClientAuthenticationOptions
            {
                TargetHost = "127.0.0.1",
                ApplicationProtocols = [tls.Protocol],
                RemoteCertificateValidationCallback = (_, certificate, _, _) =>
                {
                    return certificate is not null && certificate.GetCertHashString() == tls.Certificate.GetCertHashString();
                },
            }, Cancelled);
            Assert.Equal(tls.Protocol, stream.NegotiatedApplicationProtocol);

            return new TlsWire(tcp, stream);
        }
        catch
        {
            tcp.Dispose();

            throw;
        }
    }

    /// <summary>
    /// One request over HTTP/2, of the fields given after <c>:method</c>, <c>:scheme</c> and
    /// <c>:path</c>, each but one the fields given name, its stream ended with its head: what its
    /// stream was answered, its status and its mark, or the code its stream was reset with, or its
    /// session ended with before any answer.
    /// </summary>
    public async Task<TlsAnswer> Ask(IReadOnlyList<(string Name, string Value)> fields)
    {
        await Begin();

        return await AskNext(fields);
    }

    /// <summary>
    /// One request over HTTP/2 as <see cref="Ask"/> sends it, its stream left open after its head, a
    /// body it declares never coming: what its stream was answered, or reset or ended with.
    /// </summary>
    public async Task<TlsAnswer> AskOpen(IReadOnlyList<(string Name, string Value)> fields)
    {
        await Begin();

        return await Asked(fields, EndHeaders);
    }

    /// <summary>
    /// One request over HTTP/2 as <see cref="AskOpen"/> sends it, its stream left open, nothing read of
    /// what comes: what <see cref="Send"/>, <see cref="Next"/> and <see cref="EndOf"/> take on.
    /// </summary>
    public async Task Withhold(IReadOnlyList<(string Name, string Value)> fields)
    {
        await Begin();
        await Headed(fields, EndHeaders);
    }

    /// <summary>
    /// The stream <see cref="AskOpen"/> left open ended by an empty DATA frame: what it was answered
    /// next, or reset or ended with.
    /// </summary>
    public async Task<TlsAnswer> EndOpen()
    {
        var streamId = _nextStream - 2;

        await _tls.WriteAsync(FrameOf((Data, EndStream, streamId), []), Cancelled);

        return await AnswerOf(streamId);
    }

    /// <summary>
    /// A DATA frame of the bytes given on the stream left open last, which it ends
    /// when <paramref name="isLast"/>.
    /// </summary>
    public async Task Send(byte[] data, bool isLast)
    {
        await _tls.WriteAsync(FrameOf((Data, isLast ? EndStream : (byte)0, _nextStream - 2), data), Cancelled);
    }

    /// <summary>
    /// The stream left open last ended by a trailer section of the fields given (RFC 9113 §8.1): what it
    /// was answered next, or reset or ended with.
    /// </summary>
    public async Task<TlsAnswer> EndWithTrailers(IReadOnlyList<(string Name, string Value)> trailers)
    {
        var streamId = _nextStream - 2;

        await _tls.WriteAsync(FrameOf((Headers, EndStream | EndHeaders, streamId), BlockOf(trailers)), Cancelled);

        return await AnswerOf(streamId);
    }

    /// <summary>What the stream left open last was answered next, a 100 among it.</summary>
    public async Task<TlsAnswer> Next()
    {
        return await AnswerOf(_nextStream - 2);
    }

    /// <summary>
    /// What came of the stream left open last past its answer's HEADERS, its client's
    /// side never ended: whether its answer came whole, and the code a RST_STREAM reset it with, read
    /// within the bound given.
    /// </summary>
    public async Task<TlsEnd> EndOf(TimeSpan within)
    {
        var streamId = _nextStream - 2;
        var isWhole = _isEnded;

        using var bound = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);

        bound.CancelAfter(within);

        while (await ReadFrameWithin(bound.Token) is { } frame)
        {
            var (type, flags, stream, payload) = frame;

            if (type == Settings && (flags & Acknowledged) == 0)
            {
                await _tls.WriteAsync(FrameOf((Settings, Acknowledged, 0), []), Cancelled);
            }
            else if (stream == streamId && type == Data)
            {
                isWhole |= (flags & EndStream) != 0;
            }
            else if (stream == streamId && type == ResetStream)
            {
                return new TlsEnd(isWhole, BinaryPrimitives.ReadUInt32BigEndian(payload));
            }
            else if (type == GoAway)
            {
                return new TlsEnd(isWhole, null);
            }
        }

        return new TlsEnd(isWhole, null);
    }

    /// <summary>
    /// A request of the fields and the body given on the session's next stream, nothing read of what
    /// comes: its stream, which <see cref="Taken"/> follows beside the session's others.
    /// </summary>
    public async Task<int> Post(IReadOnlyList<(string Name, string Value)> fields, byte[] body)
    {
        if (_nextStream == 1)
        {
            await Begin();
        }

        var stream = await Headed(fields, EndHeaders);

        for (var at = 0; at + FrameBytes < body.Length; at += FrameBytes)
        {
            await Send(body[at..(at + FrameBytes)], false);
        }

        await Send(body[^(body.Length == 0 ? 0 : ((body.Length - 1) % FrameBytes) + 1)..], true);

        return stream;
    }

    /// <summary>
    /// The octets given added to the window of the stream given, the session's when 0 (RFC 9113
    /// §6.9). What <see cref="Taken"/> reads gives none back by itself.
    /// </summary>
    public async Task Widen(int stream, int octets)
    {
        var increment = new byte[4];

        BinaryPrimitives.WriteInt32BigEndian(increment, octets);
        await _tls.WriteAsync(FrameOf((WindowUpdate, 0, stream), increment), Cancelled);
    }

    /// <summary>
    /// The first stream of the session of which the condition given holds, as its frames are read:
    /// what came of it so far. A session that ends, or the bound given past, fails.
    /// </summary>
    public async Task<TlsStream> Taken(Func<TlsStream, bool> condition, TimeSpan within)
    {
        using var bound = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);

        bound.CancelAfter(within);

        while (await ReadFrameWithin(bound.Token) is { } frame)
        {
            var (type, flags, number, payload) = frame;

            Assert.True(type != GoAway, "the session ended");

            if (type is not (Data or ResetStream))
            {
                continue;
            }

            var before = _streams.GetValueOrDefault(number) ?? new TlsStream(number, 0, false, null);
            var after = type == Data
                ? before with { Octets = before.Octets + payload.Length, IsWhole = before.IsWhole || (flags & EndStream) != 0 }
                : before with { Reset = BinaryPrimitives.ReadUInt32BigEndian(payload) };

            _streams[number] = after;

            if (condition(after))
            {
                return after;
            }
        }

        throw new TimeoutException($"nothing of the kind came within {within}: {string.Join(", ", _streams.Values)}");
    }

    /// <summary>A POST on the next client stream of the same HTTP/2 session.</summary>
    public async Task<TlsAnswer> AskNext(IReadOnlyList<(string Name, string Value)> fields)
    {
        return await Asked(fields, EndStream | EndHeaders);
    }

    /// <summary>One request over HTTP/1.1, its head as given: the status it was answered.</summary>
    public async Task<int> AskHead(string head)
    {
        await _tls.WriteAsync(Encoding.ASCII.GetBytes(head), Cancelled);

        var line = new List<byte>();

        while (line.Count < 2 || line[^2] != '\r' || line[^1] != '\n')
        {
            line.Add((await ReadExactly(1))[0]);
        }

        return int.Parse(Encoding.ASCII.GetString([.. line]).Split(' ')[1], CultureInfo.InvariantCulture);
    }

    public async ValueTask DisposeAsync()
    {
        await _tls.DisposeAsync();
        _tcp.Dispose();
    }

    // a response's header block, read as RFC 7541 writes one, its status and its mark kept
    private sealed class HeaderBlock(byte[] bytes)
    {
        private int _at;

        // an integer of the prefix given, and the octets that continue it (RFC 7541 §5.1)
        private int Integer(int prefix)
        {
            var most = (1 << prefix) - 1;
            var value = bytes[_at] & most;

            _at += 1;

            if (value < most)
            {
                return value;
            }

            for (var shift = 0; ; shift += 7)
            {
                var next = bytes[_at];

                _at += 1;
                value += (next & 0x7F) << shift;

                if ((next & 0x80) == 0)
                {
                    return value;
                }
            }
        }

        // a string literal (RFC 7541 §5.2): Kestrel writes none Huffman-coded
        private string Text()
        {
            Assert.True((bytes[_at] & 0x80) == 0, "a Huffman-coded string");

            var length = Integer(7);
            var text = Encoding.ASCII.GetString(bytes, _at, length);

            _at += length;

            return text;
        }

        public TlsAnswer Answer()
        {
            int? status = null;
            string? refusal = null;

            while (_at < bytes.Length)
            {
                var first = bytes[_at];

                if ((first & 0x80) != 0)
                {
                    // an indexed field: a status the static table holds, or one of no matter here
                    status = StaticStatuses.TryGetValue(Integer(7), out var indexed) ? indexed : status;

                    continue;
                }

                if ((first & 0xE0) == 0x20)
                {
                    // a dynamic table size update
                    Integer(5);

                    continue;
                }

                var index = Integer((first & 0x40) != 0 ? 6 : 4);
                var name = index == 0 ? Text() : StaticStatuses.ContainsKey(index) ? ":status" : $"#{index}";
                var value = Text();

                if (name == ":status")
                {
                    status = int.Parse(value, CultureInfo.InvariantCulture);
                }
                else if (name == HostsAndOrigins.RefusalHeader)
                {
                    refusal = value;
                }
            }

            return new TlsAnswer(status, refusal, null);
        }
    }
}
