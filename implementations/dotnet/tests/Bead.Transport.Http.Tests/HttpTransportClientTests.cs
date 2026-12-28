using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Authentication;
using System.Text;
using System.Threading.Channels;
using Bead.Tests;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Transport.Http.Tests;

/// <summary>
/// <see cref="HttpTransportClient"/>, against a transport server on Kestrel and against a handler of
/// the tests' own, the TypeScript side's fake fetch, which answers each exchange as its test says:
/// how it draws its connection, settles its sends, closes, and listens.
/// </summary>
public sealed partial class HttpTransportClientTests
{
    // docs/support.md
    [Fact]
    public async Task Dials_a_port_that_Fetch_blocks_as_its_platform_does()
    {
        using var listener = BlockedPorts.Listen();
        await using var client = new HttpTransportClient(NotListening);
        var accepting = listener.AcceptTcpClientAsync(Cancelled).AsTask();
        var connecting = client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = ((IPEndPoint)listener.LocalEndpoint).Port, CancellationToken = Cancelled });

        // reached: its peer closes the socket at once
        (await accepting.WaitAsync(Patience, Cancelled)).Dispose();
        await Assert.ThrowsAnyAsync<Exception>(() =>
        {
            return connecting.WaitAsync(Patience, Cancelled);
        });
    }

    // docs/support.md
    [Fact]
    public async Task Dials_an_IPv4_mapped_address_as_its_platform_does()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        await using var client = new HttpTransportClient(NotListening);

        listener.Start();

        var refused = await Assert.ThrowsAnyAsync<Exception>(() =>
        {
            return client.Connect(new HttpTransportClientConnectOptions { Host = "::ffff:127.0.0.1", Port = ((IPEndPoint)listener.LocalEndpoint).Port, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        });

        // ! .NET keeps an IPv6 socket to IPv6 on every platform: none it opens reaches an IPv4 node
        Assert.IsType<SocketException>(refused.GetBaseException());
        Assert.False(listener.Pending());
    }

    [Fact]
    public async Task Uses_HTTP_1_1_against_a_TLS_server_that_offers_HTTP_2_too()
    {
        using var certificate = Pki.Serving("server");
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        async Task<(SslApplicationProtocol Protocol, List<string> Requests)> Serve()
        {
            using var peer = await listener.AcceptTcpClientAsync(Cancelled);
            using var secure = new SslStream(peer.GetStream());
            await secure.AuthenticateAsServerAsync(new SslServerAuthenticationOptions
            {
                ServerCertificate = certificate,
                ApplicationProtocols = [SslApplicationProtocol.Http2, SslApplicationProtocol.Http11],
            }, Cancelled);
            using var reader = new StreamReader(secure, Encoding.ASCII, leaveOpen: true);
            var requests = new List<string>();
            for (var index = 0; index < 2; index += 1)
            {
                requests.Add(await reader.ReadLineAsync(Cancelled) ?? "");
                while (!string.IsNullOrEmpty(await reader.ReadLineAsync(Cancelled)))
                {
                }
                var answer = index == 0
                    ? $"HTTP/1.1 201 Created\r\n{HttpTransport.ConnectionTokenHeader}: {Token}\r\nContent-Length: 0\r\n\r\n"
                    : "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n";
                await secure.WriteAsync(Encoding.ASCII.GetBytes(answer), Cancelled);
            }
            return (secure.NegotiatedApplicationProtocol, requests);
        }
        var serving = Serve();
        await using var client = new HttpTransportClient(NotListening with { Tls = new TlsOptions { Authorities = Pki.Read("root.pem") } });
        await client.Connect(new HttpTransportClientConnectOptions
        {
            Host = Host,
            Port = ((IPEndPoint)listener.LocalEndpoint).Port,
            Secured = true,
            CancellationToken = Cancelled,
        }).WaitAsync(Patience, Cancelled);
        await client.CloseConnection().WaitAsync(Patience, Cancelled);
        var observed = await serving.WaitAsync(Patience, Cancelled);

        Assert.Equal(default, observed.Protocol);
        Assert.Equal(["POST /bead HTTP/1.1", "DELETE /bead HTTP/1.1"], observed.Requests);
    }

    // constants

    private const string Host = "127.0.0.1";

    // a bearer credential, RFC 6750's own example, its auth-scheme included
    private const string Bearer = "Bearer mF_9.B5f-4.1JqM";

    // the words of a host's refusal, which name nothing of it (spec 13.4)
    private const string NoHost = "the host given is no host name a client dials";

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    private static readonly TimeSpan Millisecond = TimeSpan.FromMilliseconds(1);

    // the whole of each wait after a listen lost, in seconds, from the second loss on
    private static readonly int[] WholeRetries = [1, 2, 4, 8, 16, 30, 30, 30];

    private static readonly string Token = new('T', 22);

    private static readonly HttpTransportClientOptions NotListening = new() { IsListening = false };

    // Fetch's redirect statuses: a 300 and a 304 are none
    private static readonly int[] Redirects = [301, 302, 303, 307, 308];

    // what passes an exchange on to a server, as a proxy would, and follows nothing
    private static readonly HttpClient Forwarder = new(new SocketsHttpHandler { AllowAutoRedirect = false }) { Timeout = Timeout.InfiniteTimeSpan };

    private static readonly IReadOnlyDictionary<string, string> Bead = new Dictionary<string, string>
    {
        ["content-type"] = HttpTransport.MediaType,
    };

    // helpers

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    private static async Task<T> Next<T>(Channel<T> channel)
    {
        return await channel.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled);
    }

    // ! a bind of port 0 draws a port free on its own family only, which another test's listener may
    // hold on the other loopback. A localhost name's connect tries the IPv4 one first and reaches
    // that listener. The server starts on the loopback given, on a port drawn free on both, and the
    // other loopback keeps that port held, bound and not listening, until disposed
    private static async Task<ClosedPort> StartedAloneOn(HttpTransportServer server, string address)
    {
        var other = address == "::1" ? IPAddress.Loopback : IPAddress.IPv6Loopback;

        for (var attempt = 0; ; attempt += 1)
        {
            var held = new ClosedPort(other);

            try
            {
                await server.Start(new TransportServerStartOptions { Address = address, Port = held.Port, CancellationToken = Cancelled });

                return held;
            }
            catch (Exception reason) when (Loopbacks.IsInUse(reason) && attempt < 64)
            {
                // taken on the loopback given: another draw
                held.Dispose();
            }
            catch
            {
                held.Dispose();

                throw;
            }
        }
    }

    private static async Task Eventually(Func<bool> condition)
    {
        for (var tries = 0; tries < 500 && !condition(); tries += 1)
        {
            await Task.Delay(10, Cancelled);
        }

        Assert.True(condition());
    }

    // each close the client raises, in order
    private static Channel<(bool WasClean, bool WasQuick)> ClosesOf(HttpTransportClient client)
    {
        var closes = Channel.CreateUnbounded<(bool, bool)>();

        client.Close += (wasClean, wasQuick) =>
        {
            closes.Writer.TryWrite((wasClean, wasQuick));
        };

        return closes;
    }

    // an envelope as the transports read it: its layout, its kind, its call id, and extra bytes
    private static byte[] EnvelopeOf(EnvelopeKind kind, (uint CallId, int Extra) shape)
    {
        var bytes = new byte[8 + shape.Extra];

        Array.Fill(bytes, (byte)3);
        bytes[0] = 0xa1;
        bytes[1] = (byte)kind;
        BinaryPrimitives.WriteUInt32BigEndian(bytes.AsSpan(4), shape.CallId);

        return bytes;
    }

    // what a listen brings back of the envelopes: each after its length in 4 bytes
    private static byte[] BatchOf(params byte[][] envelopes)
    {
        return [.. envelopes.SelectMany((envelope) =>
        {
            var length = new byte[4];

            BinaryPrimitives.WriteUInt32BigEndian(length, (uint)envelope.Length);

            return length.Concat(envelope);
        })];
    }

    private static Answer Batch(int first, params byte[][] envelopes)
    {
        return new Answer
        {
            Status = 200,
            Body = BatchOf(envelopes),
            Headers = new Dictionary<string, string>
            {
                ["content-type"] = HttpTransport.BatchMediaType,
                [HttpTransport.SequenceHeader] = first.ToString(CultureInfo.InvariantCulture),
            },
        };
    }

    // the 201 that draws a connection, its token given, its listen said back when told
    private static Answer DrawnOf(bool isListening)
    {
        var headers = new Dictionary<string, string> { [HttpTransport.ConnectionTokenHeader] = Token };

        if (isListening)
        {
            headers[HttpTransport.ListenHeader] = "?1";
        }

        return new Answer { Status = 201, Headers = headers };
    }

    // what a client tells as its connection ends, in order: each error by its type and its message,
    // then its close
    private static List<string> EndOf(HttpTransportClient client)
    {
        var told = new List<string>();

        client.Error += (reason) =>
        {
            lock (told)
            {
                told.Add($"{reason.GetType().Name}: {reason.Message}");
            }
        };
        client.Close += (wasClean, wasQuick) =>
        {
            lock (told)
            {
                told.Add($"close {wasClean} {wasQuick}");
            }
        };

        return told;
    }

    // the method of each call a handler took, in order
    private static List<HttpMethod> MethodsOf(Fetch fetch)
    {
        return [.. fetch.Calls.Select((call) =>
        {
            return call.Method;
        })];
    }

    private static string[] Told(List<string> told)
    {
        lock (told)
        {
            return [.. told];
        }
    }

    // an envelope past the client's bound, as its Error tells it, then its close
    private static string[] PastOf(int maximumBodyBytes)
    {
        return [string.Create(CultureInfo.InvariantCulture, $"InvalidDataException: the connection is closed: an envelope past its maximumBodyBytes, {maximumBodyBytes} bytes"), "close False False"];
    }

    // a batch that does not read, as its Error tells it, then its close
    private static string[] UnreadOf(string why)
    {
        return [$"InvalidDataException: the connection is closed: a batch that does not read, {why}", "close False False"];
    }

    private static Answer RefusalOf(int status, string refusal)
    {
        return new Answer { Status = status, Headers = new Dictionary<string, string> { [HttpTransport.RefusalHeader] = refusal } };
    }

    // a refusal busy, and how long its Retry-After asks to be waited
    private static Answer BusyOf(int status, string retryAfter)
    {
        return new Answer
        {
            Status = status,
            Headers = new Dictionary<string, string> { [HttpTransport.RefusalHeader] = HttpRefusals.Busy, ["retry-after"] = retryAfter },
        };
    }

    // a wait armed on the clock, of the delay given, those armed before it passed over
    private static async Task ArmedFor(ObservedClock clock, TimeSpan delay)
    {
        var watch = System.Diagnostics.Stopwatch.StartNew();

        while (watch.Elapsed < Patience)
        {
            if (clock.Armed.TryDequeue(out var armed))
            {
                if (armed == delay)
                {
                    return;
                }

                continue;
            }

            await Task.Delay(TimeSpan.FromMilliseconds(5), Cancelled);
        }

        Assert.Fail($"no wait of {delay} armed");
    }

    // a client that listens, its waits on a clock of the test's own
    private static HttpTransportClientOptions ListeningOn(FakeTimeProvider time)
    {
        return new HttpTransportClientOptions { Clock = time };
    }

    // a client on a scripted handler, connected: its first call drew the connection, the listen said
    // back when it listens
    private static async Task<Faked> ConnectFake(HttpTransportClientOptions options, Fetch? given = null)
    {
        var fetch = given ?? new Fetch();
        var faked = new Faked(new HttpTransportClient(options with { Handler = fetch }), fetch);
        var connecting = faked.Client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, CancellationToken = Cancelled });

        if (!fetch.IsResponding)
        {
            (await fetch.CallOf(0)).Answer(DrawnOf(options.IsListening));
        }

        await connecting.WaitAsync(Patience, Cancelled);

        return faked;
    }

    // a client on a scripted handler whose connect drew nothing: it failed, ending Closed, and its
    // target is the one a reconnection takes
    private static async Task<Faked> ConnectRefused(HttpTransportClientOptions options)
    {
        var fetch = new Fetch();
        var faked = new Faked(new HttpTransportClient(options with { Handler = fetch }), fetch);
        var connecting = faked.Client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, CancellationToken = Cancelled });

        (await fetch.CallOf(0)).Answer(new Answer { Status = 503 });
        await Assert.ThrowsAsync<HttpRequestException>(() =>
        {
            return connecting.WaitAsync(Patience, Cancelled);
        });

        return faked;
    }

    // the same wait after every failed attempt
    private static TransportClientReconnectDelay DelayOf(TimeSpan delay)
    {
        return new TransportClientReconnectDelay(delay);
    }

    // a handler on which every listen is lost: it draws a listening connection, and takes its DELETE
    private static Fetch LosingFetch()
    {
        return new Fetch((call) =>
        {
            if (call.Method == HttpMethod.Get)
            {
                throw new HttpRequestException("fetch failed");
            }

            return call.Method == HttpMethod.Post ? DrawnOf(true) : new Answer { Status = 204 };
        });
    }

    private static int ListensOf(Fetch fetch)
    {
        return fetch.Calls.Count((call) =>
        {
            return call.Method == HttpMethod.Get;
        });
    }

    // a redirect to `target`, marked when told
    private static Task<byte[]> RedirectOf(int status, (Raw Target, string? Mark) to)
    {
        var mark = to.Mark is { } refusal ? $"{HttpTransport.RefusalHeader}: {refusal}\r\n" : "";

        return Task.FromResult(Encoding.ASCII.GetBytes($"HTTP/1.1 {status} Redirect\r\nLocation: http://{Host}:{to.Target.Port}/bead\r\n{mark}Content-Length: 0\r\nConnection: close\r\n\r\n"));
    }

    // what a server answers an exchange, written back whole, each on a connection of its own
    private static async Task<byte[]> ForwardedTo(int port, (Asked Asked, CancellationToken Token) exchange)
    {
        var (asked, token) = exchange;
        using var request = new HttpRequestMessage(new HttpMethod(asked.Method), $"http://{Host}:{port}{asked.Path}");

        if (asked.Method == "POST")
        {
            request.Content = new ByteArrayContent(asked.Body);
        }

        foreach (var (name, value) in asked.Headers)
        {
            if (name.Equals("content-type", StringComparison.OrdinalIgnoreCase))
            {
                request.Content?.Headers.TryAddWithoutValidation(name, value);
            }
            else if (!(name.Equals("host", StringComparison.OrdinalIgnoreCase) || name.Equals("content-length", StringComparison.OrdinalIgnoreCase) || name.Equals("connection", StringComparison.OrdinalIgnoreCase)))
            {
                request.Headers.TryAddWithoutValidation(name, value);
            }
        }

        using var response = await Forwarder.SendAsync(request, token);
        var body = await response.Content.ReadAsByteArrayAsync(token);
        var head = new StringBuilder().Append(CultureInfo.InvariantCulture, $"HTTP/1.1 {(int)response.StatusCode} Forwarded\r\n");

        foreach (var (name, values) in response.Headers.Concat(response.Content.Headers))
        {
            if (name is not ("Transfer-Encoding" or "Connection" or "Content-Length" or "Keep-Alive"))
            {
                foreach (var value in values)
                {
                    head.Append(CultureInfo.InvariantCulture, $"{name}: {value}\r\n");
                }
            }
        }

        head.Append(CultureInfo.InvariantCulture, $"Content-Length: {body.Length}\r\nConnection: close\r\n\r\n");

        return [.. Encoding.Latin1.GetBytes(head.ToString()), .. body];
    }

    // a place a redirect names, which answers what a following client asks it as a server would:
    // a connection drawn, an answer to a send, a batch to a listen
    private static Raw Elsewhere()
    {
        return new Raw((asked, _) =>
        {
            var isDrawn = asked.Headers.ContainsKey(HttpTransport.ConnectionTokenHeader);
            var envelope = EnvelopeOf(EnvelopeKind.Result, (1, 0));
            var (head, body) = (isDrawn, asked.Method) switch
            {
                (false, _) => ($"201 Created\r\n{HttpTransport.ConnectionTokenHeader}: {Token}\r\n{HttpTransport.ListenHeader}: ?1", Array.Empty<byte>()),
                (true, "GET") => ($"200 OK\r\nContent-Type: {HttpTransport.BatchMediaType}\r\n{HttpTransport.SequenceHeader}: 1", BatchOf(envelope)),
                (true, "POST") => ($"200 OK\r\nContent-Type: {HttpTransport.MediaType}", envelope),
                _ => ("204 No Content", Array.Empty<byte>()),
            };

            return Task.FromResult<byte[]>([.. Encoding.ASCII.GetBytes($"HTTP/1.1 {head}\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n"), .. body]);
        });
    }

    // a client on its own handler, or the one given, and what it hears
    private static (HttpTransportClient Client, Channel<byte[]> Heard) HearingClient(HttpTransportClientOptions options)
    {
        var client = new HttpTransportClient(options);
        var heard = Channel.CreateUnbounded<byte[]>();

        client.Message += (message) =>
        {
            heard.Writer.TryWrite(message.Bytes.ToArray());
        };

        return (client, heard);
    }

    // how long the client waited before it listened again past `made` calls: the clock moved a
    // millisecond at a time until it did
    private static TimeSpan WaitedFor((Fetch Fetch, int Made) listening, FakeTimeProvider time)
    {
        var waited = TimeSpan.Zero;

        while (listening.Fetch.Count == listening.Made && waited < TimeSpan.FromMinutes(1))
        {
            time.Advance(Millisecond);
            waited += Millisecond;
        }

        return waited;
    }

    private sealed class ObservedClock(FakeTimeProvider time) : TimeProvider
    {
        public ConcurrentQueue<TimeSpan> Armed { get; } = new();

        public override long TimestampFrequency
        {
            get
            {
                return time.TimestampFrequency;
            }
        }

        public override DateTimeOffset GetUtcNow()
        {
            return time.GetUtcNow();
        }

        public override long GetTimestamp()
        {
            return time.GetTimestamp();
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            if (dueTime > TimeSpan.Zero)
            {
                Armed.Enqueue(dueTime);
            }

            return time.CreateTimer(callback, state, dueTime, period);
        }
    }

    /// <summary>What a scripted exchange answers: the TypeScript side's fake response.</summary>
    private sealed record Answer
    {
        public required int Status { get; init; }

        public IReadOnlyDictionary<string, string> Headers { get; init; } = new Dictionary<string, string>();

        public byte[] Body { get; init; } = [];

        // none at all, as a 204's
        public bool IsBodiless { get; init; }

        // its body never comes whole: reading it fails
        public bool IsBodyLost { get; init; }

        // its body, once this settles: the head comes first
        public Task<byte[]>? Later { get; init; }

        // its body as a stream reads it, a piece each read, then cut by `Cut` when given
        public IReadOnlyList<byte[]>? Pieces { get; init; }

        public Exception? Cut { get; init; }

        // a supplied answer can fail while its content headers compute their length
        public Exception? LengthFailure { get; init; }

        // settled once its body is read at all
        public TaskCompletionSource? Read { get; init; }

        // a response disposed just before Connecting keeps its drawn connection
        public Action? OnDisposed { get; init; }

        public HttpResponseMessage ResponseOf()
        {
            var response = new HttpResponseMessage((HttpStatusCode)Status);

            if (!IsBodiless && Status != 204)
            {
                response.Content = new ScriptedBody(this);
            }

            foreach (var (name, value) in Headers)
            {
                if (name is "content-type" or "content-length")
                {
                    response.Content.Headers.TryAddWithoutValidation(name, value);
                }
                else
                {
                    response.Headers.TryAddWithoutValidation(name, value);
                }
            }

            return response;
        }
    }

    /// <summary>A scripted body, of no length unless its headers declare one.</summary>
    private sealed class ScriptedBody(Answer answer) : HttpContent
    {
        private Action? _onDisposed = answer.OnDisposed;

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                Interlocked.Exchange(ref _onDisposed, null)?.Invoke();
            }

            base.Dispose(disposing);
        }

        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            await using var pieces = await CreateContentReadStreamAsync();

            await pieces.CopyToAsync(stream);
        }

        protected override Task<Stream> CreateContentReadStreamAsync()
        {
            answer.Read?.TrySetResult();

            return Task.FromResult<Stream>(new PieceStream(answer));
        }

        protected override bool TryComputeLength(out long length)
        {
            if (answer.LengthFailure is { } failure)
            {
                throw failure;
            }
            length = 0;

            return false;
        }
    }

    /// <summary>A scripted body as it is read: a piece each read, whatever was asked.</summary>
    private sealed class PieceStream(Answer answer) : Stream
    {
        private Queue<byte[]>? _queue;
        private ReadOnlyMemory<byte> _rest;

        public override bool CanRead
        {
            get
            {
                return true;
            }
        }

        public override bool CanSeek
        {
            get
            {
                return false;
            }
        }

        public override bool CanWrite
        {
            get
            {
                return false;
            }
        }

        public override long Length
        {
            get
            {
                throw new NotSupportedException();
            }
        }

        public override long Position
        {
            get
            {
                throw new NotSupportedException();
            }

            set
            {
                throw new NotSupportedException();
            }
        }

        // what came already is read whatever the token says, as a socket's buffer is
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (answer.IsBodyLost)
            {
                throw new IOException("terminated");
            }

            if (_rest.IsEmpty)
            {
                _queue ??= new Queue<byte[]>(answer.Pieces ?? [await (answer.Later ?? Task.FromResult(answer.Body)).WaitAsync(cancellationToken)]);

                if (!_queue.TryDequeue(out var piece))
                {
                    return answer.Cut is { } cut ? throw cut : 0;
                }

                _rest = piece;
            }

            var taken = Math.Min(buffer.Length, _rest.Length);

            _rest[..taken].CopyTo(buffer);
            _rest = _rest[taken..];

            return taken;
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            throw new NotSupportedException();
        }

        public override void Flush()
        {
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            throw new NotSupportedException();
        }

        public override void SetLength(long value)
        {
            throw new NotSupportedException();
        }

        public override void Write(byte[] buffer, int offset, int count)
        {
            throw new NotSupportedException();
        }
    }

    /// <summary>One exchange a client made, as the handler took it, and answered as its test says.</summary>
    private sealed class Call
    {
        // continuations inline: an answer is heard as it is given
        private readonly TaskCompletionSource<HttpResponseMessage> _answered = new();
        private readonly TaskCompletionSource _aborted = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly CancellationToken _token;

        public Call(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            cancellationToken.Register(() =>
            {
                _aborted.TrySetResult();
            });
            Method = request.Method;
            Uri = request.RequestUri?.ToString() ?? "";
            ConnectionToken = HeaderOf(request, HttpTransport.ConnectionTokenHeader);
            Listen = HeaderOf(request, HttpTransport.ListenHeader);
            After = HeaderOf(request, HttpTransport.AfterHeader);
            Wait = HeaderOf(request, HttpTransport.WaitHeader);
            Authorization = HeaderOf(request, "Authorization");
            _token = cancellationToken;

            if (request.Content is { } content)
            {
                using var stream = content.ReadAsStream(cancellationToken);
                using var copy = new MemoryStream();

                stream.CopyTo(copy);
                Body = copy.ToArray();
            }
        }

        public HttpMethod Method { get; }

        public string Uri { get; }

        public string? ConnectionToken { get; }

        public string? Listen { get; }

        // a listen's counts, in their fields
        public string? After { get; }

        public string? Wait { get; }

        public string? Authorization { get; }

        public byte[]? Body { get; }

        public bool IsAborted
        {
            get
            {
                return _token.IsCancellationRequested;
            }
        }

        // settles once its token is cancelled, which a client does without waiting for it
        public Task Aborted
        {
            get
            {
                return _aborted.Task;
            }
        }

        public Task<HttpResponseMessage> Answered
        {
            get
            {
                return _answered.Task;
            }
        }

        public void Answer(Answer answer)
        {
            _answered.TrySetResult(answer.ResponseOf());
        }

        // as a network that failed
        public void Fail(Exception? reason = null)
        {
            _answered.TrySetException(reason ?? new HttpRequestException("fetch failed"));
        }

        private static string? HeaderOf(HttpRequestMessage request, string name)
        {
            return request.Headers.TryGetValues(name, out var values) ? values.FirstOrDefault() : null;
        }
    }

    /// <summary>
    /// What a client's exchanges go through: the TypeScript side's fake fetch. Each call waits for
    /// the answer its test gives, or for its token, but a DELETE, answered 204 at once unless held;
    /// one built with <c>respond</c> answers each call at once.
    /// </summary>
    private sealed class Fetch(Func<Call, Answer>? respond = null) : HttpMessageHandler
    {
        private readonly List<Call> _calls = [];
        private readonly List<TaskCompletionSource<Call>> _made = [];

        // a DELETE waits for its answer, as any other call
        public bool IsDeleteHeld { get; init; }

        // what a call is answered with comes back even once its token was cancelled, as a response
        // read before the cancel came
        public bool IsDeaf { get; init; }

        // what it registers on the token of each send
        public Action? OnCut { get; init; }

        public bool IsResponding
        {
            get
            {
                return respond is not null;
            }
        }

        public IReadOnlyList<Call> Calls
        {
            get
            {
                lock (_calls)
                {
                    return [.. _calls];
                }
            }
        }

        public int Count
        {
            get
            {
                lock (_calls)
                {
                    return _calls.Count;
                }
            }
        }

        // the call of rank `index`, once made
        public Task<Call> CallOf(int index)
        {
            lock (_calls)
            {
                return MadeOf(index).Task.WaitAsync(Patience, Cancelled);
            }
        }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var call = new Call(request, cancellationToken);

            if (OnCut is not null && Count > 0 && call.Method == HttpMethod.Post)
            {
                cancellationToken.Register(OnCut);
            }

            lock (_calls)
            {
                _calls.Add(call);
                MadeOf(_calls.Count - 1).TrySetResult(call);
            }

            if (respond is not null)
            {
                try
                {
                    return Task.FromResult(respond(call).ResponseOf());
                }
                catch (HttpRequestException reason)
                {
                    return Task.FromException<HttpResponseMessage>(reason);
                }
            }

            if (call.Method == HttpMethod.Delete && !IsDeleteHeld)
            {
                call.Answer(new Answer { Status = 204 });
            }

            return IsDeaf ? call.Answered : call.Answered.WaitAsync(cancellationToken);
        }

        protected override void Dispose(bool disposing)
        {
            foreach (var call in Calls)
            {
                call.Fail(new ObjectDisposedException(nameof(Fetch)));
            }

            base.Dispose(disposing);
        }

        private TaskCompletionSource<Call> MadeOf(int index)
        {
            while (_made.Count <= index)
            {
                _made.Add(new TaskCompletionSource<Call>(TaskCreationOptions.RunContinuationsAsynchronously));
            }

            return _made[index];
        }
    }

    /// <summary>A client on a scripted handler: what it heard, and how it closed.</summary>
    private sealed class Faked : IAsyncDisposable
    {
        private readonly List<byte[]> _heard = [];

        public Faked(HttpTransportClient client, Fetch fetch)
        {
            Client = client;
            Fetch = fetch;
            Closes = ClosesOf(client);
            client.Message += (message) =>
            {
                lock (_heard)
                {
                    _heard.Add(message.Bytes.ToArray());
                }
            };
        }

        public HttpTransportClient Client { get; }

        public Fetch Fetch { get; }

        public Channel<(bool WasClean, bool WasQuick)> Closes { get; }

        public List<byte[]> Heard
        {
            get
            {
                lock (_heard)
                {
                    return [.. _heard];
                }
            }
        }

        public Task<(bool WasClean, bool WasQuick)> Closed()
        {
            return Next(Closes);
        }

        public async ValueTask DisposeAsync()
        {
            await Client.DisposeAsync();
            Fetch.Dispose();
        }
    }

    /// <summary>A transport server on a free port, and the connections it drew and closed, in order.</summary>
    private sealed class Started : IAsyncDisposable
    {
        private Started(HttpTransportServerOptions? options)
        {
            Server = new HttpTransportServer(options);
            Server.Connection += (connectionHandle) =>
            {
                Connections.Writer.TryWrite(connectionHandle);
            };
            Server.Close += (wasClean, connectionHandle) =>
            {
                Closes.Writer.TryWrite((wasClean, connectionHandle));
            };
        }

        public HttpTransportServer Server { get; }

        public int Port { get; private set; }

        public Channel<string> Connections { get; } = Channel.CreateUnbounded<string>();

        public Channel<(bool WasClean, string ConnectionHandle)> Closes { get; } = Channel.CreateUnbounded<(bool, string)>();

        public static async Task<Started> Start(HttpTransportServerOptions? options = null)
        {
            var started = new Started(options);

            started.Port = (await started.Server.Start(new TransportServerStartOptions { Address = Host, FindOpenPort = true, CancellationToken = Cancelled })).Port;

            return started;
        }

        public HttpTransportClientConnectOptions Target()
        {
            return new HttpTransportClientConnectOptions { Host = Host, Port = Port };
        }

        public ValueTask DisposeAsync()
        {
            return Server.DisposeAsync();
        }
    }

    /// <summary>
    /// A relay of the tests' own between a client and a server on this machine, each connection
    /// passed on as it came, which keeps what the client wrote: the fields the server received.
    /// </summary>
    private sealed class Tap : IAsyncDisposable
    {
        private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource _stop = new();
        private readonly List<TcpClient> _sockets = [];
        private readonly List<Task> _pumps = [];
        private readonly StringBuilder _written = new();
        private readonly int _target;
        private readonly Task _accepting;

        public Tap(int target)
        {
            _target = target;
            _listener.Start();
            _accepting = Accept();
        }

        public int Port
        {
            get
            {
                return ((IPEndPoint)_listener.LocalEndpoint).Port;
            }
        }

        // what the client wrote, every connection's in the order it came, each octet a character
        public string Written
        {
            get
            {
                lock (_written)
                {
                    return _written.ToString();
                }
            }
        }

        private async Task Accept()
        {
            try
            {
                while (true)
                {
                    var client = await _listener.AcceptTcpClientAsync(_stop.Token);
                    var server = new TcpClient();

                    lock (_sockets)
                    {
                        _sockets.Add(client);
                        _sockets.Add(server);
                    }

                    await server.ConnectAsync(IPAddress.Loopback, _target, _stop.Token);

                    // ! both taken before a pump runs: one whose end closed already shuts the other's
                    // writing down, and a socket shut down gives its stream no more
                    var (asking, answering) = (client.GetStream(), server.GetStream());

                    lock (_sockets)
                    {
                        _pumps.Add(Pump((asking, answering), true));
                        _pumps.Add(Pump((answering, asking), false));
                    }
                }
            }
            // ! a listener stopped between two accepts says it is not listening
            catch (Exception stopped) when (stopped is OperationCanceledException or ObjectDisposedException or SocketException || (stopped is InvalidOperationException && _stop.IsCancellationRequested))
            {
                return;
            }
        }

        // what one end writes, passed on to the other, kept when it is the client's
        private async Task Pump((NetworkStream From, NetworkStream To) ends, bool isKept)
        {
            var buffer = new byte[8_192];

            try
            {
                int count;

                while ((count = await ends.From.ReadAsync(buffer, _stop.Token)) > 0)
                {
                    if (isKept)
                    {
                        lock (_written)
                        {
                            _written.Append(Encoding.Latin1.GetString(buffer, 0, count));
                        }
                    }

                    await ends.To.WriteAsync(buffer.AsMemory(0, count), _stop.Token);
                }

                ends.To.Socket.Shutdown(SocketShutdown.Send);
            }
            catch (Exception ended) when (ended is IOException or OperationCanceledException or ObjectDisposedException or SocketException)
            {
                return;
            }
        }

        public async ValueTask DisposeAsync()
        {
            await _stop.CancelAsync();

            // ! its accept loop first: a listener stopped between two accepts fails the next with a
            // NullReferenceException
            await _accepting;
            _listener.Stop();

            Task[] pumps;

            lock (_sockets)
            {
                foreach (var socket in _sockets)
                {
                    socket.Dispose();
                }

                pumps = [.. _pumps];
            }

            await Task.WhenAll(pumps);
            _stop.Dispose();
        }
    }

    /// <summary>One request a raw listener took: its method, its path, its fields and its body.</summary>
    private sealed record Asked(string Method, string Path)
    {
        public required Dictionary<string, string> Headers { get; init; }

        public byte[] Body { get; init; } = [];
    }

    /// <summary>
    /// A raw listener of the tests' own, on a free port of the loopback: it reads one request on each
    /// connection, keeps it, and writes back what its test answers, closing the connection, so each
    /// exchange comes on a connection of its own.
    /// </summary>
    private sealed class Raw : IAsyncDisposable
    {
        private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource _stop = new();
        private readonly List<Asked> _asked = [];
        private readonly List<Task> _serving = [];
        private readonly Func<Asked, CancellationToken, Task<byte[]>> _answer;
        private readonly Task _accepting;

        public Raw(Func<Asked, CancellationToken, Task<byte[]>> answer)
        {
            _answer = answer;
            _listener.Start();
            _accepting = Accept();
        }

        public int Port
        {
            get
            {
                return ((IPEndPoint)_listener.LocalEndpoint).Port;
            }
        }

        // every request it took, in the order each came whole
        public IReadOnlyList<Asked> Asked
        {
            get
            {
                lock (_asked)
                {
                    return [.. _asked];
                }
            }
        }

        public int CountOf(string method)
        {
            return Asked.Count((asked) =>
            {
                return asked.Method == method;
            });
        }

        private static async Task<Asked?> Read(NetworkStream stream, CancellationToken cancellationToken)
        {
            var taken = new List<byte>();
            var buffer = new byte[8_192];
            int end;

            while ((end = Encoding.Latin1.GetString([.. taken]).IndexOf("\r\n\r\n", StringComparison.Ordinal)) < 0)
            {
                var count = await stream.ReadAsync(buffer, cancellationToken);

                if (count == 0)
                {
                    return null;
                }

                taken.AddRange(buffer.AsSpan(0, count));
            }

            var lines = Encoding.Latin1.GetString([.. taken], 0, end).Split("\r\n");
            var requestLine = lines[0].Split(' ');
            var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

            foreach (var line in lines.Skip(1))
            {
                var colon = line.IndexOf(':', StringComparison.Ordinal);

                headers[line[..colon]] = line[(colon + 1)..].Trim();
            }

            var length = headers.TryGetValue("content-length", out var declared) ? int.Parse(declared, CultureInfo.InvariantCulture) : 0;
            var body = taken.Skip(end + 4).ToList();

            while (body.Count < length)
            {
                var count = await stream.ReadAsync(buffer, cancellationToken);

                if (count == 0)
                {
                    return null;
                }

                body.AddRange(buffer.AsSpan(0, count));
            }

            return new Asked(requestLine[0], requestLine[1]) { Headers = headers, Body = [.. body] };
        }

        private async Task Accept()
        {
            try
            {
                while (true)
                {
                    var socket = await _listener.AcceptTcpClientAsync(_stop.Token);

                    lock (_serving)
                    {
                        _serving.Add(Serve(socket));
                    }
                }
            }
            // ! a listener stopped between two accepts says it is not listening
            catch (Exception stopped) when (stopped is OperationCanceledException or ObjectDisposedException or SocketException || (stopped is InvalidOperationException && _stop.IsCancellationRequested))
            {
                return;
            }
        }

        private async Task Serve(TcpClient socket)
        {
            using (socket)
            {
                try
                {
                    var stream = socket.GetStream();

                    if (await Read(stream, _stop.Token) is not { } asked)
                    {
                        return;
                    }

                    lock (_asked)
                    {
                        _asked.Add(asked);
                    }

                    await stream.WriteAsync(await _answer(asked, _stop.Token), _stop.Token);
                    socket.Client.Shutdown(SocketShutdown.Send);
                }
                catch (Exception ended) when (ended is IOException or OperationCanceledException or ObjectDisposedException or SocketException or HttpRequestException)
                {
                    return;
                }
            }
        }

        public async ValueTask DisposeAsync()
        {
            await _stop.CancelAsync();

            // ! its accept loop first: a listener stopped between two accepts fails the next with a
            // NullReferenceException
            await _accepting;
            _listener.Stop();

            Task[] serving;

            lock (_serving)
            {
                serving = [.. _serving];
            }

            await Task.WhenAll(serving);
            _stop.Dispose();
        }
    }

    /// <summary>
    /// A handler of the tests' own that follows a redirect all the same, as a platform's does: a 301,
    /// a 302 or a 303 turns a <c>POST</c> into a <c>GET</c> with no body, a 307 or a 308 keeps it,
    /// and the request moves in place to where the redirect names, its <c>Authorization</c> dropped.
    /// </summary>
    private sealed class Following : DelegatingHandler
    {
        public Following()
        {
        }

        public Following(HttpMessageHandler inner)
            : base(inner)
        {
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var response = await base.SendAsync(request, cancellationToken);
            var status = (int)response.StatusCode;

            if (!Redirects.Contains(status) || response.Headers.Location is not { } location)
            {
                return response;
            }

            response.Dispose();

            if (status < 307 && request.Method == HttpMethod.Post)
            {
                request.Method = HttpMethod.Get;
                request.Content = null;
            }

            request.Headers.Authorization = null;
            request.RequestUri = new Uri(request.RequestUri!, location);

            return await base.SendAsync(request, cancellationToken);
        }
    }

    /// <summary>
    /// A handler of the tests' own that sends each request on, then builds its URI anew from its
    /// text, as a handler that rewrites its request can: a plain <c>Uri</c>, which normalizes it.
    /// </summary>
    private sealed class Rebuilding(HttpMessageHandler inner) : DelegatingHandler(inner)
    {
        private int _rebuilt;

        public int Rebuilt
        {
            get
            {
                return Volatile.Read(ref _rebuilt);
            }
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var response = await base.SendAsync(request, cancellationToken);

            request.RequestUri = new Uri(request.RequestUri!.AbsoluteUri);
            Interlocked.Increment(ref _rebuilt);

            return response;
        }
    }

    /// <summary>
    /// The test's clock, whose timers end a millisecond before their due time, as a timer can against
    /// a clock read on a loaded machine; one never due stays so.
    /// </summary>
    private sealed class HastyTime(TimeProvider time) : TimeProvider
    {
        public override long TimestampFrequency
        {
            get
            {
                return time.TimestampFrequency;
            }
        }

        public override DateTimeOffset GetUtcNow()
        {
            return time.GetUtcNow();
        }

        public override long GetTimestamp()
        {
            return time.GetTimestamp();
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            return time.CreateTimer(callback, state, dueTime > TimeSpan.Zero ? dueTime - Millisecond : dueTime, period);
        }
    }

    /// <summary>
    /// The test's timers, each ending when due, on a clock read apart from them: one that leaps an
    /// hour at each reading, as a machine woken from sleep or a clock set moves, or one that stands
    /// still.
    /// </summary>
    private sealed class WaywardTime(TimeProvider time, bool isLeaping) : TimeProvider
    {
        private readonly DateTimeOffset _stood = time.GetUtcNow();
        private long _readings;

        public override long TimestampFrequency
        {
            get
            {
                return time.TimestampFrequency;
            }
        }

        public override DateTimeOffset GetUtcNow()
        {
            if (!isLeaping)
            {
                return _stood;
            }

            return time.GetUtcNow() + TimeSpan.FromHours(Interlocked.Increment(ref _readings));
        }

        public override long GetTimestamp()
        {
            return time.GetTimestamp();
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            return time.CreateTimer(callback, state, dueTime, period);
        }
    }

    // definition

    private sealed class ShiftedWall(TimeProvider time) : TimeProvider
    {
        public TimeSpan Shift { get; set; }

        public override long TimestampFrequency
        {
            get { return time.TimestampFrequency; }
        }

        public override DateTimeOffset GetUtcNow()
        {
            return time.GetUtcNow() + Shift;
        }

        public override long GetTimestamp()
        {
            return time.GetTimestamp();
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            return time.CreateTimer(callback, state, dueTime, period);
        }
    }

    [Fact]
    public async Task Bounds_its_disconnect_on_the_real_clock_whatever_its_own_a_server_that_never_answers_the_DELETE_is_let_go_once_disconnect_timeout_has_passed()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        await using var waiting = await ConnectFake(NotListening with { Clock = clock }, new Fetch { IsDeleteHeld = true });
        var began = TimeProvider.System.GetTimestamp();
        var disconnecting = waiting.Client.CloseConnection();
        var delete = await waiting.Fetch.CallOf(1);

        Assert.Empty(clock.Dues());
        await disconnecting.WaitAsync(Patience, Cancelled);
        Assert.Equal(HttpMethod.Delete, delete.Method);
        Assert.True(delete.IsAborted);
        Assert.True(TimeProvider.System.GetElapsedTime(began) >= TimeSpan.FromSeconds(5) - TimeSpan.FromMilliseconds(50));
        Assert.Equal(ReadyState.Closed, waiting.Client.ReadyState);
    }

    [Fact]
    public async Task Times_its_inactivity_on_a_timer_never_on_a_reading_of_the_wall_clock_whether_that_leaps_or_goes_back_the_connection_is_lost_at_its_timeout()
    {
        foreach (var leap in new[] { 3_600_000, -3_600_000 })
        {
            var time = new FakeTimeProvider(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero));
            var clock = new ShiftedWall(time);
            using var fetch = LosingFetch();
            await using var client = new HttpTransportClient(new HttpTransportClientOptions { Handler = fetch, Clock = clock, InactivityTimeout = TimeSpan.FromMilliseconds(40) });
            var closes = ClosesOf(client);
            await client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, CancellationToken = Cancelled });

            for (var step = 0; step < 39; step += 1)
            {
                clock.Shift += TimeSpan.FromMilliseconds(leap);
                time.Advance(Millisecond);
            }

            Assert.Equal((ReadyState.Open, 2), (client.ReadyState, ListensOf(fetch)));
            clock.Shift += TimeSpan.FromMilliseconds(leap);
            time.Advance(Millisecond);
            Assert.Equal((false, false), await Next(closes));
            Assert.Equal((HttpMethod.Delete, 3), (fetch.Calls[^1].Method, ListensOf(fetch)));
        }
    }

    // spec 15.15
    [Fact]
    public async Task Bounds_an_unresponsive_HTTP_connect_by_cancellation_timeout_and_disposal()
    {
        foreach (var ending in new[] { "cancel", "timeout", "dispose" })
        {
            var time = new FakeTimeProvider();
            using var fetch = new Fetch { IsDeaf = true };
            using var cancelling = new CancellationTokenSource();
            await using var client = new HttpTransportClient(new HttpTransportClientOptions { Handler = fetch, Clock = time, IsListening = false });
            var connecting = client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8080, Timeout = TimeSpan.FromMilliseconds(100), CancellationToken = cancelling.Token });
            var outcome = Record.ExceptionAsync(() => { return connecting; });
            var call = await fetch.CallOf(0);
            if (ending == "cancel") { await cancelling.CancelAsync(); }
            else if (ending == "timeout") { time.Advance(TimeSpan.FromMilliseconds(100)); }
            else { await client.DisposeAsync(); }
            var failure = await outcome.AsTask().WaitAsync(Patience, Cancelled);
            if (ending == "cancel") { Assert.IsAssignableFrom<OperationCanceledException>(failure); }
            else if (ending == "timeout") { Assert.IsType<TimeoutException>(failure); }
            else { Assert.Equal("the transport client was disposed as it connected", Assert.IsType<HttpRequestException>(failure).Message); }
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            call.Answer(DrawnOf(false));
            await fetch.CallOf(1);
            Assert.Equal(new[] { HttpMethod.Post, HttpMethod.Delete }, fetch.Calls.Select((entry) => { return entry.Method; }));
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
    }

    [Theory]
    [InlineData("http://bead.example", false)]
    [InlineData("https://bead.example", true)]
    [InlineData("http://localhost", true)]
    [InlineData("http://127.0.0.1", true)]
    [InlineData("http://[::1]", true)]
    public async Task Carries_a_credential_beside_an_envelope_in_its_POST_s_Authorization_and_is_secure_under_https_or_to_a_loopback_host_judged_by_the_URL_it_was_given(string url, bool isSecure)
    {
        var target = new Uri(url);
        var (host, isTls) = (target.Host.Trim('[', ']'), target.Scheme == "https");
        var fetch = new Fetch();

        await using var faked = new Faked(new HttpTransportClient(NotListening with { Handler = fetch }), fetch);

        // judged from what it connects with, before its first connect from nothing
        Assert.Equal((true, false), (faked.Client.Carries(Bearer), faked.Client.IsSecure));

        var connecting = faked.Client.Connect(new HttpTransportClientConnectOptions { Host = host, Port = 8_080, Secured = isTls, CancellationToken = Cancelled });

        (await fetch.CallOf(0)).Answer(DrawnOf(false));
        await connecting.WaitAsync(Patience, Cancelled);
        Assert.Equal((true, isSecure), (faked.Client.Carries(Bearer), faked.Client.IsSecure));
    }

    // spec 15.15
    [Fact]
    public async Task Draws_its_connection_sends_an_envelope_settled_on_the_head_of_its_answer_and_hears_the_answer_as_a_message()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);
        var heard = Channel.CreateUnbounded<byte[]>();

        client.Message += (message) =>
        {
            heard.Writer.TryWrite(message.Bytes.ToArray());
        };
        await client.Connect(started.Target() with { CancellationToken = Cancelled });

        var connectionHandle = await Next(started.Connections);

        Assert.Equal(ReadyState.Open, client.ReadyState);

        // settled once the server has it, before any answer
        await client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false)).WaitAsync(Patience, Cancelled);

        Assert.True(heard.Reader.Count == 0);

        await started.Server.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Result, (1, 2)), false), connectionHandle).WaitAsync(Patience, Cancelled);

        Assert.Equal(EnvelopeOf(EnvelopeKind.Result, (1, 2)), await Next(heard));

        // a cancel ends empty: nothing is heard
        await client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Cancel, (1, 0)), false)).WaitAsync(Patience, Cancelled);
        await client.CloseConnection().WaitAsync(Patience, Cancelled);

        Assert.True(heard.Reader.Count == 0);
    }

    [Fact]
    public async Task Rejects_an_exchange_the_server_refused_nothing_tried_and_stays_open()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);

        await client.Connect(started.Target() with { CancellationToken = Cancelled });

        // a request on the server's own parity
        Assert.Equal("the server refused the exchange: 400 malformed", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (2, 0)), false)).WaitAsync(Patience, Cancelled);
        })).Message);
        Assert.Equal(ReadyState.Open, client.ReadyState);
        await client.CloseConnection().WaitAsync(Patience, Cancelled);
    }

    // spec 15.5
    [Fact]
    public async Task Writes_no_Origin_on_a_connect_a_POST_a_listen_or_a_DELETE()
    {
        await using var started = await Started.Start();
        await using var tap = new Tap(started.Port);
        await using var client = new HttpTransportClient();

        await client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = tap.Port, CancellationToken = Cancelled });
        await client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false)).WaitAsync(Patience, Cancelled);

        // the listen it holds, once the connect said it listens
        await Eventually(() =>
        {
            return tap.Written.Contains("GET /", StringComparison.Ordinal);
        });
        await client.CloseConnection().WaitAsync(Patience, Cancelled);
        await Eventually(() =>
        {
            return tap.Written.Contains("DELETE /", StringComparison.Ordinal);
        });

        var lines = tap.Written.Split("\r\n");
        var methods = lines.Where((line) =>
        {
            return line.EndsWith(" HTTP/1.1", StringComparison.Ordinal);
        }).Select((line) =>
        {
            // a request line, behind the body of the request before it on its connection
            var method = line[..line.IndexOf(' ', StringComparison.Ordinal)];

            return string.Concat(method.Reverse().TakeWhile(char.IsAsciiLetterUpper).Reverse());
        }).ToHashSet();

        // a page's browser writes its own, which the server judges; the client, none
        Assert.Equal(new HashSet<string> { "DELETE", "GET", "POST" }, methods);
        Assert.DoesNotContain(lines, (line) =>
        {
            return line.StartsWith("Origin:", StringComparison.OrdinalIgnoreCase);
        });
    }

    [Fact]
    public async Task Carries_its_credential_in_the_Authorization_of_its_POST_which_the_server_hands_on_with_the_request_and_hears_the_answer_with_none()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);
        var taken = Channel.CreateUnbounded<string?>();
        var heard = Channel.CreateUnbounded<TransportMessage>();

        started.Server.Message += (message, connectionHandle) =>
        {
            taken.Writer.TryWrite(message.Credential);
            _ = started.Server.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Result, (1, 0)), false) { Credential = Bearer }, connectionHandle);
        };
        client.Message += (message) =>
        {
            heard.Writer.TryWrite(message);
        };
        await client.Connect(started.Target() with { CancellationToken = Cancelled });
        await client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false) { Credential = Bearer }).WaitAsync(Patience, Cancelled);

        Assert.Equal((Bearer, (string?)null), (await Next(taken), (await Next(heard)).Credential));
        await client.CloseConnection().WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Writes_Authorization_only_with_a_credential_and_refuses_one_no_field_carries_before_it_goes_its_connection_kept()
    {
        await using var faked = await ConnectFake(NotListening);
        var carrying = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false) { Credential = Bearer });

        (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = 204 });
        await carrying.WaitAsync(Patience, Cancelled);

        var bare = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Cancel, (1, 0)), false));

        (await faked.Fetch.CallOf(2)).Answer(new Answer { Status = 204 });
        await bare.WaitAsync(Patience, Cancelled);

        // an empty one is none: no field is written, where the server would read an empty one
        var empty = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (3, 0)), false) { Credential = "" });

        (await faked.Fetch.CallOf(3)).Answer(new Answer { Status = 204 });
        await empty.WaitAsync(Patience, Cancelled);

        Assert.Equal([Bearer, null, null], faked.Fetch.Calls.Skip(1).Select((call) =>
        {
            return call.Authorization;
        }));

        foreach (var credential in new[] { "Bearer a\r\nb", "Bearer é", "Bearer \0" })
        {
            Assert.StartsWith("a credential holds visible ASCII, spaces and tabs alone", (await Assert.ThrowsAsync<ArgumentException>(() =>
            {
                return faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (5, 0)), false) { Credential = credential });
            })).Message, StringComparison.Ordinal);
        }

        Assert.Equal((4, ReadyState.Open), (faked.Fetch.Calls.Count, faked.Client.ReadyState));
    }

    [Fact]
    public async Task Refuses_a_credential_with_a_space_or_a_tab_first_or_last_before_its_send_goes()
    {
        await using var faked = await ConnectFake(NotListening);

        // no field value opens or closes with whitespace (RFC 9110 §5.5): the server would read it
        // trimmed, another credential than the one the call presents
        foreach (var credential in new[] { $" {Bearer}", $"{Bearer} ", $"\t{Bearer}", $"{Bearer}\t" })
        {
            Assert.Equal(
                "a credential holds visible ASCII, spaces and tabs alone, none first or last (Parameter 'message')",
                (await Assert.ThrowsAsync<ArgumentException>(() =>
                {
                    return faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false) { Credential = credential });
                })).Message);
            Assert.False(faked.Client.Carries(credential));
        }

        // within, a space or a tab is a field's own
        Assert.True(faked.Client.Carries("Bearer\ta b"));
        Assert.Equal((1, ReadyState.Open), (faked.Fetch.Calls.Count, faked.Client.ReadyState));
    }

    [Fact]
    public async Task Disconnects_by_a_DELETE_the_server_closing_first_and_closes_clean()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);
        var closes = ClosesOf(client);

        await client.Connect(started.Target() with { CancellationToken = Cancelled });

        var connectionHandle = await Next(started.Connections);

        await client.CloseConnection(new TransportClientDisconnectOptions { IsClean = true }).WaitAsync(Patience, Cancelled);

        Assert.Equal((true, false), await Next(closes));
        // closed at the server before the DELETE was answered
        Assert.True(started.Closes.Reader.TryRead(out var closed));
        Assert.Equal((true, connectionHandle), closed);
        Assert.True(started.Closes.Reader.Count == 0);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.Equal(ReadyState.Closed, (await Assert.ThrowsAsync<ReadyStateException>(() =>
        {
            return client.CloseConnection();
        })).Got);
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return client.Send(new TransportMessage(new byte[8], false));
        });
    }

    [Fact]
    public async Task Closes_once_the_server_says_the_connection_is_gone_after_rejecting_the_exchange_that_learned_it()
    {
        await using var faked = await ConnectFake(NotListening);
        var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));
        var closed = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);

        // where the TypeScript side's caller hears the rejection before the close, a caller here
        // resumes on a thread of its own: what holds is that the send is rejected when the close
        // is told. The answer comes once the send is held, so the close always finds it.
        faked.Client.Close += (wasClean, wasQuick) =>
        {
            closed.TrySetResult($"close [{wasClean},{wasQuick}], the send {(sending.IsFaulted ? "rejected" : "not yet rejected")}");
        };
        (await faked.Fetch.CallOf(1)).Answer(RefusalOf(404, HttpRefusals.ConnectionUnknown));

        var rejected = await Assert.ThrowsAsync<IOException>(() =>
        {
            return sending.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal("the server refused the exchange: 404 connection-unknown", rejected.Message);
        Assert.Equal("close [False,False], the send rejected", await closed.Task.WaitAsync(Patience, Cancelled));
        Assert.Equal(ReadyState.Closed, faked.Client.ReadyState);
    }

    [Fact]
    public async Task Closes_and_tells_the_server_when_the_server_is_lost_under_an_exchange_which_counts_as_handed_over()
    {
        await using var faked = await ConnectFake(NotListening);
        var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

        (await faked.Fetch.CallOf(1)).Fail();

        await sending.WaitAsync(Patience, Cancelled);
        Assert.Equal((false, false), await faked.Closed());
        Assert.Equal(
            new (string, string?)[] { ("POST", null), ("POST", Token), ("DELETE", Token) },
            faked.Fetch.Calls.Select((call) =>
            {
                return (call.Method.Method, call.ConnectionToken);
            }));
    }

    [Fact]
    public async Task Counts_a_status_nothing_marked_a_gateway_s_a_proxy_s_as_an_exchange_lost_which_may_have_run()
    {
        foreach (var status in new[] { 404, 502, 504 })
        {
            await using var faked = await ConnectFake(NotListening);
            var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

            (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = status });

            await sending.WaitAsync(Patience, Cancelled);
            Assert.Equal((false, false), await faked.Closed());
            // the server is told, when it can be
            Assert.Equal(HttpMethod.Delete, (await faked.Fetch.CallOf(2)).Method);
        }
    }

    [Fact]
    public async Task Rejects_a_refusal_the_server_marked_and_keeps_its_connection()
    {
        await using var faked = await ConnectFake(NotListening);
        var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

        (await faked.Fetch.CallOf(1)).Answer(RefusalOf(429, HttpRefusals.Busy));

        Assert.Equal("the server refused the exchange: 429 busy", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return sending.WaitAsync(Patience, Cancelled);
        })).Message);
        Assert.Equal(ReadyState.Open, faked.Client.ReadyState);
    }

    [Fact]
    public async Task Closes_on_an_answer_that_is_no_envelope_or_larger_than_an_envelope_and_hears_nothing_of_it()
    {
        foreach (var answer in new[]
        {
            new Answer { Status = 200, Body = "<html>"u8.ToArray(), Headers = new Dictionary<string, string> { ["content-type"] = "text/html" } },
            new Answer { Status = 200, Body = new byte[9], Headers = new Dictionary<string, string> { ["content-length"] = "9", ["content-type"] = HttpTransport.MediaType } },
            new Answer { Status = 200, Body = new byte[9], Headers = Bead },
        })
        {
            await using var faked = await ConnectFake(NotListening with { MaximumBodyBytes = 8 });
            var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

            (await faked.Fetch.CallOf(1)).Answer(answer);
            await sending.WaitAsync(Patience, Cancelled);

            Assert.Equal((false, false), await faked.Closed());
            Assert.Empty(faked.Heard);
        }
    }

    [Fact]
    public async Task Reads_an_answer_of_its_type_whatever_its_case_or_parameters_up_to_its_limit_exactly_and_closes_on_one_declared_past_it_unread()
    {
        var outcomes = new List<(string Heard, bool IsClosed, bool IsRead)>();

        foreach (var answer in new[]
        {
            new Answer
            {
                Status = 200,
                Body = Enumerable.Repeat((byte)1, 16).ToArray(),
                Headers = new Dictionary<string, string> { ["content-length"] = "16", ["content-type"] = "Application/PRS.Bead; charset=binary" },
                Read = new TaskCompletionSource(),
            },
            // its length said wrong: past the limit, whatever comes
            new Answer
            {
                Status = 200,
                Body = Enumerable.Repeat((byte)2, 16).ToArray(),
                Headers = new Dictionary<string, string> { ["content-length"] = "17", ["content-type"] = HttpTransport.MediaType },
                Read = new TaskCompletionSource(),
            },
        })
        {
            await using var faked = await ConnectFake(NotListening with { MaximumBodyBytes = 16 });
            var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

            (await faked.Fetch.CallOf(1)).Answer(answer);
            await sending.WaitAsync(Patience, Cancelled);
            await Eventually(() =>
            {
                return faked.Heard.Count > 0 || faked.Closes.Reader.Count > 0;
            });

            var firsts = faked.Heard.Select((heard) =>
            {
                return heard[0];
            });

            outcomes.Add((string.Join(",", firsts), faked.Closes.Reader.Count > 0, answer.Read?.Task.IsCompleted == true));
        }

        Assert.Equal([("1", false, true), ("", true, false)], outcomes);
    }

    [Fact]
    public async Task Hears_nothing_of_an_answer_ended_empty_nor_of_one_whose_connection_went_while_it_came()
    {
        await using var faked = await ConnectFake(NotListening);

        // cancelled: its exchange ends with no body
        var cancelled = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

        (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = 200, Headers = Bead });
        await cancelled.WaitAsync(Patience, Cancelled);

        var later = new TaskCompletionSource<byte[]>();
        var coming = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (3, 0)), false));

        (await faked.Fetch.CallOf(2)).Answer(new Answer { Status = 200, Headers = Bead, Later = later.Task });
        await coming.WaitAsync(Patience, Cancelled);

        // another exchange lost: the connection goes, and the answer still coming with it
        var lost = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (5, 0)), false));

        (await faked.Fetch.CallOf(3)).Fail();
        await lost.WaitAsync(Patience, Cancelled);
        await faked.Closed();
        later.SetResult(EnvelopeOf(EnvelopeKind.Result, (3, 0)));
        await Task.Delay(20, Cancelled);

        Assert.Empty(faked.Heard);
    }

    [Fact]
    public async Task Reports_a_listener_that_throws_on_an_answer_and_stays_open()
    {
        await using var faked = await ConnectFake(NotListening);
        var thrown = new InvalidOperationException("a listener that throws");
        var errors = new ConcurrentQueue<Exception>();
        var told = 0;

        faked.Client.Message += (_) =>
        {
            throw thrown;
        };

        // a listener after it is told all the same
        faked.Client.Message += (_) =>
        {
            Interlocked.Increment(ref told);
        };
        faked.Client.Error += errors.Enqueue;

        var sent = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

        (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = 200, Headers = Bead, Body = EnvelopeOf(EnvelopeKind.Result, (1, 0)) });
        await sent.WaitAsync(Patience, Cancelled);

        // heard once its body came whole, after the send settled on its head
        await Eventually(() =>
        {
            return Volatile.Read(ref told) == 1;
        });

        Assert.Single(faked.Heard);
        Assert.Equal([thrown], errors);
        Assert.Equal(ReadyState.Open, faked.Client.ReadyState);
        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Closes_once_telling_the_server_once_however_many_exchanges_learn_it_is_lost_tells_a_server_that_said_it_is_gone_nothing()
    {
        await using var faked = await ConnectFake(NotListening);
        var first = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));
        var second = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (3, 0)), false));

        (await faked.Fetch.CallOf(1)).Fail();
        (await faked.Fetch.CallOf(2)).Fail();
        await Task.WhenAll(first, second).WaitAsync(Patience, Cancelled);

        Assert.Equal((false, false), await faked.Closed());
        Assert.Equal((0, 1), (faked.Closes.Reader.Count, faked.Fetch.Calls.Count((call) =>
        {
            return call.Method == HttpMethod.Delete;
        })));

        await using var told = await ConnectFake(NotListening);
        var refused = told.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

        (await told.Fetch.CallOf(1)).Answer(RefusalOf(404, HttpRefusals.ConnectionUnknown));

        await Assert.ThrowsAsync<IOException>(() =>
        {
            return refused.WaitAsync(Patience, Cancelled);
        });
        await told.Closed();
        Assert.Equal(
            [HttpMethod.Post, HttpMethod.Post],
            told.Fetch.Calls.Select((call) =>
            {
                return call.Method;
            }));
    }

    [Fact]
    public async Task Closes_on_an_answer_with_no_type_or_whose_body_is_lost_on_its_way()
    {
        foreach (var answer in new[]
        {
            new Answer { Status = 200 },
            new Answer { Status = 200, Headers = Bead, IsBodyLost = true },
        })
        {
            await using var faked = await ConnectFake(NotListening);
            var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

            (await faked.Fetch.CallOf(1)).Answer(answer);
            await sending.WaitAsync(Patience, Cancelled);

            Assert.Equal((false, false), await faked.Closed());
        }
    }

    // spec 15.15
    [Fact]
    public async Task Lets_go_of_a_connection_drawn_as_its_connect_gave_up_and_closes_even_when_the_server_cannot_hear_its_DELETE()
    {
        var duration = typeof(HttpTransportClient).GetField("DisconnectTimeout", BindingFlags.NonPublic | BindingFlags.Static);

        Assert.NotNull(duration);
        Assert.Equal(TimeSpan.FromMilliseconds(5_000), Assert.IsType<TimeSpan>(duration.GetValue(null)));

        // drawn, then dropped before the connect heard it: its answer comes back all the same
        using var drawn = new Fetch { IsDeaf = true };
        await using var client = new HttpTransportClient(NotListening with { Handler = drawn });
        var connecting = client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, CancellationToken = Cancelled });
        var connect = await drawn.CallOf(0);

        await client.DisposeAsync();
        connect.Answer(DrawnOf(false));

        Assert.Equal("the transport client was disposed as it connected", (await Assert.ThrowsAsync<HttpRequestException>(() =>
        {
            return connecting.WaitAsync(Patience, Cancelled);
        })).Message);

        var deleted = await drawn.CallOf(1);

        Assert.Equal((HttpMethod.Delete, Token), (deleted.Method, deleted.ConnectionToken));

        // a DELETE the network failed
        await using var connected = await ConnectFake(NotListening, new Fetch { IsDeleteHeld = true });
        var disconnecting = connected.Client.CloseConnection();

        (await connected.Fetch.CallOf(1)).Fail();
        await disconnecting.WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Closed, connected.Client.ReadyState);
    }

    // a DELETE never answered is waited on 5 s at most, on the real clock: it bounds the platform's
    // exchange against a server that does not answer, as AbortSignal.timeout does the TypeScript
    // side's. Played in real time, and bounded generously
    [Fact]
    public async Task Bounds_the_DELETE_of_its_disconnect_on_the_real_clock_never_on_the_one_it_is_given()
    {
        var time = new FakeTimeProvider();
        await using var waiting = await ConnectFake(NotListening with { Clock = time }, new Fetch { IsDeleteHeld = true });
        // ! taken before the DELETE goes, whose bound starts with it: a resumption late after its call
        // would otherwise shorten what is measured
        var started = TimeProvider.System.GetTimestamp();
        var unanswered = waiting.Client.CloseConnection();

        await waiting.Fetch.CallOf(1);

        time.Advance(TimeSpan.FromDays(1));
        await Task.Delay(100, Cancelled);

        Assert.False(unanswered.IsCompleted);

        await unanswered.WaitAsync(Patience, Cancelled);

        Assert.InRange(TimeProvider.System.GetElapsedTime(started), TimeSpan.FromSeconds(4.5), Patience);
        Assert.Equal(ReadyState.Closed, waiting.Client.ReadyState);
    }

    [Fact]
    public async Task Settles_its_send_on_the_head_of_the_answer_before_its_body_is_in_and_hears_the_answer_once_it_is()
    {
        var answer = EnvelopeOf(EnvelopeKind.Result, (1, 0));
        var later = new TaskCompletionSource<byte[]>();
        await using var faked = await ConnectFake(NotListening, new Fetch((call) =>
        {
            return call.Body is { Length: > 0 }
                ? new Answer { Status = 200, Headers = Bead, Later = later.Task }
                : DrawnOf(false);
        }));
        var heard = new List<string>();

        faked.Client.Message += (_) =>
        {
            lock (heard)
            {
                heard.Add("message");
            }
        };

        await faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false)).WaitAsync(Patience, Cancelled);

        lock (heard)
        {
            heard.Add("settled");
        }

        later.SetResult(answer);

        await Eventually(() =>
        {
            lock (heard)
            {
                return heard.SequenceEqual(["settled", "message"]);
            }
        });
        Assert.Equal([answer], faked.Heard);
    }

    [Fact]
    public async Task Connects_by_a_name_to_a_server_that_listens_on_one_loopback_family_alone_whichever_it_is()
    {
        var connects = new List<(string Address, TimeSpan Took)>();

        foreach (var address in Addresses.ReachedByLocalhost())
        {
            await using var server = new HttpTransportServer();
            using var held = await StartedAloneOn(server, address);
            await using var client = new HttpTransportClient(NotListening);
            var started = TimeProvider.System.GetTimestamp();

            await client.Connect(new HttpTransportClientConnectOptions { Host = "localhost", Port = held.Port, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            connects.Add((address, TimeProvider.System.GetElapsedTime(started)));
            Assert.Equal((address, ReadyState.Open), (address, client.ReadyState));
        }

        // the families raced: neither waits out the other's refusal, two seconds on Windows
        Assert.All(connects, (connect) =>
        {
            Assert.True(connect.Took < TimeSpan.FromSeconds(1.5), $"{connect.Address}: {connect.Took}");
        });
    }

    // debugging 9.7
    [Fact]
    public async Task Refuses_a_send_by_its_ready_state_before_the_open_and_as_a_disconnection_after_it_in_each_state_it_holds()
    {
        // * a server whose every answer the test gives, a DELETE's among them
        using var fetch = new Fetch { IsDeleteHeld = true };
        await using var client = new HttpTransportClient(NotListening with { Handler = fetch });
        var target = new HttpTransportClientConnectOptions { Host = Host, Port = 8_080 };
        var refusals = new List<string>();

        // never connected: a close refused by its state too
        refusals.Add(await SendRefusals.Of(client));
        Assert.Equal(ReadyState.Uninitialized, (await Assert.ThrowsAsync<ReadyStateException>(() =>
        {
            return client.CloseConnection();
        })).Got);

        // connecting, its POST held
        var connecting = client.Connect(target with { CancellationToken = Cancelled });

        refusals.Add(await SendRefusals.Of(client));
        (await fetch.CallOf(0)).Answer(DrawnOf(false));
        await connecting.WaitAsync(Patience, Cancelled);

        // open, the send going
        var sending = SendRefusals.Of(client);

        (await fetch.CallOf(1)).Answer(new Answer { Status = 204 });
        refusals.Add(await sending);

        // closing, its DELETE held
        var closing = client.CloseConnection();

        refusals.Add(await SendRefusals.Of(client));
        (await fetch.CallOf(2)).Answer(new Answer { Status = 204 });
        await closing.WaitAsync(Patience, Cancelled);

        // closed by its own close
        refusals.Add(await SendRefusals.Of(client));

        // reconnecting, its POST held, then ended by its token
        using var ending = new CancellationTokenSource();
        var reconnecting = client.Reconnect(new TransportClientReconnectOptions { CancellationToken = ending.Token });

        await fetch.CallOf(3);
        refusals.Add(await SendRefusals.Of(client));
        await ending.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });

        // closed by a connect that started and failed: its network failed
        var failing = client.Connect(target with { CancellationToken = Cancelled });

        (await fetch.CallOf(4)).Fail();
        await Assert.ThrowsAsync<HttpRequestException>(() =>
        {
            return failing.WaitAsync(Patience, Cancelled);
        });
        refusals.Add(await SendRefusals.Of(client));

        // * each dispose on a client of its own, a dispose being final: read as it settles, with
        // nothing awaited between, it leaves the client closed whatever its state (spec 15.15)
        foreach (var state in new[] { "never connected", "connecting", "reconnecting" })
        {
            using var held = new Fetch { IsDeleteHeld = true };
            await using var disposed = new HttpTransportClient(NotListening with { Handler = held });
            var closes = 0;
            var interrupted = Task.CompletedTask;

            if (state == "connecting")
            {
                // its POST held
                interrupted = disposed.Connect(target with { CancellationToken = Cancelled });
                await held.CallOf(0);
            }
            else if (state == "reconnecting")
            {
                // its attempt's POST held, after the DELETE of the connection it replaces
                var opening = disposed.Connect(target with { CancellationToken = Cancelled });

                (await held.CallOf(0)).Answer(DrawnOf(false));
                await opening.WaitAsync(Patience, Cancelled);
                interrupted = disposed.Reconnect();
                await held.CallOf(2);
            }

            disposed.Close += (_, _) =>
            {
                Interlocked.Increment(ref closes);
            };
            await disposed.DisposeAsync();

            Assert.Equal((state, ReadyState.Closed), (state, disposed.ReadyState));
            refusals.Add(await SendRefusals.Of(disposed));

            // what it cut short ends, failed as disposed or cancelled, and a turn past it moves nothing
            if (state == "connecting")
            {
                Assert.Equal("the transport client was disposed as it connected", (await Assert.ThrowsAsync<HttpRequestException>(() =>
                {
                    return interrupted.WaitAsync(Patience, Cancelled);
                })).Message);
            }
            else if (state == "reconnecting")
            {
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                {
                    return interrupted.WaitAsync(Patience, Cancelled);
                });
            }

            await Task.Yield();
            Assert.Equal((state, ReadyState.Closed, 0), (state, disposed.ReadyState, Volatile.Read(ref closes)));
        }

        // * a dispose during a disconnect still waiting on its DELETE cuts it short: its close told
        // once, as it asked, before the dispose settles, the DELETE going on unaborted, and what
        // ends it after, answered, failed or never answered, tells nothing. A quick disconnect,
        // an exchange in flight and disposed at once, has told its own close already
        var disconnectTimeout = Assert.IsType<TimeSpan>(typeof(HttpTransportClient).GetField("DisconnectTimeout", BindingFlags.NonPublic | BindingFlags.Static)?.GetValue(null));

        foreach (var end in new[] { "answered", "failed", "unanswered", "quick" })
        {
            var time = new FakeTimeProvider();
            using var held = new Fetch { IsDeleteHeld = true };
            await using var disposed = new HttpTransportClient(NotListening with { Handler = held, Platform = time });
            var isQuick = end == "quick";
            var closes = new ConcurrentQueue<(bool IsClean, bool IsQuick)>();
            var errors = new ConcurrentQueue<Exception>();
            var opening = disposed.Connect(target with { CancellationToken = Cancelled });

            (await held.CallOf(0)).Answer(DrawnOf(false));
            await opening.WaitAsync(Patience, Cancelled);

            // a quick one's exchange, left unanswered
            var exchange = isQuick ? disposed.Send(new TransportMessage(new byte[] { 0xa1 }, false)) : Task.CompletedTask;

            if (isQuick)
            {
                await held.CallOf(1);
            }

            disposed.Close += (isClean, isQuickClose) =>
            {
                closes.Enqueue((isClean, isQuickClose));
            };
            disposed.Error += (reason) =>
            {
                errors.Enqueue(reason);
            };

            var disconnecting = disposed.CloseConnection(new TransportClientDisconnectOptions { IsQuick = isQuick });

            // its DELETE held, or a quick one disposed at once
            var delete = isQuick ? null : await held.CallOf(1);

            await disposed.DisposeAsync();

            var settled = (State: disposed.ReadyState, Closes: closes.ToArray(), Errors: errors.Count);

            delete ??= await held.CallOf(2);

            Assert.Equal((end, ReadyState.Closed, 0), (end, settled.State, settled.Errors));
            Assert.Equal([(true, isQuick)], settled.Closes);
            Assert.False(delete.IsAborted, end);

            // the disconnect cut short settles
            await disconnecting.WaitAsync(Patience, Cancelled);
            refusals.Add(await SendRefusals.Of(disposed));

            // its DELETE's late end, then past its bound and a second beside, and the pool's turn
            if (end is "answered" or "quick")
            {
                delete.Answer(new Answer { Status = 204 });
            }
            else if (end == "failed")
            {
                delete.Fail(new InvalidOperationException("executor refused"));
            }

            time.Advance(disconnectTimeout + TimeSpan.FromSeconds(1));
            await Task.Delay(100, Cancelled);
            await Record.ExceptionAsync(() =>
            {
                return exchange.WaitAsync(Patience, Cancelled);
            });

            Assert.Equal((end, ReadyState.Closed, 0), (end, disposed.ReadyState, errors.Count));
            Assert.Equal([(true, isQuick)], closes);
        }

        Assert.Equal(
            [
                "ReadyStateException Uninitialized: the transport client is uninitialized, not open",
                "ReadyStateException Connecting: the transport client is connecting, not open",
                "sent",
                "DisconnectException: the transport client is closing, not open",
                "DisconnectException: the transport client is closed, not open",
                "DisconnectException: the transport client is reconnecting, not open",
                "DisconnectException: the transport client is closed, not open",
                "DisconnectException: the transport client is closed, not open",
                "DisconnectException: the transport client is closed, not open",
                "DisconnectException: the transport client is closed, not open",
                "DisconnectException: the transport client is closed, not open",
                "DisconnectException: the transport client is closed, not open",
                "DisconnectException: the transport client is closed, not open",
                "DisconnectException: the transport client is closed, not open",
            ],
            refusals);
    }

    [Fact]
    public async Task Dropping_an_open_HTTP_client_cancels_its_exchange_and_releases_its_connection()
    {
        using var fetch = new Fetch();
        await using var client = new HttpTransportClient(NotListening with { Handler = fetch });
        var told = EndOf(client);
        var opening = client.Connect(new HttpTransportClientConnectOptions
        {
            Host = Host,
            Port = 8_080,
            CancellationToken = Cancelled,
        });
        (await fetch.CallOf(0)).Answer(DrawnOf(false));
        await opening.WaitAsync(Patience, Cancelled);

        var sending = client.Send(new TransportMessage(new byte[] { 1 }, false));
        var inFlight = await fetch.CallOf(1);
        client.Drop();
        await sending.WaitAsync(Patience, Cancelled);
        Assert.True(inFlight.IsAborted);

        var delete = await fetch.CallOf(2);
        Assert.Equal((HttpMethod.Delete, Token), (delete.Method, delete.ConnectionToken));
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.Empty(told);
    }

    [Fact]
    public async Task Dropping_a_disconnecting_HTTP_client_settles_it_without_reporting_close()
    {
        using var fetch = new Fetch { IsDeleteHeld = true };
        await using var client = new HttpTransportClient(NotListening with { Handler = fetch });
        var told = EndOf(client);
        var opening = client.Connect(new HttpTransportClientConnectOptions
        {
            Host = Host,
            Port = 8_080,
            CancellationToken = Cancelled,
        });
        (await fetch.CallOf(0)).Answer(DrawnOf(false));
        await opening.WaitAsync(Patience, Cancelled);

        var closing = client.CloseConnection();
        var delete = await fetch.CallOf(1);
        Assert.Equal(HttpMethod.Delete, delete.Method);
        Assert.False(closing.IsCompleted);
        try
        {
            client.Drop();
            await closing.WaitAsync(Patience, Cancelled);
            Assert.Empty(told);
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
        finally
        {
            delete.Answer(new Answer { Status = 204, IsBodiless = true });
        }
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_a_connection_disposed_between_its_answer_and_the_end_of_connect()
    {
        using var fetch = new Fetch();
        await using var client = new HttpTransportClient(NotListening with { Handler = fetch });
        var told = EndOf(client);
        var target = new HttpTransportClientConnectOptions { Host = Host, Port = 8_080 };
        var connecting = client.Connect(target with { CancellationToken = Cancelled });
        var completions = 0;

        // * the internal drop, which TypeScript's dispose symbol and Rust's drop reach
        (await fetch.CallOf(0)).Answer(DrawnOf(false) with
        {
            OnDisposed = () =>
            {
                completions += 1;
                client.Drop();
            },
        });

        var failure = await Assert.ThrowsAsync<HttpRequestException>(() =>
        {
            return connecting.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal("the transport client was disposed as it connected", failure.Message);
        Assert.Equal((1, ReadyState.Closed), (completions, client.ReadyState));
        Assert.Empty(told);
        Assert.Equal((HttpMethod.Delete, Token), ((await fetch.CallOf(1)).Method, fetch.Calls[1].ConnectionToken));

        // a connect after it opens, and its close alone is told
        var again = client.Connect(target with { CancellationToken = Cancelled });

        (await fetch.CallOf(2)).Answer(DrawnOf(false));
        await again.WaitAsync(Patience, Cancelled);
        Assert.Equal(ReadyState.Open, client.ReadyState);
        await client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.Equal(["close True True"], Told(told));
        Assert.Equal((HttpMethod.Delete, Token), ((await fetch.CallOf(3)).Method, fetch.Calls[3].ConnectionToken));
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_to_connect_where_no_connection_is_drawn_and_lets_go_of_one_drawn_as_it_gave_up()
    {
        using var refused = new Fetch();
        await using var client = new HttpTransportClient(NotListening with { Handler = refused });
        var connecting = client.Connect(new HttpTransportClientConnectOptions { Host = "::1", Pathname = "api", Port = 8_080, Secured = true, CancellationToken = Cancelled });

        // a gateway's unmarked refusal is named by its status alone
        (await refused.CallOf(0)).Answer(new Answer { Status = 503 });

        Assert.Equal("the server drew no connection: 503", (await Assert.ThrowsAsync<HttpRequestException>(() =>
        {
            return connecting.WaitAsync(Patience, Cancelled);
        })).Message);

        foreach (var (answer, message) in new[]
        {
            (new Answer { Status = 503, Headers = new Dictionary<string, string> { [HttpTransport.RefusalHeader] = "busy" } }, "the server drew no connection: 503 busy"),
            (new Answer { Status = 403, Headers = new Dictionary<string, string> { [HttpTransport.RefusalHeader] = "host-refused" } }, "the server drew no connection: 403 host-refused"),
            (new Answer { Status = 502 }, "the server drew no connection: 502"),
        })
        {
            using var named = new Fetch();
            await using var naming = new HttpTransportClient(NotListening with { Handler = named });
            var connectingNamed = naming.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, CancellationToken = Cancelled });

            (await named.CallOf(0)).Answer(answer);

            Assert.Equal(message, (await Assert.ThrowsAsync<HttpRequestException>(() =>
            {
                return connectingNamed.WaitAsync(Patience, Cancelled);
            })).Message);
        }

        // a token without its 201, or a 201 without its token, draws nothing
        foreach (var answer in new[]
        {
            new Answer { Status = 200, Headers = new Dictionary<string, string> { [HttpTransport.ConnectionTokenHeader] = Token } },
            new Answer { Status = 201 },
        })
        {
            using var odd = new Fetch();
            await using var oddly = new HttpTransportClient(NotListening with { Handler = odd });
            var connectingOddly = oddly.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, CancellationToken = Cancelled });

            (await odd.CallOf(0)).Answer(answer);

            Assert.Equal($"the server drew no connection: {answer.Status}", (await Assert.ThrowsAsync<HttpRequestException>(() =>
            {
                return connectingOddly.WaitAsync(Patience, Cancelled);
            })).Message);
        }

        Assert.Equal("https://[::1]:8080/api", refused.Calls[0].Uri);
        Assert.Equal(ReadyState.Closed, client.ReadyState);

        using var unreachable = new Fetch();
        await using var failed = new HttpTransportClient(NotListening with { Handler = unreachable });
        var failing = failed.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 1, CancellationToken = Cancelled });

        (await unreachable.CallOf(0)).Fail(new HttpRequestException("connect ECONNREFUSED"));

        Assert.Contains("connect ECONNREFUSED", (await Assert.ThrowsAsync<HttpRequestException>(() =>
        {
            return failing.WaitAsync(Patience, Cancelled);
        })).Message, StringComparison.Ordinal);

        // timed out: its exchange aborted
        var time = new FakeTimeProvider();
        using var slow = new Fetch();
        await using var late = new HttpTransportClient(NotListening with { Handler = slow, Clock = time });
        var lateConnecting = late.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, Timeout = TimeSpan.FromMilliseconds(20), CancellationToken = Cancelled });
        var slowly = await slow.CallOf(0);

        time.Advance(TimeSpan.FromMilliseconds(20));

        Assert.Equal("timed out after 20ms", (await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return lateConnecting.WaitAsync(Patience, Cancelled);
        })).Message);
        await slowly.Aborted.WaitAsync(Patience, Cancelled);
        Assert.Equal("/bead", new HttpTransportClientConnectOptions { Host = Host, Port = 80 }.Pathname);
    }

    // the TypeScript side drops its connection by `[dispose]`, unseen; DisposeAsync is its
    // asyncDispose, which closes an open connection
    [Fact]
    public async Task A_drop_aborts_what_is_in_flight_tells_the_server_and_a_dispose_while_connecting_rejects_the_connect()
    {
        await using var faked = await ConnectFake(NotListening);
        var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));
        var inFlight = await faked.Fetch.CallOf(1);

        await faked.Client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

        await sending.WaitAsync(Patience, Cancelled);
        Assert.True(inFlight.IsAborted);
        Assert.Equal((HttpMethod.Delete, Token), ((await faked.Fetch.CallOf(2)).Method, faked.Fetch.Calls[2].ConnectionToken));
        Assert.Equal(ReadyState.Closed, faked.Client.ReadyState);

        using var connecting = new Fetch();
        await using var disposed = new HttpTransportClient(NotListening with { Handler = connecting });
        var attempt = disposed.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, CancellationToken = Cancelled });

        await connecting.CallOf(0);
        await disposed.DisposeAsync();

        Assert.Equal("the transport client was disposed as it connected", (await Assert.ThrowsAsync<HttpRequestException>(() =>
        {
            return attempt.WaitAsync(Patience, Cancelled);
        })).Message);
    }

    [Fact]
    public async Task Disconnects_quickly_without_waiting_on_the_server_which_is_told_all_the_same()
    {
        await using var faked = await ConnectFake(NotListening, new Fetch { IsDeleteHeld = true });
        var again = new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, CancellationToken = Cancelled };
        Task? connecting = null;

        // a listener of its close connects again, and keeps that connect
        faked.Client.Close += (_, _) =>
        {
            connecting ??= faked.Client.Connect(again);
        };

        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsClean = false, IsQuick = true }).WaitAsync(Patience, Cancelled);

        // * its close told last: what its listener started is not undone, and a second connect is
        // refused by it
        Assert.True(faked.Client.ReadyState is ReadyState.Connecting or ReadyState.Open, $"{faked.Client.ReadyState}");
        var refused = (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return faked.Client.Connect(again);
        })).Message;

        Assert.True(refused is "the transport client is already connecting" or "the transport client is already open", refused);
        Assert.Equal((false, true), await faked.Closed());
        Assert.NotNull(connecting);

        // one POST more, which opens
        var reopened = await faked.Fetch.CallOf(2);

        Assert.Equal((HttpMethod.Post, 3), (reopened.Method, faked.Fetch.Count));
        reopened.Answer(DrawnOf(false));
        await connecting.WaitAsync(Patience, Cancelled);

        var deleted = await faked.Fetch.CallOf(1);

        Assert.Equal((HttpMethod.Delete, Token, false), (deleted.Method, deleted.ConnectionToken, deleted.Answered.IsCompleted));
    }

    // an open client's, as the WebSocket transport client's "reconnects an open transport without
    // emitting close" pins too: the connection replaced is let go of at the server, no close here
    [Fact]
    public async Task Reconnects_to_a_connection_drawn_anew()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);
        var closes = ClosesOf(client);

        await client.Connect(started.Target() with { CancellationToken = Cancelled });

        var first = await Next(started.Connections);

        await client.Reconnect().WaitAsync(Patience, Cancelled);

        var opened = await Next(started.Connections);

        Assert.Equal(ReadyState.Open, client.ReadyState);
        Assert.NotEqual(first, opened);
        // its DELETE nobody waits on may come after the connect that replaced it
        Assert.Equal(first, (await Next(started.Closes)).ConnectionHandle);
        Assert.Equal([opened], started.Server.ConnectionHandles);
        Assert.True(closes.Reader.Count == 0);
        await client.CloseConnection().WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public void Marks_its_refusals_as_the_server_does()
    {
        Assert.Equal(("bead-refusal", "connection-unknown"), (HttpTransport.RefusalHeader, HttpRefusals.ConnectionUnknown));
    }

    // redirects, spec 15.6: a raw listener answers an exchange with a redirect to a second, the
    // target, which keeps every request; a server stands behind the first where an exchange must
    // reach one

    [Fact]
    public async Task Fails_its_connect_on_a_redirect_301_302_303_307_or_308_naming_its_status_its_target_hearing_nothing()
    {
        await using var target = Elsewhere();
        var failures = new List<(string, ReadyState)>();

        // its status alone, a mark it carries unread
        foreach (var (status, mark) in Redirects.SelectMany((status) =>
        {
            return new (int, string?)[] { (status, null), (status, HttpRefusals.Busy) };
        }))
        {
            await using var origin = new Raw((_, _) =>
            {
                return RedirectOf(status, (target, mark));
            });
            await using var client = new HttpTransportClient();

            var thrown = await Assert.ThrowsAsync<HttpRequestException>(() =>
            {
                return client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = origin.Port, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            failures.Add((thrown.Message, client.ReadyState));
        }

        Assert.Equal(
            Redirects.SelectMany((status) =>
            {
                return Enumerable.Repeat(($"the server drew no connection: {status}", ReadyState.Closed), 2);
            }),
            failures);
        Assert.Empty(target.Asked);
    }

    [Fact]
    public async Task Counts_a_send_answered_with_a_redirect_301_302_303_307_or_308_lost_its_target_hearing_nothing()
    {
        await using var started = await Started.Start();
        await using var target = Elsewhere();

        foreach (var status in Redirects)
        {
            // the connect and the release reach the server; the send is redirected
            await using var origin = new Raw((asked, token) =>
            {
                return asked.Method == "POST" && asked.Headers.ContainsKey(HttpTransport.ConnectionTokenHeader)
                    ? RedirectOf(status, (target, null))
                    : ForwardedTo(started.Port, (asked, token));
            });
            var (client, heard) = HearingClient(NotListening);

            await using (client)
            {
                var closes = ClosesOf(client);

                await client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = origin.Port, CancellationToken = Cancelled });

                var connectionHandle = await Next(started.Connections);

                // resolved: whether the server had it is not known
                await client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false)).WaitAsync(Patience, Cancelled);

                Assert.Equal((false, false), await Next(closes));
                Assert.Equal(ReadyState.Closed, client.ReadyState);
                // released: its DELETE reached the server, which ended the connection
                Assert.Equal((true, connectionHandle), await Next(started.Closes));
                Assert.Empty(started.Server.Clients);
                Assert.Equal(1, origin.CountOf("DELETE"));
                Assert.True(heard.Reader.Count == 0);
            }
        }

        Assert.Empty(target.Asked);
    }

    // the second wait is drawn between 0.5 and 1 s, borne on the real clock
    [Fact]
    public async Task Listens_again_after_a_listen_answered_with_a_redirect_its_target_hearing_nothing()
    {
        await using var started = await Started.Start();
        await using var target = Elsewhere();
        var listens = 0;

        // the first listen answered 302, the next 307, then each handed to the server
        await using var origin = new Raw((asked, token) =>
        {
            if (asked.Method == "GET")
            {
                switch (Interlocked.Increment(ref listens))
                {
                    case 1:
                        return RedirectOf(302, (target, null));
                    case 2:
                        return RedirectOf(307, (target, null));
                }
            }

            return ForwardedTo(started.Port, (asked, token));
        });
        var client = new HttpTransportClient();
        var heard = Channel.CreateUnbounded<(byte[] Bytes, int Listens)>();
        var envelope = EnvelopeOf(EnvelopeKind.Notification, (1, 0));

        client.Message += (message) =>
        {
            heard.Writer.TryWrite((message.Bytes.ToArray(), origin.CountOf("GET")));
        };

        await using (client)
        {
            await client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = origin.Port, CancellationToken = Cancelled });

            var connectionHandle = await Next(started.Connections);
            var sending = started.Server.Send(new TransportMessage(envelope, false), connectionHandle);

            var received = await Next(heard);

            Assert.Equal(envelope, received.Bytes);
            await sending.WaitAsync(Patience, Cancelled);
            Assert.Equal(ReadyState.Open, client.ReadyState);
            Assert.Equal(3, received.Listens);
            Assert.Empty(target.Asked);
            await client.CloseConnection().WaitAsync(Patience, Cancelled);
        }

        Assert.Empty(target.Asked);
    }

    [Fact]
    public async Task Leaves_a_redirect_s_bead_refusal_unread_a_send_so_answered_is_lost_and_a_listen_listened_again()
    {
        await using var started = await Started.Start();
        await using var target = Elsewhere();

        // a send so answered: resolved, never rejected, and its connection released, never let go
        // of untold
        await using (var origin = new Raw((asked, token) =>
        {
            return asked.Method == "POST" && asked.Headers.ContainsKey(HttpTransport.ConnectionTokenHeader)
                ? RedirectOf(307, (target, HttpRefusals.ConnectionUnknown))
                : ForwardedTo(started.Port, (asked, token));
        }))
        {
            await using var sender = new HttpTransportClient(NotListening);
            var closes = ClosesOf(sender);

            await sender.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = origin.Port, CancellationToken = Cancelled });

            var connectionHandle = await Next(started.Connections);

            await sender.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false)).WaitAsync(Patience, Cancelled);

            Assert.Equal((false, false), await Next(closes));
            Assert.Equal((true, connectionHandle), await Next(started.Closes));
            Assert.Equal(1, origin.CountOf("DELETE"));
        }

        // a listen so answered: listened again at once, its connection kept
        var listens = 0;

        await using (var origin = new Raw((asked, token) =>
        {
            return asked.Method == "GET" && Interlocked.Increment(ref listens) == 1
                ? RedirectOf(307, (target, HttpRefusals.ConnectionUnknown))
                : ForwardedTo(started.Port, (asked, token));
        }))
        {
            var (listener, heard) = HearingClient(new HttpTransportClientOptions());
            var envelope = EnvelopeOf(EnvelopeKind.Notification, (1, 0));

            await using (listener)
            {
                await listener.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = origin.Port, CancellationToken = Cancelled });

                var connectionHandle = await Next(started.Connections);
                var sending = started.Server.Send(new TransportMessage(envelope, false), connectionHandle);

                Assert.Equal(envelope, await Next(heard));
                await sending.WaitAsync(Patience, Cancelled);
                Assert.Equal(ReadyState.Open, listener.ReadyState);
                await listener.CloseConnection().WaitAsync(Patience, Cancelled);
            }
        }

        Assert.Empty(target.Asked);
    }

    // spec 15.40; RFC 3986 §6.2.2: its URI keeps the path as written, and a handler that builds the
    // same URI anew, or one its build normalizes, followed nothing
    [Fact]
    public async Task Reads_a_handler_that_rebuilds_the_same_URI_as_following_no_redirect()
    {
        foreach (var pathname in new[] { "/", "bead%7epath", "A/./bead%2fpath" })
        {
            await using var server = new HttpTransportServer(new HttpTransportServerOptions { Pathname = pathname });
            var port = (await server.Start(new TransportServerStartOptions { Address = Host, FindOpenPort = true, CancellationToken = Cancelled })).Port;
            using var rebuilding = new Rebuilding(new SocketsHttpHandler { AllowAutoRedirect = false });
            await using var client = new HttpTransportClient(NotListening with { Handler = rebuilding });

            await client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = port, Pathname = pathname, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);

            Assert.Equal((pathname, ReadyState.Open), (pathname, client.ReadyState));
            Assert.True(rebuilding.Rebuilt > 0);
        }
    }

    [Fact]
    public async Task Catches_a_redirect_followed_all_the_same_its_connect_fails_and_a_send_or_a_listen_loses_its_connection()
    {
        await using var started = await Started.Start();

        // a 302 turns its POST into a GET, a 307 keeps it
        foreach (var status in new[] { 302, 307 })
        {
            await using var target = Elsewhere();
            using var following = new Following(new SocketsHttpHandler { AllowAutoRedirect = false });

            // its connect: what the target drew is none of its own, and nothing is released
            await using (var origin = new Raw((_, _) =>
            {
                return RedirectOf(status, (target, null));
            }))
            {
                await using var connecting = new HttpTransportClient(NotListening with { Handler = following });

                Assert.Equal("the server drew no connection: a redirect followed", (await Assert.ThrowsAsync<HttpRequestException>(() =>
                {
                    return connecting.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = origin.Port, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                })).Message);
                Assert.Equal(ReadyState.Closed, connecting.ReadyState);
                Assert.Equal([status == 302 ? "GET" : "POST"], target.Asked.Select((asked) =>
                {
                    return asked.Method;
                }));
            }

            // a send and a listen: their connection lost, released at the origin, nothing the target
            // answered heard
            foreach (var isListening in new[] { false, true })
            {
                var redirected = 0;
                var before = target.Asked.Count;

                await using var origin = new Raw((asked, token) =>
                {
                    var isExchange = asked.Method == (isListening ? "GET" : "POST") && asked.Headers.ContainsKey(HttpTransport.ConnectionTokenHeader);

                    return isExchange && Interlocked.Increment(ref redirected) == 1
                        ? RedirectOf(status, (target, null))
                        : ForwardedTo(started.Port, (asked, token));
                });
                var (client, heard) = HearingClient(new HttpTransportClientOptions { Handler = following, IsListening = isListening });

                await using (client)
                {
                    var closes = ClosesOf(client);

                    await client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = origin.Port, CancellationToken = Cancelled });

                    var connectionHandle = await Next(started.Connections);

                    if (!isListening)
                    {
                        await client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false)).WaitAsync(Patience, Cancelled);
                    }

                    Assert.Equal((false, false), await Next(closes));
                    Assert.Equal(ReadyState.Closed, client.ReadyState);
                    Assert.Equal((true, connectionHandle), await Next(started.Closes));
                    Assert.Empty(started.Server.Clients);
                    Assert.Equal((1, 1), (redirected, origin.CountOf("DELETE")));
                    Assert.True(heard.Reader.Count == 0);
                    Assert.Equal([isListening || status == 302 ? "GET" : "POST"], target.Asked.Skip(before).Select((asked) =>
                    {
                        return asked.Method;
                    }));
                }
            }

            // the connect, then the send and the listen it followed, the target asked of each once
            Assert.Equal(3, target.Asked.Count);
            Assert.Equal(0, target.CountOf("DELETE"));
        }
    }

    [Fact]
    public async Task Refuses_a_given_handler_that_would_follow_a_redirect_AllowAutoRedirect_named_before_any_exchange()
    {
        // the platform's own, as each comes or innermost of handlers that delegate to it
        using var sockets = new SocketsHttpHandler();
        using var client = new HttpClientHandler();
        using var wrapped = new Following(new Following(new SocketsHttpHandler()));

        foreach (var handler in new HttpMessageHandler[] { sockets, client, wrapped })
        {
            var refused = Assert.Throws<ArgumentException>(() =>
            {
                return new HttpTransportClient(new HttpTransportClientOptions { Handler = handler });
            });

            Assert.Contains("AllowAutoRedirect", refused.Message, StringComparison.Ordinal);
            Assert.Equal("options", refused.ParamName);
        }

        // one that follows none, and one whose following cannot be read, which its answers are judged by
        using var notSockets = new SocketsHttpHandler { AllowAutoRedirect = false };
        using var notClient = new HttpClientHandler { AllowAutoRedirect = false };
        using var notWrapped = new Following(new SocketsHttpHandler { AllowAutoRedirect = false });
        using var unwrapped = new Following();
        using var fetch = new Fetch();

        foreach (var handler in new HttpMessageHandler[] { notSockets, notClient, notWrapped, unwrapped, fetch })
        {
            await using var taken = new HttpTransportClient(new HttpTransportClientOptions { Handler = handler });

            Assert.Equal(ReadyState.Uninitialized, taken.ReadyState);
        }
    }

    // a server busy, or a router behind

    // spec 15.6, 15.7, 15.12.8
    [Fact]
    public async Task A_client_sends_again_a_non_request_refused_busy_once_its_Retry_After_passed()
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero));
        var clock = new ObservedClock(time);
        await using var faked = await ConnectFake(new HttpTransportClientOptions { Clock = clock, ExchangeTimeout = TimeSpan.FromSeconds(10), IsListening = false });

        // * a cancel refused 429, then 503 with a date: sent again each time its Retry-After passed
        var cancel = EnvelopeOf(EnvelopeKind.Cancel, (1, 0));
        var sending = faked.Client.Send(new TransportMessage(cancel, false));

        (await faked.Fetch.CallOf(1)).Answer(BusyOf(429, "2"));
        await ArmedFor(clock, TimeSpan.FromSeconds(2));
        time.Advance(TimeSpan.FromMilliseconds(1_999));

        Assert.Equal((2, false), (faked.Fetch.Count, sending.IsCompleted));

        time.Advance(TimeSpan.FromMilliseconds(1));
        (await faked.Fetch.CallOf(2)).Answer(BusyOf(503, (time.GetUtcNow() + TimeSpan.FromSeconds(3)).ToString("R", CultureInfo.InvariantCulture)));
        await ArmedFor(clock, TimeSpan.FromSeconds(3));
        time.Advance(TimeSpan.FromSeconds(3));

        // * a date far off waits no longer than what is left of its exchange's time
        (await faked.Fetch.CallOf(3)).Answer(BusyOf(503, "Thu, 01 Jan 2099 00:00:00 GMT"));
        await ArmedFor(clock, TimeSpan.FromSeconds(5));
        time.Advance(TimeSpan.FromMilliseconds(4_999));

        Assert.Equal((4, false), (faked.Fetch.Count, sending.IsCompleted));

        time.Advance(TimeSpan.FromMilliseconds(1));
        (await faked.Fetch.CallOf(4)).Answer(new Answer { Status = 204 });
        await sending.WaitAsync(Patience, Cancelled);

        Assert.All(faked.Fetch.Calls.Skip(1), (call) =>
        {
            Assert.Equal(HttpMethod.Post, call.Method);
            Assert.Equal(cancel, call.Body);
        });

        // a request refused busy fails its send at once: the application decides
        var request = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (3, 0)), false));

        (await faked.Fetch.CallOf(5)).Answer(BusyOf(429, "1"));

        Assert.Equal(
            "the server refused the exchange: 429 busy",
            (await Assert.ThrowsAsync<IOException>(() =>
            {
                return request.WaitAsync(Patience, Cancelled);
            })).Message);

        time.Advance(TimeSpan.FromSeconds(5));

        Assert.Equal((6, ReadyState.Open), (faked.Fetch.Count, faked.Client.ReadyState));

        // * still refused past its exchange timeout from its first send: its exchange lost, and the
        // connection with it
        var lost = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Cancel, (5, 0)), false));

        // * the first with no Retry-After, which waits the server's own second (RFC 9110 §10.2.3)
        for (var index = 6; index < 17; index += 1)
        {
            (await faked.Fetch.CallOf(index)).Answer(index == 6 ? RefusalOf(429, HttpRefusals.Busy) : BusyOf(429, "1"));

            if (index < 16)
            {
                await ArmedFor(clock, TimeSpan.FromSeconds(1));
                time.Advance(TimeSpan.FromSeconds(1));
            }
        }

        Assert.Equal(
            "the server refused the exchange: 429 busy",
            (await Assert.ThrowsAsync<IOException>(() =>
            {
                return lost.WaitAsync(Patience, Cancelled);
            })).Message);
        Assert.Equal((false, false), await faked.Closed());
        Assert.Equal(HttpMethod.Delete, (await faked.Fetch.CallOf(17)).Method);
    }

    // spec 15.6, 15.7, 15.12
    [Fact]
    public async Task A_client_whose_exchangeTimeout_is_never_sends_again_a_non_request_refused_busy_past_2_31_minus_1_ms()
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero));
        var clock = new ObservedClock(time);
        await using var faked = await ConnectFake(new HttpTransportClientOptions { Clock = clock, ExchangeTimeout = Timeout.InfiniteTimeSpan, IsListening = false });

        // * a cancel refused busy, its Retry-After past what a timer holds: each wait the longest a
        // timer holds, and sent again past it, its exchange never lost
        var cancel = EnvelopeOf(EnvelopeKind.Cancel, (1, 0));
        var sending = faked.Client.Send(new TransportMessage(cancel, false));

        for (var index = 1; index < 3; index += 1)
        {
            (await faked.Fetch.CallOf(index)).Answer(BusyOf(429, "2147484"));
            await ArmedFor(clock, Clocks.LongestTimer);
            time.Advance(Clocks.LongestTimer - Millisecond);

            Assert.Equal((index + 1, false), (faked.Fetch.Count, sending.IsCompleted));

            time.Advance(Millisecond);
        }

        (await faked.Fetch.CallOf(3)).Answer(new Answer { Status = 204 });
        await sending.WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Open, faked.Client.ReadyState);
        Assert.All(faked.Fetch.Calls.Skip(1), (call) =>
        {
            Assert.Equal(HttpMethod.Post, call.Method);
            Assert.Equal(cancel, call.Body);
        });
    }

    // spec 15.12.17
    [Fact]
    public async Task A_paused_HTTP_client_asks_no_listen_and_holds_the_rest_of_a_batch()
    {
        await using var faked = await ConnectFake(ListeningOn(new FakeTimeProvider()));
        var envelopes = new uint[] { 1, 3, 5 }.Select((callId) =>
        {
            return EnvelopeOf(EnvelopeKind.Cancel, (callId, 0));
        }).ToArray();

        // * a router at its bound pauses within the hand: the rest of the batch it read is held
        faked.Client.Message += (_) =>
        {
            if (faked.Heard.Count == 1)
            {
                faked.Client.Pause();
            }
        };
        (await faked.Fetch.CallOf(1)).Answer(Batch(1, envelopes));
        await Task.Delay(TimeSpan.FromMilliseconds(50), Cancelled);

        Assert.Equal([envelopes[0]], faked.Heard);
        Assert.Equal(2, faked.Fetch.Count);

        faked.Client.Resume();

        // what it held handed on in order, then its listen asked again, acknowledging the batch
        var next = await faked.Fetch.CallOf(2);

        Assert.Equal(envelopes, faked.Heard);
        Assert.Equal("3", next.After);

        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    // spec 15.12.17
    [Fact]
    public async Task A_paused_HTTP_client_whose_connection_goes_while_it_holds_a_batch_asks_no_listen_after_it()
    {
        await using var faked = await ConnectFake(ListeningOn(new FakeTimeProvider()));

        faked.Client.Pause();
        (await faked.Fetch.CallOf(1)).Answer(Batch(1, EnvelopeOf(EnvelopeKind.Cancel, (1, 0))));
        await Task.Delay(TimeSpan.FromMilliseconds(50), Cancelled);

        Assert.Empty(faked.Heard);
        Assert.Equal(2, faked.Fetch.Count);

        // * its listen waits on its pause, and ends with its connection: its DELETE alone goes after
        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
        faked.Client.Resume();
        await Task.Delay(TimeSpan.FromMilliseconds(50), Cancelled);

        Assert.Empty(faked.Heard);
        Assert.Equal([HttpMethod.Post, HttpMethod.Get, HttpMethod.Delete], faked.Fetch.Calls.Select((call) =>
        {
            return call.Method;
        }));
    }

    // spec 15.6
    [Fact]
    public async Task A_non_request_waiting_its_Retry_After_as_its_connection_goes_is_sent_no_more()
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero));
        await using var faked = await ConnectFake(new HttpTransportClientOptions { Clock = new ObservedClock(time), IsListening = false });
        var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Cancel, (1, 0)), false));

        (await faked.Fetch.CallOf(1)).Answer(new Answer
        {
            Status = 429,
            Headers = new Dictionary<string, string> { [HttpTransport.RefusalHeader] = HttpRefusals.Busy, ["retry-after"] = "2" },
        });
        await Task.Delay(TimeSpan.FromMilliseconds(50), Cancelled);
        time.Advance(TimeSpan.FromSeconds(1));

        // * as any send whose connection drops: settled, and sent no more
        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
        time.Advance(TimeSpan.FromSeconds(5));
        await sending.WaitAsync(Patience, Cancelled);

        Assert.Equal([HttpMethod.Post, HttpMethod.Post, HttpMethod.Delete], faked.Fetch.Calls.Select((call) =>
        {
            return call.Method;
        }));
    }

    // listening

    // spec 15.10
    [Fact]
    public async Task Says_at_connect_that_it_listens_then_listens_a_batch_heard_in_order_acknowledged_by_the_next_listen()
    {
        await using var faked = await ConnectFake(ListeningOn(new FakeTimeProvider()) with { Wait = TimeSpan.FromSeconds(1) });
        var first = EnvelopeOf(EnvelopeKind.Notification, (1, 0));
        var second = EnvelopeOf(EnvelopeKind.Request, (2, 2));
        var listen = await faked.Fetch.CallOf(1);
        var credentials = Channel.CreateUnbounded<string?>();

        // what a listen brings back carries no credential
        faked.Client.Message += (message) =>
        {
            credentials.Writer.TryWrite(message.Credential);
        };

        Assert.Equal("?1", faked.Fetch.Calls[0].Listen);
        Assert.Equal(
            ($"http://{Host}:8080/bead", "0", "1000", Token, HttpMethod.Get),
            (listen.Uri, listen.After, listen.Wait, listen.ConnectionToken, listen.Method));

        listen.Answer(Batch(1, first, second));

        Assert.Equal("2", (await faked.Fetch.CallOf(2)).After);
        Assert.Equal([first, second], faked.Heard);
        Assert.Equal([null, null], new[] { await Next(credentials), await Next(credentials) });

        // nothing, and it listens again at the same point
        (await faked.Fetch.CallOf(2)).Answer(new Answer { Status = 204 });

        Assert.Equal("2", (await faked.Fetch.CallOf(3)).After);

        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);

        await faked.Fetch.Calls[3].Aborted.WaitAsync(Patience, Cancelled);
        Assert.Equal(TimeSpan.FromSeconds(25), new HttpTransportClientOptions().Wait);
    }

    // spec 15.9
    [Fact]
    public async Task Listens_at_its_connection_s_URL_alone_its_cursor_in_bead_after_and_its_wait_in_bead_wait()
    {
        var fetch = new Fetch();
        await using var faked = new Faked(new HttpTransportClient(ListeningOn(new FakeTimeProvider()) with { Handler = fetch, Wait = TimeSpan.Zero }), fetch);
        var connecting = faked.Client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, Pathname = "/api/bead", CancellationToken = Cancelled });
        var envelope = EnvelopeOf(EnvelopeKind.Notification, (1, 0));

        (await fetch.CallOf(0)).Answer(new Answer
        {
            Status = 201,
            Headers = new Dictionary<string, string> { [HttpTransport.ConnectionTokenHeader] = Token, [HttpTransport.ListenHeader] = "?1" },
        });
        await connecting.WaitAsync(Patience, Cancelled);
        (await fetch.CallOf(1)).Answer(Batch(1, envelope));
        (await fetch.CallOf(2)).Answer(new Answer { Status = 204 });
        await fetch.CallOf(3);
        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);

        // the connect, the listens, the DELETE: one URL, which a browser's preflight cache keys
        Assert.Equal(
            [$"http://{Host}:8080/api/bead"],
            fetch.Calls.Select((call) =>
            {
                return call.Uri;
            }).Distinct());
        Assert.Equal(
            [("0", "0"), ("1", "0"), ("1", "0")],
            fetch.Calls.Skip(1).Take(3).Select((call) =>
            {
                return (call.After, call.Wait);
            }));
    }

    [Fact]
    public async Task Reads_the_201_s_bead_listen_and_a_batch_s_bead_sequence_as_RFC_9651_Items_their_parameters_ignored()
    {
        var fetch = new Fetch();
        await using var faked = new Faked(new HttpTransportClient(ListeningOn(new FakeTimeProvider()) with { Handler = fetch }), fetch);
        var connecting = faked.Client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, CancellationToken = Cancelled });
        var envelope = EnvelopeOf(EnvelopeKind.Notification, (1, 0));

        (await fetch.CallOf(0)).Answer(new Answer
        {
            Status = 201,
            Headers = new Dictionary<string, string> { [HttpTransport.ConnectionTokenHeader] = Token, [HttpTransport.ListenHeader] = "?1;x" },
        });
        await connecting.WaitAsync(Patience, Cancelled);
        (await fetch.CallOf(1)).Answer(Batch(1, envelope) with
        {
            Headers = new Dictionary<string, string>
            {
                ["content-type"] = HttpTransport.BatchMediaType,
                [HttpTransport.SequenceHeader] = "1;x=2",
            },
        });

        Assert.Equal("1", (await fetch.CallOf(2)).After);
        Assert.Equal([envelope], faked.Heard);

        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Marks_what_a_listen_brings_back_as_what_may_overtake_and_never_what_a_POST_s_body_brings()
    {
        await using var faked = await ConnectFake(ListeningOn(new FakeTimeProvider()) with { Wait = TimeSpan.FromSeconds(1) });
        var listen = await faked.Fetch.CallOf(1);
        var marks = Channel.CreateUnbounded<bool>();

        faked.Client.Message += (message) =>
        {
            marks.Writer.TryWrite(message.MayOvertake);
        };

        // a request's own answer, in its POST's body
        var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

        (await faked.Fetch.CallOf(2)).Answer(new Answer { Status = 200, Headers = Bead, Body = EnvelopeOf(EnvelopeKind.Result, (1, 0)) });
        await sending.WaitAsync(Patience, Cancelled);

        Assert.False(await Next(marks));

        // what a listen brings back keeps no order with it (spec 15.9)
        listen.Answer(Batch(1, EnvelopeOf(EnvelopeKind.Result, (3, 0)), EnvelopeOf(EnvelopeKind.Failure, (3, 0)), EnvelopeOf(EnvelopeKind.Notification, (1, 0))));

        var overtaking = new[] { await Next(marks), await Next(marks), await Next(marks) };

        Assert.Equal([true, true, true], overtaking);

        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    // spec 15.10
    [Fact]
    public async Task Listens_again_from_where_it_was_when_a_listen_is_lost_at_once_then_later_and_later_drawn_apart_and_one_that_reaches_the_server_ends_the_losses()
    {
        var time = new FakeTimeProvider();
        var clock = new ObservedClock(time);
        await using var faked = await ConnectFake(ListeningOn(time) with { Clock = clock });
        var connected = clock.Armed.Count;
        var fetch = faked.Fetch;
        var envelope = EnvelopeOf(EnvelopeKind.Notification, (1, 0));
        var waits = new List<TimeSpan>();

        // the first loss is listened again at once
        (await fetch.CallOf(1)).Fail();

        Assert.Equal(3, fetch.Count);

        for (var losses = 2; losses <= 8; losses += 1)
        {
            var made = fetch.Count;

            // a batch cut before anything came whole is a loss as well
            if (losses == 3)
            {
                fetch.Calls[^1].Answer(Batch(1, envelope) with { IsBodyLost = true });
            }
            else
            {
                fetch.Calls[^1].Fail();
            }

            waits.Add(WaitedFor((fetch, made), time));
        }

        // a 200 of another type — a proxy's page — is lost too, its body unread
        var page = new TaskCompletionSource();
        var madeBefore = fetch.Count;

        fetch.Calls[^1].Answer(new Answer
        {
            Status = 200,
            Body = "<html>"u8.ToArray(),
            Headers = new Dictionary<string, string> { ["content-type"] = "text/html" },
            Read = page,
        });
        waits.Add(WaitedFor((fetch, madeBefore), time));

        // it reaches the server: the losses end, and the next is listened again at once
        fetch.Calls[^1].Answer(new Answer { Status = 204 });

        Assert.Equal(12, fetch.Count);

        fetch.Calls[^1].Fail();

        // each between half of its wait and all of it — 1 s, then twice as long, up to 30 — and
        // not each at the same point of it
        var ranges = waits.Zip(WholeRetries, (waited, seconds) =>
        {
            return (Waited: waited, Whole: TimeSpan.FromSeconds(seconds));
        }).ToList();

        Assert.Equal(8, ranges.Count);
        Assert.All(ranges, (range) =>
        {
            Assert.InRange(range.Waited, range.Whole / 2, range.Whole);
        });
        Assert.Contains(ranges, (range) =>
        {
            return range.Waited > range.Whole / 2 + Millisecond && range.Waited < range.Whole;
        });
        Assert.False(page.Task.IsCompleted);
        var delays = clock.Armed.Skip(connected).ToArray();

        Assert.Equal((TimeSpan.FromMinutes(5), TimeSpan.FromMinutes(5), 10), (delays[0], delays[^1], delays.Length));
        Assert.Equal((ReadyState.Open, 13), (faked.Client.ReadyState, fetch.Count));

        // what was cut on its way comes whole at last, and is heard once
        fetch.Calls[12].Answer(Batch(1, envelope) with { Read = page });

        Assert.Equal("1", (await fetch.CallOf(13)).After);
        Assert.Equal([envelope], faked.Heard);
        Assert.True(page.Task.IsCompletedSuccessfully);
        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    // spec 15.10
    [Fact]
    public async Task Counts_its_connection_lost_once_its_listens_were_lost_for_its_inactivity_timeout_and_tells_the_server()
    {
        using var fetch = LosingFetch();
        var time = new FakeTimeProvider();
        await using var client = new HttpTransportClient(new HttpTransportClientOptions { Handler = fetch, InactivityTimeout = TimeSpan.FromMilliseconds(40), Clock = time });
        var closes = ClosesOf(client);

        await client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, CancellationToken = Cancelled });

        // its last wait ends at its timeout, never after it
        time.Advance(TimeSpan.FromMilliseconds(39));

        Assert.Equal(ReadyState.Open, client.ReadyState);

        time.Advance(Millisecond);

        Assert.Equal((false, false), await Next(closes));

        var methods = fetch.Calls.Select((call) =>
        {
            return call.Method;
        }).ToList();

        // at once, then no later than its timeout, then no more
        Assert.Equal((HttpMethod.Delete, 3), (methods[^1], methods.Count((method) =>
        {
            return method == HttpMethod.Get;
        })));
        Assert.Equal(TimeSpan.FromMinutes(5), new HttpTransportClientOptions().InactivityTimeout);

        // a timeout within the second wait's range: whichever is drawn, it ends at its timeout
        for (var draws = 0; draws < 20; draws += 1)
        {
            var drawing = new FakeTimeProvider();
            await using var drawn = new HttpTransportClient(new HttpTransportClientOptions { Handler = fetch, InactivityTimeout = TimeSpan.FromMilliseconds(700), Clock = drawing });
            var closesDrawn = ClosesOf(drawn);

            await drawn.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, CancellationToken = Cancelled });
            drawing.Advance(TimeSpan.FromMilliseconds(699));

            Assert.Equal(ReadyState.Open, drawn.ReadyState);

            drawing.Advance(Millisecond);

            Assert.Equal((false, false), await Next(closesDrawn));
        }
    }

    [Fact]
    public async Task Times_its_inactivity_on_a_timer_never_on_its_clock_whether_the_clock_leaps_or_stands_still()
    {
        // a clock that leaps an hour at each reading buys nothing and costs nothing: three listens,
        // the last at its timeout
        using var leaping = LosingFetch();
        var time = new FakeTimeProvider();
        await using var onLeaps = new HttpTransportClient(new HttpTransportClientOptions
        {
            Handler = leaping,
            InactivityTimeout = TimeSpan.FromMilliseconds(40),
            Clock = new WaywardTime(time, true),
        });
        var closesOnLeaps = ClosesOf(onLeaps);

        await onLeaps.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, CancellationToken = Cancelled });
        time.Advance(TimeSpan.FromMilliseconds(39));

        Assert.Equal((ReadyState.Open, 2), (onLeaps.ReadyState, ListensOf(leaping)));

        time.Advance(Millisecond);

        Assert.Equal((false, false), await Next(closesOnLeaps));
        Assert.Equal((HttpMethod.Delete, 3), (leaping.Calls[^1].Method, ListensOf(leaping)));

        // one that stands still holds nothing open past its timeout: whichever wait is drawn, the one
        // under way then is cut, and the listen after it is the last
        using var standing = LosingFetch();
        var stillTime = new FakeTimeProvider();
        await using var onStill = new HttpTransportClient(new HttpTransportClientOptions
        {
            Handler = standing,
            InactivityTimeout = TimeSpan.FromMilliseconds(700),
            Clock = new WaywardTime(stillTime, false),
        });
        var closesOnStill = ClosesOf(onStill);

        await onStill.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, CancellationToken = Cancelled });
        stillTime.Advance(TimeSpan.FromMilliseconds(699));

        Assert.Equal(ReadyState.Open, onStill.ReadyState);

        stillTime.Advance(Millisecond);

        Assert.Equal((false, false), await Next(closesOnStill));
        Assert.Equal(HttpMethod.Delete, standing.Calls[^1].Method);
    }

    // its timeout ends on its own timer, so a timer that ends early ends it early, and buys no
    // listen more
    [Fact]
    public async Task Listens_three_times_within_its_inactivity_timeout_even_on_timers_that_end_early_and_never_a_fourth()
    {
        var gets = 0;
        using var fetch = new Fetch((call) =>
        {
            if (call.Method != HttpMethod.Get)
            {
                return call.Method == HttpMethod.Post ? DrawnOf(true) : new Answer { Status = 204 };
            }

            // a fourth is one too many: told gone, so that a burst ends there
            if (Interlocked.Increment(ref gets) > 3)
            {
                return RefusalOf(404, HttpRefusals.ConnectionUnknown);
            }

            throw new HttpRequestException("fetch failed");
        });
        var time = new FakeTimeProvider();
        await using var client = new HttpTransportClient(new HttpTransportClientOptions
        {
            Handler = fetch,
            InactivityTimeout = TimeSpan.FromMilliseconds(40),
            Clock = new HastyTime(time),
        });
        var closes = ClosesOf(client);

        await client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, CancellationToken = Cancelled });
        time.Advance(TimeSpan.FromMilliseconds(38));

        Assert.Equal((ReadyState.Open, 2), (client.ReadyState, Volatile.Read(ref gets)));

        time.Advance(Millisecond);

        Assert.Equal((false, false), await Next(closes));

        // and nothing after it
        time.Advance(TimeSpan.FromMinutes(1));

        Assert.Equal(3, Volatile.Read(ref gets));
        Assert.Equal(HttpMethod.Delete, fetch.Calls[^1].Method);
    }

    [Fact]
    public async Task A_listen_heard_ends_the_count_and_its_inactivity_timeout_runs_again_from_the_next_first_loss()
    {
        var time = new FakeTimeProvider();
        await using var faked = await ConnectFake(ListeningOn(time) with { InactivityTimeout = TimeSpan.FromMilliseconds(40) });
        var fetch = faked.Fetch;

        // lost, listened again at once, and heard 30 ms later
        (await fetch.CallOf(1)).Fail();

        var heard = await fetch.CallOf(2);

        time.Advance(TimeSpan.FromMilliseconds(30));
        heard.Answer(Batch(1, EnvelopeOf(EnvelopeKind.Notification, (1, 0))));
        await fetch.CallOf(3);

        // past where the first count would have ended, lost twice again
        time.Advance(TimeSpan.FromMilliseconds(20));
        fetch.Calls[3].Fail();
        (await fetch.CallOf(4)).Fail();

        // 40 ms from this first loss, not from the one before
        time.Advance(TimeSpan.FromMilliseconds(39));

        Assert.Equal((ReadyState.Open, 5), (faked.Client.ReadyState, fetch.Count));

        time.Advance(Millisecond);
        (await fetch.CallOf(5)).Fail();

        Assert.Equal((false, false), await faked.Closed());
        Assert.Equal(HttpMethod.Delete, (await fetch.CallOf(6)).Method);
    }

    [Fact]
    public async Task Loses_the_connection_on_a_batch_that_does_not_read_and_on_a_refusal_of_its_listen_told_it_is_gone_it_tells_the_server_nothing()
    {
        var envelope = EnvelopeOf(EnvelopeKind.Notification, (1, 0));
        var framed = BatchOf(envelope);
        var numbered = (string first) =>
        {
            return Batch(1, envelope) with
            {
                Headers = new Dictionary<string, string> { ["content-type"] = HttpTransport.BatchMediaType, [HttpTransport.SequenceHeader] = first },
            };
        };
        var answers = new[]
        {
            Batch(1, envelope) with { Headers = new Dictionary<string, string> { ["content-type"] = HttpTransport.BatchMediaType } },
            // numbered other than from the one after the last it heard, or by no Integer of RFC 9651
            numbered("one"),
            numbered("1.0"),
            numbered("1, 1"),
            numbered("2"),
            Batch(1) with { Body = [0, 0, 0, 0, .. framed] },
            Batch(1) with { Body = [] },
            Batch(1) with { IsBodiless = true },
            // ended in the middle of a length, or of an envelope
            Batch(1) with { Body = [.. framed, 0, 0] },
            Batch(1) with { Body = [.. framed, .. framed[..6]] },
            // an envelope past the client's limit, however whole
            Batch(1) with { Body = [0, 0, 0, 25, .. new byte[25]] },
            RefusalOf(409, HttpRefusals.ListenUndeclared),
            RefusalOf(404, HttpRefusals.ConnectionUnknown),
        };
        var told = new List<bool>();
        var heardOf = new List<int>();

        foreach (var answer in answers)
        {
            await using var faked = await ConnectFake(ListeningOn(new FakeTimeProvider()) with { MaximumBodyBytes = 24 });

            (await faked.Fetch.CallOf(1)).Answer(answer);

            Assert.Equal((false, false), await faked.Closed());
            heardOf.Add(faked.Heard.Count);
            told.Add(faked.Fetch.Calls.Any((call) =>
            {
                return call.Method == HttpMethod.Delete;
            }));
        }

        Assert.Equal([true, true, true, true, true, true, true, true, true, true, true, true, false], told);
        // what came whole before what does not read was heard, as it came
        Assert.Equal([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0], heardOf);

        // one of the limit exactly is heard
        await using var atLimit = await ConnectFake(ListeningOn(new FakeTimeProvider()) with { MaximumBodyBytes = 24 });
        var largest = EnvelopeOf(EnvelopeKind.Notification, (1, 16));

        (await atLimit.Fetch.CallOf(1)).Answer(Batch(1, largest));

        Assert.Equal("1", (await atLimit.Fetch.CallOf(2)).After);
        Assert.Equal([largest], atLimit.Heard);
        await atLimit.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    // spec 15.12: an int holds no other value that is no whole number above 0
    [Fact]
    public async Task Refuses_a_maximumBodyBytes_that_is_no_whole_number_above_0_as_it_is_built()
    {
        foreach (var value in new[] { 0, -1 })
        {
            var refusal = Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return new HttpTransportClient(new HttpTransportClientOptions { MaximumBodyBytes = value });
            });

            Assert.Equal(("MaximumBodyBytes", $"MaximumBodyBytes is a whole number above 0, not {value}"), (refusal.ParamName, refusal.Message.Split(" (Parameter", 2)[0]));
        }

        await using var client = new HttpTransportClient(new HttpTransportClientOptions { MaximumBodyBytes = 1 });

        Assert.Equal(ReadyState.Uninitialized, client.ReadyState);
    }

    // spec 15.1
    [Fact]
    public async Task Tells_an_envelope_past_maximumBodyBytes_an_answer_s_or_a_batch_s_on_error_before_its_close_naming_the_bound_and_its_value()
    {
        var toldOf = new List<string[]>();

        foreach (var answer in new[]
        {
            new Answer { Status = 200, Body = new byte[17], Headers = new Dictionary<string, string> { ["content-length"] = "17", ["content-type"] = HttpTransport.MediaType } },
            new Answer { Status = 200, Body = new byte[17], Headers = Bead },
            // an answer of another type, a gateway's: its close alone
            new Answer { Status = 200, Body = "<html>"u8.ToArray(), Headers = new Dictionary<string, string> { ["content-type"] = "text/html" } },
        })
        {
            await using var faked = await ConnectFake(NotListening with { MaximumBodyBytes = 16 });
            var told = EndOf(faked.Client);
            var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

            (await faked.Fetch.CallOf(1)).Answer(answer);
            await sending.WaitAsync(Patience, Cancelled);
            await faked.Closed();
            toldOf.Add(Told(told));
        }

        await using (var listening = await ConnectFake(ListeningOn(new FakeTimeProvider()) with { MaximumBodyBytes = 24 }))
        {
            var told = EndOf(listening.Client);

            (await listening.Fetch.CallOf(1)).Answer(Batch(1) with { Body = [0, 0, 0, 25, .. new byte[25]] });
            await listening.Closed();
            toldOf.Add(Told(told));
        }

        Assert.Equal([PastOf(16), PastOf(16), ["close False False"], PastOf(24)], toldOf);
    }

    [Fact]
    public async Task Writes_1_byte_for_a_maximumBodyBytes_of_1()
    {
        await using var faked = await ConnectFake(NotListening with { MaximumBodyBytes = 1 });
        var told = EndOf(faked.Client);
        var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

        (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = 200, Body = new byte[2], Headers = new Dictionary<string, string> { ["content-length"] = "2", ["content-type"] = HttpTransport.MediaType } });
        await sending.WaitAsync(Patience, Cancelled);
        await faked.Closed();

        Assert.Equal(["InvalidDataException: the connection is closed: an envelope past its maximumBodyBytes, 1 byte", "close False False"], Told(told));
    }

    // spec 15.1
    [Fact]
    public async Task Tells_a_batch_that_does_not_read_on_error_before_its_close_saying_what_of_it_does_not_and_a_refusal_of_its_listen_by_its_close_alone()
    {
        var envelope = EnvelopeOf(EnvelopeKind.Notification, (1, 0));
        var framed = BatchOf(envelope);
        var answers = new[]
        {
            Batch(1, envelope) with { Headers = new Dictionary<string, string> { ["content-type"] = HttpTransport.BatchMediaType } },
            Batch(1, envelope) with
            {
                Headers = new Dictionary<string, string> { ["content-type"] = HttpTransport.BatchMediaType, [HttpTransport.SequenceHeader] = "2" },
            },
            Batch(1) with { Body = [0, 0, 0, 0, .. framed] },
            Batch(1) with { Body = [] },
            Batch(1) with { IsBodiless = true },
            Batch(1) with { Body = [.. framed, 0, 0] },
            Batch(1) with { Body = [.. framed, .. framed[..6]] },
            RefusalOf(409, HttpRefusals.ListenUndeclared),
            RefusalOf(404, HttpRefusals.ConnectionUnknown),
        };
        var toldOf = new List<string[]>();

        foreach (var answer in answers)
        {
            await using var faked = await ConnectFake(ListeningOn(new FakeTimeProvider()) with { MaximumBodyBytes = 24 });
            var told = EndOf(faked.Client);

            (await faked.Fetch.CallOf(1)).Answer(answer);
            await faked.Closed();
            toldOf.Add(Told(told));
        }

        Assert.Equal(
            [
                UnreadOf("its bead-sequence not 1"),
                UnreadOf("its bead-sequence not 1"),
                UnreadOf("an envelope of 0 bytes"),
                UnreadOf("it holds no envelope"),
                UnreadOf("it holds no envelope"),
                UnreadOf("it ends within an envelope"),
                UnreadOf("it ends within an envelope"),
                ["close False False"],
                ["close False False"],
            ],
            toldOf);
    }

    [Fact]
    public async Task Asks_the_server_to_wait_its_wait_held_a_fraction_rounded_to_the_nearest_whole_millisecond()
    {
        await using var faked = await ConnectFake(ListeningOn(new FakeTimeProvider()) with { Wait = TimeSpan.FromMilliseconds(1.5) });

        Assert.Equal("2", (await faked.Fetch.CallOf(1)).Wait);
        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Pauses_between_listens_that_bring_nothing_and_listens_no_more_once_its_connection_went()
    {
        var time = new FakeTimeProvider();
        await using var faked = await ConnectFake(ListeningOn(time) with { Pause = TimeSpan.FromMilliseconds(60), Wait = TimeSpan.Zero });

        Assert.Equal("0", (await faked.Fetch.CallOf(1)).Wait);

        (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = 204 });
        time.Advance(TimeSpan.FromMilliseconds(20));
        Assert.Equal(2, faked.Fetch.Count);
        time.Advance(TimeSpan.FromMilliseconds(39));

        // not yet
        Assert.Equal(2, faked.Fetch.Count);

        time.Advance(Millisecond);
        await faked.Fetch.CallOf(2);

        // gone while it listens: what its listen brings back is heard by nobody, and it listens no more
        var lost = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

        (await faked.Fetch.CallOf(3)).Fail();
        await lost.WaitAsync(Patience, Cancelled);
        await faked.Closed();
        faked.Fetch.Calls[2].Answer(Batch(1, EnvelopeOf(EnvelopeKind.Notification, (1, 0))));
        await Task.Delay(20, Cancelled);

        Assert.Equal(
            [HttpMethod.Post, HttpMethod.Get, HttpMethod.Get, HttpMethod.Post, HttpMethod.Delete],
            faked.Fetch.Calls.Select((call) =>
            {
                return call.Method;
            }));
        Assert.Empty(faked.Heard);
    }

    [Fact]
    public async Task Hears_the_rest_of_a_batch_when_a_listener_throws_the_throw_reported()
    {
        await using var faked = await ConnectFake(ListeningOn(new FakeTimeProvider()));
        var thrown = new InvalidOperationException("a listener that throws");
        var errors = new ConcurrentQueue<Exception>();
        var throws = 1;
        var told = 0;

        faked.Client.Message += (_) =>
        {
            if (Interlocked.Exchange(ref throws, 0) == 1)
            {
                throw thrown;
            }
        };

        // a listener after it is told all the same
        faked.Client.Message += (_) =>
        {
            Interlocked.Increment(ref told);
        };
        faked.Client.Error += errors.Enqueue;
        (await faked.Fetch.CallOf(1)).Answer(Batch(1, EnvelopeOf(EnvelopeKind.Notification, (1, 0)), EnvelopeOf(EnvelopeKind.Notification, (3, 0))));

        Assert.Equal("2", (await faked.Fetch.CallOf(2)).After);
        Assert.Equal((2, 2), (faked.Heard.Count, Volatile.Read(ref told)));
        Assert.Equal([thrown], errors);
        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Hears_no_more_of_a_batch_once_its_connection_went_while_it_was_heard()
    {
        await using var faked = await ConnectFake(ListeningOn(new FakeTimeProvider()));
        var first = EnvelopeOf(EnvelopeKind.Notification, (1, 0));
        var heard = 0;

        faked.Client.Message += (message) =>
        {
            if (Interlocked.Increment(ref heard) == 1)
            {
                _ = faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
            }
        };
        (await faked.Fetch.CallOf(1)).Answer(Batch(1, first, EnvelopeOf(EnvelopeKind.Notification, (3, 0))));

        await Eventually(() =>
        {
            return faked.Client.ReadyState == ReadyState.Closed;
        });
        Assert.Equal([first], faked.Heard);
    }

    [Fact]
    public async Task Listens_again_after_a_status_nothing_marked_a_gateway_s_502_as_after_a_listen_lost()
    {
        await using var faked = await ConnectFake(ListeningOn(new FakeTimeProvider()));
        var envelope = EnvelopeOf(EnvelopeKind.Notification, (1, 0));

        (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = 502 });
        (await faked.Fetch.CallOf(2)).Answer(Batch(1, envelope));

        Assert.Equal("1", (await faked.Fetch.CallOf(3)).After);
        Assert.Equal([envelope], faked.Heard);
        Assert.Equal(ReadyState.Open, faked.Client.ReadyState);
        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Reads_a_batch_as_it_comes_a_byte_at_a_time_each_envelope_heard_as_soon_as_it_is_whole()
    {
        await using var faked = await ConnectFake(ListeningOn(new FakeTimeProvider()));
        var first = EnvelopeOf(EnvelopeKind.Notification, (1, 0));
        var second = EnvelopeOf(EnvelopeKind.Notification, (3, 5));
        var pieces = BatchOf(first, second).Select((piece) =>
        {
            return new[] { piece };
        }).ToArray();
        // the first envelope's length and bytes, then the batch ends
        var cut = 4 + first.Length;

        (await faked.Fetch.CallOf(1)).Answer(Batch(1) with { Pieces = pieces[..cut] });

        // the rest, in the next listen: from the one after the first
        Assert.Equal("1", (await faked.Fetch.CallOf(2)).After);
        Assert.Equal([first], faked.Heard);

        (await faked.Fetch.CallOf(2)).Answer(Batch(2) with { Pieces = pieces[cut..] });

        Assert.Equal("2", (await faked.Fetch.CallOf(3)).After);
        Assert.Equal([first, second], faked.Heard);
        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Hears_what_came_whole_of_a_batch_cut_on_its_way_and_listens_again_from_there_as_no_loss()
    {
        await using var faked = await ConnectFake(ListeningOn(new FakeTimeProvider()));
        var first = EnvelopeOf(EnvelopeKind.Notification, (1, 0));
        var framed = BatchOf(first, EnvelopeOf(EnvelopeKind.Notification, (3, 0)));

        (await faked.Fetch.CallOf(1)).Answer(Batch(1) with { Pieces = [framed[..(4 + first.Length + 2)]], Cut = new IOException("terminated") });

        Assert.Equal("1", (await faked.Fetch.CallOf(2)).After);

        // one loss after it is the first in a row: listened again, at once
        (await faked.Fetch.CallOf(2)).Fail();

        Assert.Equal("1", (await faked.Fetch.CallOf(3)).After);
        Assert.Equal([first], faked.Heard);
        Assert.Equal(ReadyState.Open, faked.Client.ReadyState);
        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Never_listens_where_the_server_did_not_say_its_listen_back()
    {
        using var fetch = new Fetch();
        await using var client = new HttpTransportClient(ListeningOn(new FakeTimeProvider()) with { Handler = fetch });
        var connecting = client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, CancellationToken = Cancelled });

        (await fetch.CallOf(0)).Answer(DrawnOf(false));
        await connecting.WaitAsync(Patience, Cancelled);
        await Task.Delay(20, Cancelled);

        Assert.Equal(("?1", 1, false), (fetch.Calls[0].Listen, fetch.Count, client.IsListening));
        await client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Says_nothing_of_listening_and_never_listens_when_told_not_to()
    {
        using var fetch = new Fetch();
        await using var client = new HttpTransportClient(NotListening with { Handler = fetch, Clock = new FakeTimeProvider() });
        var connecting = client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 80, CancellationToken = Cancelled });

        // a server that says a listen back all the same takes none from a client that asked for none
        (await fetch.CallOf(0)).Answer(DrawnOf(true));
        await connecting.WaitAsync(Patience, Cancelled);
        await Task.Delay(20, Cancelled);

        Assert.Equal((1, null, false), (fetch.Count, fetch.Calls[0].Listen, client.IsListening));
        await client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    // its guards and its reconnection, which the TypeScript side keeps once, in
    // createTransportClient, and this client keeps a copy of: the WebSocket transport client's twins

    [Fact]
    public async Task Refuses_a_connect_while_open_reaching_no_server()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);

        await client.Connect(started.Target() with { CancellationToken = Cancelled });
        await Next(started.Connections);

        var refused = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Connect(started.Target() with { CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal("the transport client is already open", refused.Message);
        Assert.Equal(ReadyState.Open, client.ReadyState);
        Assert.Single(started.Server.ConnectionHandles);
        Assert.True(started.Connections.Reader.Count == 0);
    }

    // spec 15.40
    [Fact]
    public async Task Sends_the_path_its_pathname_writes_octet_for_octet_in_its_POST_and_its_DELETE()
    {
        (string Pathname, string Target)[] cases =
        [
            ("bead path ", "/bead%20path%20"),
            ("bead%41path", "/bead%41path"),
            ("bead|path", "/bead%7Cpath"),
            ("bead%zzpath", "/bead%25zzpath"),
            ("bead[path]%", "/bead%5Bpath%5D%25"),
            ("//bead", "//bead"),
            ("beadé\"path", "/bead%C3%A9%22path"),
            ("a/../bead\\x", "/bead/x"),
            ("bead?x#y", "/bead%3Fx%23y"),
        ];

        foreach (var (pathname, target) in cases)
        {
            // * a peer that writes down each request line, and draws a connection on its POST
            var listener = new TcpListener(IPAddress.Loopback, 0);

            listener.Start();

            var serving = Task.Run(async () =>
            {
                var lines = new List<string>();

                for (var index = 0; index < 2; index += 1)
                {
                    using var socket = await listener.AcceptTcpClientAsync(Cancelled);
                    using var stream = socket.GetStream();
                    using var reader = new StreamReader(stream, Encoding.UTF8, leaveOpen: true);
                    var line = await reader.ReadLineAsync(Cancelled) ?? "";

                    lines.Add(line);

                    while (!string.IsNullOrEmpty(await reader.ReadLineAsync(Cancelled)))
                    {
                    }

                    var answer = line.StartsWith("POST", StringComparison.Ordinal)
                        ? $"HTTP/1.1 201 Created\r\n{HttpTransport.ConnectionTokenHeader}: {Token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        : "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

                    await stream.WriteAsync(Encoding.ASCII.GetBytes(answer), Cancelled);
                }

                return lines;
            }, Cancelled);

            try
            {
                await using var client = new HttpTransportClient(NotListening);

                await client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = ((IPEndPoint)listener.LocalEndpoint).Port, Pathname = pathname, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                Assert.Equal((pathname, ReadyState.Open), (pathname, client.ReadyState));
                await client.CloseConnection(new TransportClientDisconnectOptions()).WaitAsync(Patience, Cancelled);
                Assert.Equal([$"POST {target} HTTP/1.1", $"DELETE {target} HTTP/1.1"], await serving.WaitAsync(Patience, Cancelled));
            }
            finally
            {
                listener.Stop();
            }
        }
    }

    // spec 15.40
    [Fact]
    public async Task Connects_to_a_server_given_the_same_pathname_however_it_is_written()
    {
        foreach (var pathname in new[] { "/bead path ", "bead%41path", "bead|path", "bead[path]%", "bead%zz", "a/../bead", "bead?x", "//bead", "beadé{path}" })
        {
            await using var server = new HttpTransportServer(new HttpTransportServerOptions { Pathname = pathname });
            var port = (await server.Start(new TransportServerStartOptions { Address = Host, FindOpenPort = true, CancellationToken = Cancelled })).Port;
            await using var client = new HttpTransportClient(NotListening);

            await client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = port, Pathname = pathname, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            Assert.Equal((pathname, ReadyState.Open), (pathname, client.ReadyState));
            await client.CloseConnection(new TransportClientDisconnectOptions()).WaitAsync(Patience, Cancelled);
        }
    }

    // spec 15.40, 13.4, 7.7
    [Fact]
    public async Task Refuses_a_pathname_whose_path_holds_00_at_its_connect_after_its_host_and_before_anything_moves()
    {
        (string Pathname, string Escaped)[] cases = [("bead\u0000path", "bead\\u0000path"), ("bead%00path", "bead%00path")];

        foreach (var (pathname, escaped) in cases)
        {
            using var fetch = new Fetch();
            await using var client = new HttpTransportClient(NotListening with { Handler = fetch });
            var refused = await Assert.ThrowsAsync<ConnectException>(() =>
            {
                return client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, Pathname = pathname, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            Assert.Equal($"the pathname \"{escaped}\" writes a path that holds %00, which no Bead server takes", refused.Message);

            // * as it was, and not secure, though the loopback it names is: no exchange was made
            Assert.Equal((ReadyState.Uninitialized, false, 0), (client.ReadyState, client.IsSecure, fetch.Count));
        }

        // * the host is refused first
        using var spy = new Fetch();
        await using var named = new HttpTransportClient(NotListening with { Handler = spy });
        var host = await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return named.Connect(new HttpTransportClientConnectOptions { Host = "foo.123", Port = 8_080, Pathname = "bead%00path", CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(NoHost, host.Message);
        Assert.Equal((ReadyState.Uninitialized, false, 0), (named.ReadyState, named.IsSecure, spy.Count));
    }

    // spec 13.4, 15.15
    [Fact]
    public async Task Refuses_each_connect_target_refusal_of_the_vectors_before_anything_moves_its_state_its_security_and_its_target_as_they_were()
    {
        foreach (var entry in ConnectTargetRefusals.All)
        {
            using var fetch = new Fetch();
            await using var client = new HttpTransportClient(NotListening with { Handler = fetch });
            var refused = await Record.ExceptionAsync(() =>
            {
                return client.Connect(new HttpTransportClientConnectOptions { Host = entry.Host, Port = entry.Port, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            // * read once the refusal settled: a connect that moved hands its exchange on before it does
            Assert.True(refused is not null, entry.Name);
            Assert.Equal(
                (entry.Name, entry.IsPort ? typeof(ArgumentOutOfRangeException) : typeof(ConnectException), true, null, ReadyState.Uninitialized, false, 0),
                (entry.Name, refused.GetType(), refused.Message.StartsWith(entry.Words, StringComparison.Ordinal), refused.InnerException, client.ReadyState, client.IsSecure, fetch.Count));

            var reconnect = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            {
                return client.Reconnect(new TransportClientReconnectOptions()).WaitAsync(Patience, Cancelled);
            });

            Assert.Equal((entry.Name, "the transport client was never connected"), (entry.Name, reconnect.Message));
        }
    }

    // spec 13.4, 15.15
    [Fact]
    public async Task Refuses_a_secured_connect_to_a_host_no_TLS_server_name_holds_before_anything_moves_as_a_localhost()
    {
        using var fetch = new Fetch();
        await using var client = new HttpTransportClient(NotListening with { Handler = fetch });
        var refused = await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return client.Connect(new HttpTransportClientConnectOptions { Host = "-a.localhost", Port = 8_080, Secured = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        });

        // * read once the refusal settled: the target is judged before anything moves
        Assert.Equal((NoHost, null), (refused.Message, refused.InnerException));
        Assert.Equal((ReadyState.Uninitialized, false, 0), (client.ReadyState, client.IsSecure, fetch.Count));
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_a_connect_whose_signal_has_already_ended_before_anything_moves_its_state_its_security_and_its_target_as_they_were()
    {
        using var fetch = new Fetch();
        await using var client = new HttpTransportClient(NotListening with { Handler = fetch });
        using var ended = new CancellationTokenSource();
        await ended.CancelAsync();

        Assert.False(client.IsSecure);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return client.Connect(new HttpTransportClientConnectOptions { Host = "127.0.0.1", Port = 8_080, CancellationToken = ended.Token }).WaitAsync(Patience, Cancelled);
        });
        var reconnect = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Reconnect(new TransportClientReconnectOptions { CancellationToken = ended.Token }).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal("the transport client was never connected", reconnect.Message);
        Assert.Equal((ReadyState.Uninitialized, false, 0), (client.ReadyState, client.IsSecure, fetch.Count));
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_what_a_connect_is_given_in_15_15_s_order_the_first_that_fails()
    {
        (string Case, HttpTransportClientConnectOptions Given, string Refusal)[] cases =
        [
            ("its timeout before its port", new() { Host = "localhost", Port = 65_536, Timeout = TimeSpan.Zero }, "a connect's timeout is a number of milliseconds from 1 to 2147483647, or infinite for never, not 0"),
            ("its port before its host", new() { Host = "x y", Port = 65_536 }, "a connect's port is a whole number from 0 to 65535, not 65536"),
            ("its host before its path", new() { Host = "x y", Port = 8_080, Pathname = "bead%00path" }, NoHost),
        ];
        using var fetch = new Fetch();

        foreach (var (named, given, refusal) in cases)
        {
            await using var client = new HttpTransportClient(NotListening with { Handler = fetch });
            var refused = await Record.ExceptionAsync(() =>
            {
                return client.Connect(given with { CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            // * an ArgumentException's message ends with .NET's parameter suffix
            Assert.True(refused is not null, named);
            Assert.Equal((named, true, ReadyState.Uninitialized), (named, refused.Message.StartsWith(refusal, StringComparison.Ordinal), client.ReadyState));
        }

        Assert.Equal(0, fetch.Count);
    }

    // a socket here is a POST, which draws a connection
    [Fact]
    public async Task Refuses_a_second_connect_while_the_first_is_connecting_opening_one_socket_only()
    {
        using var fetch = new Fetch();
        await using var client = new HttpTransportClient(NotListening with { Handler = fetch });
        var first = client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, CancellationToken = Cancelled });

        Assert.Equal("the transport client is already connecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        })).Message);

        (await fetch.CallOf(0)).Answer(DrawnOf(false));
        await first.WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Open, client.ReadyState);
        Assert.Equal(1, fetch.Count);
    }

    [Fact]
    public async Task Refuses_a_connect_while_its_close_is_under_way_and_connects_again_once_closed()
    {
        // under way as long as its DELETE is held, whatever the machine's pace
        await using var faked = await ConnectFake(NotListening, new Fetch { IsDeleteHeld = true });
        var closing = faked.Client.CloseConnection();

        Assert.Equal("the transport client is already closing", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return faked.Client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        })).Message);

        (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = 204 });
        await closing.WaitAsync(Patience, Cancelled);

        var connecting = faked.Client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, CancellationToken = Cancelled });

        (await faked.Fetch.CallOf(2)).Answer(DrawnOf(false));
        await connecting.WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Open, faked.Client.ReadyState);
        await faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Says_whether_it_is_open_through_its_connect_its_reconnection_and_its_close()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);
        IRouterClientTransport transport = client;
        var reconnecting = new List<bool>();
        transport.Reconnect += () => { reconnecting.Add(transport.IsOpen); };

        Assert.False(transport.IsOpen);
        await client.Connect(started.Target() with { CancellationToken = Cancelled });
        Assert.True(transport.IsOpen);
        await client.Reconnect(new TransportClientReconnectOptions { CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        Assert.True(transport.IsOpen);
        Assert.Equal([false], reconnecting);
        await client.CloseConnection();
        Assert.False(transport.IsOpen);
    }

    [Fact]
    public async Task Reconnects_after_a_close()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);

        await client.Connect(started.Target() with { CancellationToken = Cancelled });
        await client.CloseConnection().WaitAsync(Patience, Cancelled);
        await client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.FromMilliseconds(10)), MaximumAttempts = 1 }).WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Open, client.ReadyState);
    }

    [Fact]
    public async Task Reconnects_to_the_target_of_the_last_accepted_connect()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);

        await client.Connect(started.Target() with { CancellationToken = Cancelled });
        await Next(started.Connections);

        // a target where the server draws no connection: a reconnection that took it would fail
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Connect(started.Target() with { Pathname = "/elsewhere", CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        });
        await client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero) }).WaitAsync(Patience, Cancelled);
        await Next(started.Connections);

        Assert.Equal(ReadyState.Open, client.ReadyState);
    }

    [Fact]
    public async Task Keeps_no_token_of_a_connect_for_its_reconnections()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);

        await client.Connect(started.Target() with { CancellationToken = source.Token });
        await source.CancelAsync();
        await client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero) }).WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Open, client.ReadyState);
    }

    [Fact]
    public async Task Refuses_to_reconnect_a_client_never_connected_leaving_it_uninitialized()
    {
        await using var client = new HttpTransportClient(NotListening);

        Assert.Equal("the transport client was never connected", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Reconnect().WaitAsync(Patience, Cancelled);
        })).Message);
        Assert.Equal(ReadyState.Uninitialized, client.ReadyState);
    }

    [Fact]
    public async Task Refuses_to_reconnect_while_a_close_is_under_way()
    {
        // under way as long as its DELETE is held, whatever the machine's pace
        await using var faked = await ConnectFake(NotListening, new Fetch { IsDeleteHeld = true });
        var closing = faked.Client.CloseConnection();

        Assert.Equal("the transport client cannot reconnect while closing", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return faked.Client.Reconnect().WaitAsync(Patience, Cancelled);
        })).Message);

        (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = 204 });
        await closing.WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Refuses_to_reconnect_while_a_connect_is_under_way_and_that_connect_still_opens()
    {
        using var fetch = new Fetch();
        await using var client = new HttpTransportClient(NotListening with { Handler = fetch });

        // under way as long as its POST is held, whatever the machine's pace
        var connecting = client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, CancellationToken = Cancelled });
        var held = await fetch.CallOf(0);

        Assert.Equal("the transport client cannot reconnect while connecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Reconnect().WaitAsync(Patience, Cancelled);
        })).Message);

        held.Answer(DrawnOf(false));
        await connecting.WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Open, client.ReadyState);
    }

    [Fact]
    public async Task Refuses_a_second_reconnection_leaving_the_first_alone()
    {
        var time = new FakeTimeProvider();
        await using var faked = await ConnectRefused(NotListening with { Clock = time });
        var taps = Channel.CreateUnbounded<(TimeSpan Delay, int Attempt)>();
        var first = faked.Client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = DelayOf(TimeSpan.FromMilliseconds(20)),
            Tap = (delay, attempt) =>
            {
                taps.Writer.TryWrite((delay, attempt));
            },
        });

        Assert.Equal("the transport client is already reconnecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return faked.Client.Reconnect().WaitAsync(Patience, Cancelled);
        })).Message);
        Assert.Equal(ReadyState.Reconnecting, faked.Client.ReadyState);

        (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = 503 });
        await Next(taps);
        time.Advance(TimeSpan.FromMilliseconds(20));
        (await faked.Fetch.CallOf(2)).Answer(DrawnOf(false));
        await first.WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Open, faked.Client.ReadyState);
        // the connect refused, then the first's two attempts: the second made none
        Assert.Equal(3, faked.Fetch.Count);
    }

    [Fact]
    public async Task Refuses_a_connect_while_it_waits_to_attempt_again()
    {
        var time = new FakeTimeProvider();
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        await using var faked = await ConnectRefused(NotListening with { Clock = time });
        var taps = Channel.CreateUnbounded<(TimeSpan Delay, int Attempt)>();
        var reconnecting = faked.Client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = DelayOf(TimeSpan.FromMinutes(1)),
            CancellationToken = source.Token,
            Tap = (delay, attempt) =>
            {
                taps.Writer.TryWrite((delay, attempt));
            },
        });

        (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = 503 });
        await Next(taps);

        Assert.Equal("the transport client is already reconnecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return faked.Client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        })).Message);

        await source.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });
        Assert.Equal(ReadyState.Closed, faked.Client.ReadyState);
        // the connect refused made no call
        Assert.Equal(2, faked.Fetch.Count);
    }

    [Fact]
    public async Task Raises_reconnect_once_as_it_starts_open_or_closed_and_not_on_a_misuse()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);
        var reconnects = 0;

        ((IRouterClientTransport)client).Reconnect += () =>
        {
            Interlocked.Increment(ref reconnects);
        };

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Reconnect().WaitAsync(Patience, Cancelled);
        });
        Assert.Equal(0, reconnects);

        await client.Connect(started.Target() with { CancellationToken = Cancelled });
        await client.Reconnect().WaitAsync(Patience, Cancelled);
        await client.CloseConnection().WaitAsync(Patience, Cancelled);
        await client.Reconnect().WaitAsync(Patience, Cancelled);

        Assert.Equal(2, reconnects);
    }

    [Fact]
    public async Task Reconnects_though_a_reconnect_listener_throws_the_throw_reported_the_next_listener_told()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);
        var thrown = new InvalidOperationException("a reconnect listener that throws");
        var reported = new List<Exception>();
        var told = 0;

        ((IRouterClientTransport)client).Reconnect += () =>
        {
            throw thrown;
        };
        ((IRouterClientTransport)client).Reconnect += () =>
        {
            Interlocked.Increment(ref told);
        };
        client.Error += (reason) =>
        {
            lock (reported)
            {
                reported.Add(reason);
            }
        };

        await client.Connect(started.Target() with { CancellationToken = Cancelled });
        var first = await Next(started.Connections);

        await client.Reconnect().WaitAsync(Patience, Cancelled);

        var opened = await Next(started.Connections);

        Assert.NotEqual(first, opened);

        // the reconnection went on to its attempt, which opened
        Assert.Equal(ReadyState.Open, client.ReadyState);
        Assert.Equal(1, told);
        lock (reported)
        {
            Assert.Equal([thrown], reported);
        }
    }

    [Fact]
    public async Task Throws_a_ReconnectException_carrying_the_last_failure_ending_closed()
    {
        await using var faked = await ConnectRefused(NotListening);
        var reconnecting = faked.Client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), MaximumAttempts = 2 });

        // each refused with a status of its own, which its failure names
        (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = 501 });
        (await faked.Fetch.CallOf(2)).Answer(new Answer { Status = 502 });

        var thrown = await Assert.ThrowsAsync<ReconnectException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal("attempt 2 reached", thrown.Message);
        Assert.Equal("the server drew no connection: 502", Assert.IsType<HttpRequestException>(thrown.InnerException).Message);
        Assert.Equal(ReadyState.Closed, faked.Client.ReadyState);
        // no attempt after the last
        Assert.Equal(3, faked.Fetch.Count);
    }

    [Fact]
    public async Task Never_attempts_with_a_token_cancelled_already_and_stops_at_the_wait_when_its_tap_cancels()
    {
        using var cancelled = new CancellationTokenSource();
        await using var faked = await ConnectFake(NotListening);
        var reconnects = 0;

        ((IRouterClientTransport)faked.Client).Reconnect += () =>
        {
            Interlocked.Increment(ref reconnects);
        };
        await cancelled.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return faked.Client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), CancellationToken = cancelled.Token });
        });

        // the open connection left alone: never let go of, and none drawn
        Assert.Equal(ReadyState.Open, faked.Client.ReadyState);
        Assert.Equal(0, reconnects);
        Assert.Equal(1, faked.Fetch.Count);

        using var source = new CancellationTokenSource();
        await using var failing = await ConnectRefused(NotListening);
        var reconnecting = failing.Client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = DelayOf(TimeSpan.FromMinutes(1)),
            CancellationToken = source.Token,
            Tap = (_, _) =>
            {
                source.Cancel();
            },
        });

        (await failing.Fetch.CallOf(1)).Answer(new Answer { Status = 503 });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(ReadyState.Closed, failing.Client.ReadyState);
        Assert.Equal(2, failing.Fetch.Count);
    }

    // spec 1.4
    [Fact]
    public async Task Refuses_a_fixed_delay_out_of_bounds_as_reconnect_is_called_nothing_changed()
    {
        await using var faked = await ConnectFake(NotListening);
        var told = new ConcurrentQueue<string>();

        ((IRouterClientTransport)faked.Client).Reconnect += () =>
        {
            told.Enqueue("reconnect");
        };
        faked.Client.Close += (_, _) =>
        {
            told.Enqueue("close");
        };

        // * refused as it is called: after its state's guards, before its token
        foreach (var (delay, written) in new[]
        {
            (TimeSpan.FromTicks(4_000), "0.4"),
            (TimeSpan.FromMilliseconds(2_147_483_648), "2147483648"),
            (Timeout.InfiniteTimeSpan, "infinite"),
        })
        {
            var refused = await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
            {
                return faked.Client.Reconnect(new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(delay), CancellationToken = new CancellationToken(true) });
            });

            Assert.Equal($"a delay is 0 for at once, or a number of milliseconds from 1 to 2147483647, not {written} (Parameter 'Delay')", refused.Message);
        }

        // nothing changed: open, no connection drawn, no reconnect told and no close
        Assert.Equal((ReadyState.Open, 1), (faked.Client.ReadyState, faked.Fetch.Count));
        Assert.Empty(told);

        // its state's guards first: a client never connected says so
        await using var never = new HttpTransportClient();

        Assert.Equal("the transport client was never connected", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return never.Reconnect(new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(Timeout.InfiniteTimeSpan) });
        })).Message);
    }

    [Fact]
    public async Task Cancels_a_reconnection_before_its_first_attempt_when_its_start_listener_cancels()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening);
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var closes = ClosesOf(client);
        var reconnects = 0;

        ((IRouterClientTransport)client).Reconnect += source.Cancel;
        ((IRouterClientTransport)client).Reconnect += () =>
        {
            Interlocked.Increment(ref reconnects);
        };
        await client.Connect(started.Target() with { CancellationToken = Cancelled });

        var replaced = await Next(started.Connections);
        var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 1, CancellationToken = source.Token }).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal("the reconnection was cancelled", cancelled.Message);
        Assert.Equal((ReadyState.Closed, 1), (client.ReadyState, reconnects));
        // the connection it replaced let go of, no attempt made, no close told
        Assert.Equal(replaced, (await Next(started.Closes)).ConnectionHandle);
        Assert.Empty(started.Server.ConnectionHandles);
        Assert.Equal((0, 0), (started.Connections.Reader.Count, closes.Reader.Count));
    }

    // a connect's timeout disposal runs after its state becomes Open and before its task settles.
    private sealed class DisposingClock : TimeProvider
    {
        public Action? OnDisposed { get; set; }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            return new DisposingTimer(TimeProvider.System.CreateTimer(callback, state, dueTime, period), () =>
            {
                var action = OnDisposed;

                OnDisposed = null;
                action?.Invoke();
            });
        }
    }

    private sealed class DisposingTimer(ITimer inner, Action disposed) : ITimer
    {
        public bool Change(TimeSpan dueTime, TimeSpan period)
        {
            return inner.Change(dueTime, period);
        }

        public void Dispose()
        {
            inner.Dispose();
            disposed();
        }

        public ValueTask DisposeAsync()
        {
            Dispose();

            return ValueTask.CompletedTask;
        }
    }

    [Fact]
    public async Task Cancels_a_reconnection_whose_last_attempt_closes_before_cancellation_is_checked()
    {
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var clock = new DisposingClock();
        await using var faked = await ConnectFake(NotListening with { Clock = clock });
        var told = EndOf(faked.Client);
        Task? closing = null;
        var attempts = 0;

        clock.OnDisposed = () =>
        {
            attempts += 1;
            Assert.Equal(ReadyState.Open, faked.Client.ReadyState);
            closing = faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
            Assert.True(closing.IsCompletedSuccessfully);
            source.Cancel();
        };

        var reconnecting = faked.Client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 1, CancellationToken = source.Token });

        (await faked.Fetch.CallOf(2)).Answer(DrawnOf(false));

        var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });

        Assert.NotNull(closing);
        await closing;
        Assert.Equal("the reconnection was cancelled", cancelled.Message);
        Assert.Equal(source.Token, cancelled.CancellationToken);
        Assert.Equal(1, attempts);
        Assert.Equal(ReadyState.Closed, faked.Client.ReadyState);
        Assert.Equal((true, true), await faked.Closed());
        Assert.Equal(0, faked.Closes.Reader.Count);
        Assert.Equal(["close True True"], told);
        Assert.Empty(faked.Heard);
        Assert.Equal([HttpMethod.Post, HttpMethod.Delete, HttpMethod.Post, HttpMethod.Delete], faked.Fetch.Calls.Select((call) =>
        {
            return call.Method;
        }));
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_a_replacement_its_close_listener_asks_for_before_dispose_completes()
    {
        var fetch = new Fetch((call) =>
        {
            return call.Method == HttpMethod.Post ? DrawnOf(false) : new Answer { Status = 204 };
        });
        await using var faked = await ConnectFake(NotListening, fetch);
        var told = EndOf(faked.Client);
        Task? replacement = null;

        faked.Client.Close += (_, _) =>
        {
            replacement = faked.Client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, CancellationToken = Cancelled });
        };

        await faked.Client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

        Assert.NotNull(replacement);

        // * its dispose final: the replacement refused before anything goes
        Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return replacement.WaitAsync(Patience, Cancelled);
        })).Message);
        Assert.Equal(ReadyState.Closed, faked.Client.ReadyState);
        Assert.Equal(["close True False"], told);
        Assert.Empty(faked.Heard);
        Assert.Equal([HttpMethod.Post, HttpMethod.Delete], fetch.Calls.Select((call) =>
        {
            return call.Method;
        }));
    }

    // spec 15.15
    [Fact]
    public async Task A_dispose_disconnects_an_open_client_and_leaves_one_never_opened_closed()
    {
        await using var faked = await ConnectFake(NotListening);
        var told = EndOf(faked.Client);

        await faked.Client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

        // * closed cleanly: its DELETE, then its close
        Assert.Equal(ReadyState.Closed, faked.Client.ReadyState);
        Assert.Equal(["close True False"], Told(told));
        Assert.Equal([HttpMethod.Post, HttpMethod.Delete], MethodsOf(faked.Fetch));

        // never opened: dropped, nothing told, nothing asked
        using var fetch = new Fetch();
        await using var never = new HttpTransportClient(NotListening with { Handler = fetch });
        var neverTold = EndOf(never);

        await never.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

        Assert.Equal((ReadyState.Closed, 0, 0), (never.ReadyState, Told(neverTold).Length, fetch.Count));
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_a_connect_or_a_reconnect_once_disposed_its_state_kept_no_reconnect_told()
    {
        var time = new FakeTimeProvider();
        var timed = new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, Timeout = TimeSpan.FromMilliseconds(100), CancellationToken = Cancelled };

        {
            await using var faked = await ConnectFake(NotListening with { Clock = time, Platform = time });
            var reconnects = 0;

            ((IRouterClientTransport)faked.Client).Reconnect += () =>
            {
                Interlocked.Increment(ref reconnects);
            };
            await faked.Client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

            // * refused ahead of what else it would refuse: a timeout out of bounds
            Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            {
                return faked.Client.Connect(timed with { Timeout = TimeSpan.Zero });
            })).Message);
            Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            {
                return faked.Client.Connect(timed);
            })).Message);
            Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            {
                return faked.Client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), CancellationToken = Cancelled });
            })).Message);

            // past a reconnection's first attempt, made at once, its connect's timeout, and 1 s
            time.Advance(TimeSpan.FromMilliseconds(100 + 1_000 + 1));

            Assert.Equal((0, ReadyState.Closed), (Volatile.Read(ref reconnects), faked.Client.ReadyState));
            Assert.Equal([HttpMethod.Post, HttpMethod.Delete], MethodsOf(faked.Fetch));
        }

        // never connected: refused as disposed, not as never connected, closed still
        {
            using var fetch = new Fetch();
            await using var never = new HttpTransportClient(NotListening with { Handler = fetch, Clock = time });

            await never.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

            Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            {
                return never.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), CancellationToken = Cancelled });
            })).Message);
            await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            {
                return never.Connect(timed);
            });
            Assert.Equal((ReadyState.Closed, 0), (never.ReadyState, fetch.Count));
        }
    }

    // spec 15.15
    [Fact]
    public async Task A_dispose_cancels_a_reconnection_under_way_which_reopens_no_connection()
    {
        var time = new FakeTimeProvider();
        var isServing = false;

        // * a server that draws no connection, until it draws them again
        using var fetch = new Fetch((call) =>
        {
            return Volatile.Read(ref isServing) ? DrawnOf(false) : new Answer { Status = 503 };
        });
        await using var client = new HttpTransportClient(NotListening with { Handler = fetch, Clock = time, Platform = time });
        var waits = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);

        await Assert.ThrowsAsync<HttpRequestException>(() =>
        {
            return client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, Timeout = TimeSpan.FromMilliseconds(100), CancellationToken = Cancelled });
        });

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = DelayOf(TimeSpan.FromMilliseconds(50)),
            MaximumAttempts = 3,
            CancellationToken = Cancelled,
            Tap = (_, attempt) =>
            {
                waits.TrySetResult(attempt);
            },
        });

        // * the dispose between two attempts, once the wait has begun; then the server draws
        // connections again
        Assert.Equal(1, await waits.Task.WaitAsync(Patience, Cancelled));
        await client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);
        Volatile.Write(ref isServing, true);

        // past the attempts left, each its delay and its connect's timeout, and 1 s
        time.Advance(TimeSpan.FromMilliseconds(1_500));

        var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(TransportReconnection.Cancelled, cancelled.Message);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.Equal([HttpMethod.Post, HttpMethod.Post], MethodsOf(fetch));
    }

    // spec 15.15
    [Fact]
    public async Task A_later_dispose_settles_with_the_first_telling_no_second_close()
    {
        var time = new FakeTimeProvider();
        var fetch = new Fetch { IsDeleteHeld = true };
        await using var faked = await ConnectFake(NotListening with { Platform = time }, fetch);
        var told = EndOf(faked.Client);

        // * the second made while the first's clean close waits on its server, its DELETE held
        var first = faked.Client.DisposeAsync().AsTask();
        var deleting = await fetch.CallOf(1);
        var second = faked.Client.DisposeAsync().AsTask();

        Assert.Same(first, second);
        Assert.False(first.IsCompleted);
        deleting.Answer(new Answer { Status = 204 });
        await first.WaitAsync(Patience, Cancelled);

        // past its close timeout, 5 s, and 1 s, on the test's clock
        time.Advance(TimeSpan.FromSeconds(5 + 1));

        Assert.Equal(["close True False"], Told(told));
        Assert.Equal([HttpMethod.Post, HttpMethod.Delete], MethodsOf(fetch));

        // a third, after both, settles with them
        Assert.True(faked.Client.DisposeAsync().AsTask().IsCompletedSuccessfully);
        Assert.Equal(ReadyState.Closed, faked.Client.ReadyState);
    }

    [Fact]
    public async Task Settles_a_send_and_loses_its_connection_when_a_supplied_answer_throws_as_it_is_read()
    {
        var reason = new InvalidOperationException("answer read failed");
        await using var faked = await ConnectFake(NotListening);
        var told = new List<string>();
        var errors = new List<Exception>();
        faked.Client.Error += (error) => { errors.Add(error); told.Add("error"); };
        faked.Client.Close += (_, _) => { told.Add("close"); };
        var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));
        (await faked.Fetch.CallOf(1)).Answer(new Answer
        {
            Status = 200,
            Headers = Bead,
            LengthFailure = reason,
        });
        await sending.WaitAsync(Patience, Cancelled);
        Assert.Equal((false, false), await faked.Closed().WaitAsync(Patience, Cancelled));
        Assert.Equal(ReadyState.Closed, faked.Client.ReadyState);
        Assert.Equal(["error", "close"], told);
        var failure = Assert.Single(errors);
        Assert.Equal("the HTTP executor failed: answer read failed", failure.Message);
        Assert.Same(reason, failure.InnerException);
        Assert.Equal(3, faked.Fetch.Count);
    }

    [Fact]
    public async Task Loses_an_exchange_whose_executor_fails_and_reports_it_once_before_closing()
    {
        foreach (var path in new[] { "send", "answer", "listen", "listen-body", "close" })
        {
            foreach (var reason in new Exception[] { new InvalidOperationException("executor refused"), new OperationCanceledException("executor refused") })
            {
                var listening = path.StartsWith("listen", StringComparison.Ordinal);
                await using var faked = await ConnectFake(new HttpTransportClientOptions { IsListening = listening }, new Fetch { IsDeleteHeld = path == "close" });
                var client = faked.Client;
                var told = new List<string>();
                var errors = new List<Exception>();
                client.Error += (error) => { errors.Add(error); told.Add("error"); };
                client.Close += (_, _) => { told.Add("close"); };
                var call = path is "listen" or "listen-body" ? await faked.Fetch.CallOf(1) : null;
                if (path == "close")
                {
                    var closing = client.CloseConnection();
                    (await faked.Fetch.CallOf(1)).Fail(reason);
                    await closing.WaitAsync(Patience, Cancelled);
                }
                else if (path == "listen") { call!.Fail(reason); }
                else if (path == "listen-body")
                {
                    call!.Answer(new Answer { Status = 200, Headers = new Dictionary<string, string> { ["content-type"] = HttpTransport.BatchMediaType, [HttpTransport.SequenceHeader] = "1" }, Pieces = [], Cut = reason });
                }
                else
                {
                    var sending = client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));
                    call = await faked.Fetch.CallOf(1);
                    if (path == "send") { call.Fail(reason); }
                    else { call.Answer(new Answer { Status = 200, Headers = new Dictionary<string, string> { ["content-type"] = HttpTransport.MediaType }, Pieces = [], Cut = reason }); }
                    await sending.WaitAsync(Patience, Cancelled);
                }
                Assert.Equal((false, false), await faked.Closed().WaitAsync(Patience, Cancelled));
                Assert.Equal(ReadyState.Closed, client.ReadyState);
                Assert.Equal(["error", "close"], told);
                var failure = Assert.Single(errors);
                Assert.Equal("the HTTP executor failed: executor refused", failure.Message);
                Assert.Same(reason, failure.InnerException);
                Assert.Equal(path == "close" ? new[] { HttpMethod.Post, HttpMethod.Delete } : new[] { HttpMethod.Post, listening ? HttpMethod.Get : HttpMethod.Post, HttpMethod.Delete }, faked.Fetch.Calls.Select((entry) => { return entry.Method; }));
            }
        }
    }

    [Fact]
    public async Task Counts_a_synchronous_executor_throw_as_handed_over_and_observes_a_failed_release()
    {
        var reason = new InvalidOperationException("executor refused");
        var calls = 0;
        using var fetch = new Fetch((_) =>
        {
            calls++;
            if (calls == 1) { return DrawnOf(false); }
            throw reason;
        })
        { IsDeleteHeld = true };
        await using var faked = await ConnectFake(NotListening, fetch);
        var errors = new List<Exception>();
        faked.Client.Error += errors.Add;
        await faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false)).WaitAsync(Patience, Cancelled);
        Assert.Equal((false, false), await faked.Closed().WaitAsync(Patience, Cancelled));
        Assert.Equal(ReadyState.Closed, faked.Client.ReadyState);
        Assert.Equal(3, calls);
        var failure = Assert.Single(errors);
        Assert.Equal("the HTTP executor failed: executor refused", failure.Message);
        Assert.Same(reason, failure.InnerException);
    }

    [Fact]
    public async Task Releases_a_late_reconnection_answer_without_opening_after_cancellation()
    {
        using var source = new CancellationTokenSource();
        await using var faked = await ConnectFake(NotListening, new Fetch { IsDeaf = true });
        var reconnecting = faked.Client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), CancellationToken = source.Token });

        // the DELETE of the connection replaced, then the attempt
        await faked.Fetch.CallOf(2);
        await source.CancelAsync();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(ReadyState.Closed, faked.Client.ReadyState);
        faked.Fetch.Calls[2].Answer(DrawnOf(false));
        await faked.Fetch.CallOf(3);
        Assert.True(faked.Closes.Reader.Count == 0);
        Assert.Equal(
            [HttpMethod.Post, HttpMethod.Delete, HttpMethod.Post, HttpMethod.Delete],
            faked.Fetch.Calls.Select((call) =>
            {
                return call.Method;
            }));
    }

    [Fact]
    public async Task Throws_a_ReconnectException_from_what_its_connect_threw_when_the_server_is_gone()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient();
        var offered = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);
        var reentered = false;
        client.Close += (_, _) =>
        {
            if (!reentered)
            {
                reentered = true;
                offered.TrySetResult(client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 1 }));
            }
        };
        await client.Connect(started.Target() with { CancellationToken = Cancelled });
        await Eventually(() => { return started.Server.Gauges().Counts["listens"] == 1; });
        await started.Server.Stop().WaitAsync(Patience, Cancelled);
        var reconnecting = await offered.Task.WaitAsync(Patience, Cancelled);
        var failure = await Assert.ThrowsAsync<ReconnectException>(() => { return reconnecting.WaitAsync(Patience, Cancelled); });

        Assert.IsType<HttpRequestException>(failure.InnerException);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
    }

    [Fact]
    public async Task Rejects_with_a_reconnect_error_caused_by_a_connect_error_when_the_server_is_gone()
    {
        using var refused = new ClosedPort();
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient();
        var closed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        client.Close += (_, _) =>
        {
            closed.TrySetResult();
        };
        await client.Connect(started.Target() with { CancellationToken = Cancelled });
        await Eventually(() =>
        {
            return started.Server.Gauges().Counts["listens"] == 1;
        });
        await started.Server.Stop().WaitAsync(Patience, Cancelled);
        await closed.Task.WaitAsync(Patience, Cancelled);
        await Assert.ThrowsAsync<HttpRequestException>(() =>
        {
            return client.Connect(started.Target() with { Port = refused.Port, CancellationToken = Cancelled });
        });

        var thrown = await Assert.ThrowsAsync<ReconnectException>(() =>
        {
            return client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 1 }).WaitAsync(Patience, Cancelled);
        });

        Assert.IsType<HttpRequestException>(thrown.InnerException);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
    }

    // a client under the TLS given, to `port`, the front's or the plain server's, which hears one
    // envelope each way with that server: a request, and its result in the answer to its POST
    private static async Task OneEachWay((HttpTransportClient Client, Started Started) connected, (int Port, bool IsSecured) target)
    {
        var (client, started) = connected;
        var requests = Channel.CreateUnbounded<TransportMessage>();
        var results = Channel.CreateUnbounded<TransportMessage>();

        started.Server.Message += (message, connectionHandle) =>
        {
            requests.Writer.TryWrite(message);
            _ = started.Server.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Result, (1, 0)), false), connectionHandle);
        };
        client.Message += (message) =>
        {
            results.Writer.TryWrite(message);
        };

        await client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = target.Port, Secured = target.IsSecured, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        await client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false)).WaitAsync(Patience, Cancelled);

        Assert.Equal(EnvelopeOf(EnvelopeKind.Request, (1, 0)), (await Next(requests)).Bytes.ToArray());
        Assert.Equal(EnvelopeOf(EnvelopeKind.Result, (1, 0)), (await Next(results)).Bytes.ToArray());
        Assert.True(client.IsSecure);
        await client.CloseConnection().WaitAsync(Patience, Cancelled);
    }

    // spec 15.39
    [Fact]
    public async Task Connects_presenting_a_client_certificate_under_an_intermediate_to_a_server_that_requires_one_trusting_the_server_by_the_authorities_it_is_given_over_TLS_1_2_and_TLS_1_3()
    {
        foreach (var protocol in new[] { SslProtocols.Tls12, SslProtocols.Tls13 })
        {
            await using var started = await Started.Start();
            await using var front = TlsFront.Start(started.Port, new TlsFrontOptions { Protocol = protocol });
            await using var client = new HttpTransportClient(NotListening with { Tls = Pki.Client() });

            await OneEachWay((client, started), (front.Port, true));
        }
    }

    // spec 15.39
    [Fact]
    public async Task Fails_its_connect_presenting_a_client_certificate_its_server_does_not_trust_or_none_over_TLS_1_2_and_TLS_1_3()
    {
        await using var started = await Started.Start();
        var stranger = Pki.Client() with { Certificate = Pki.Read("stranger-client.pem"), Key = Pki.Read("stranger-client.key") };
        var none = new TlsOptions { Authorities = Pki.Read("root.pem") };

        foreach (var protocol in new[] { SslProtocols.Tls12, SslProtocols.Tls13 })
        {
            await using var front = TlsFront.Start(started.Port, new TlsFrontOptions { Protocol = protocol });

            foreach (var tls in new[] { stranger, none })
            {
                await using var client = new HttpTransportClient(NotListening with { Tls = tls });

                // * under TLS 1.3 its POST may already be written as its server's refusal comes, and
                // its connect fails as a connect all the same
                await Assert.ThrowsAnyAsync<Exception>(() =>
                {
                    return client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = front.Port, Secured = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                });
                Assert.Equal(ReadyState.Closed, client.ReadyState);
            }
        }

        // * no connection drawn, then lost: none reached its server
        Assert.False(started.Connections.Reader.TryRead(out _));
    }

    // spec 15.39
    [Fact]
    public async Task Fails_its_connect_to_a_server_under_no_authority_it_trusts_given_or_of_its_platform()
    {
        await using var started = await Started.Start();

        foreach (var (serving, tls) in new[]
        {
            ("stranger-server", Pki.Client()),
            ("server", Pki.Client() with { Authorities = null }),
        })
        {
            await using var front = TlsFront.Start(started.Port, new TlsFrontOptions { Serving = serving });
            await using var client = new HttpTransportClient(NotListening with { Tls = tls });

            var refused = await Assert.ThrowsAnyAsync<Exception>(() =>
            {
                return client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = front.Port, Secured = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            // * and says it, where the platform's own words send to the inner exception
            Assert.Equal(refused.GetBaseException().Message, refused.Message);
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
    }

    // spec 15.39
    [Fact]
    public async Task Connects_to_a_server_by_a_host_its_certificate_names_and_fails_its_connect_by_one_it_does_not()
    {
        await using var started = await Started.Start();
        var trusting = NotListening with { Tls = new TlsOptions { Authorities = Pki.Read("root.pem") } };

        // ! TLS 1.3 first: on Windows, after TLS 1.2 to a host, a client given authorities alone is
        // refused by a front of TLS 1.3 alone at that host, its alert ProtocolVersion
        foreach (var protocol in new[] { SslProtocols.Tls13, SslProtocols.Tls12 })
        {
            // * each leaf names one host alone, which takes it, and the other host of the same front refuses it
            foreach (var (serving, named, other) in new[] { ("named-server", "localhost", "127.0.0.1"), ("addressed-server", "127.0.0.1", "localhost") })
            {
                await using var front = TlsFront.Start(started.Port, new TlsFrontOptions { IsRequiring = false, Protocol = protocol, Serving = serving });
                await using var taken = new HttpTransportClient(trusting);

                await taken.Connect(new HttpTransportClientConnectOptions { Host = named, Port = front.Port, Secured = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                Assert.True(taken.IsSecure);
                await Next(started.Connections);
                await taken.CloseConnection().WaitAsync(Patience, Cancelled);

                await using var refused = new HttpTransportClient(trusting);

                await Assert.ThrowsAnyAsync<Exception>(() =>
                {
                    return refused.Connect(new HttpTransportClientConnectOptions { Host = other, Port = front.Port, Secured = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                });
                Assert.Equal(ReadyState.Closed, refused.ReadyState);

                // * no connection drawn, then lost: none reached its server
                Assert.False(started.Connections.Reader.TryRead(out _));
            }
        }
    }

    // spec 15.39
    [Fact]
    public async Task Connects_in_the_clear_with_tls_given_which_a_secured_connect_alone_uses()
    {
        await using var started = await Started.Start();
        await using var client = new HttpTransportClient(NotListening with { Tls = Pki.Client() });

        // * to a host on the loopback, which is secure in the clear (spec 13.4)
        await OneEachWay((client, started), (started.Port, false));
    }

    // spec 15.39
    [Fact]
    public async Task Refuses_tls_beside_what_it_is_given_that_keeps_a_TLS_of_its_own()
    {
        using var handler = new SocketsHttpHandler { AllowAutoRedirect = false };
        var refusal = Assert.Throws<ArgumentException>(() =>
        {
            return new HttpTransportClient(new HttpTransportClientOptions { Handler = handler, Tls = Pki.Client() });
        });

        Assert.Equal(("options", "tls is refused beside a Handler, which keeps a TLS of its own"), (refusal.ParamName, refusal.Message.Split(" (Parameter", 2)[0]));

        // * a tls of no member is none, taken beside it
        await using var taken = new HttpTransportClient(new HttpTransportClientOptions { Handler = handler, Tls = new TlsOptions() });

        Assert.Equal(ReadyState.Uninitialized, taken.ReadyState);
    }

    // one behaviour, whatever the transport (decision 0063)

    private sealed class Benches : IClientBenches
    {
        public async Task<ClientBench> Live(TimeProvider clock)
        {
            var started = await Started.Start();

            return Of(NotListening with { Clock = clock }, new BenchEnds
            {
                Port = started.Port,
                Server = started.Server,
                Release = () =>
                {
                    return started.DisposeAsync().AsTask();
                },
            });
        }

        public Task<ClientBench> Silent(TimeProvider clock)
        {
            var silent = new SilentListener();

            return Task.FromResult(Of(NotListening with { Clock = clock }, new BenchEnds
            {
                Port = silent.Port,
                Reached = () =>
                {
                    return silent.Reached;
                },
                Release = () =>
                {
                    return silent.DisposeAsync().AsTask();
                },
            }));
        }

        // a client whose exchanges go through the handler given, to no server
        public static ClientBench Over(HttpMessageHandler handler)
        {
            return Of(NotListening with { Handler = handler }, new BenchEnds
            {
                Port = 8_080,
                Release = () =>
                {
                    return Task.CompletedTask;
                },
            });
        }

        private static ClientBench Of(HttpTransportClientOptions options, BenchEnds ends)
        {
            var client = new HttpTransportClient(options);

            return new ClientBench(client, new ClientBenchOptions
            {
                State = () =>
                {
                    return client.ReadyState;
                },
                Connect = (call) =>
                {
                    return client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = ends.Port, Timeout = call.Timeout, CancellationToken = call.Token });
                },
                DisposedAs = typeof(HttpRequestException),
                Holding = ends.Server is { } server
                    ? () =>
                    {
                        return new HeldServer(server);
                    }
                : null,
                Server = ends.Server,
                Reached = ends.Reached,
                Quiet = Quiet,
                Release = ends.Release,
            });
        }

        private sealed record BenchEnds
        {
            public required int Port { get; init; }

            public IServerTransport? Server { get; init; }

            public Func<int>? Reached { get; init; }

            public required Func<Task> Release { get; init; }
        }
    }

    // past what could still tell something once both ends told all they had to
    private static Task Quiet()
    {
        return Task.Delay(TimeSpan.FromSeconds(2), TimeProvider.System, Cancelled);
    }

    // spec 15.15
    [Fact]
    public Task Tells_reconnect_once_its_client_is_reconnecting_a_send_a_disconnect_a_connect_and_a_second_reconnect_its_listener_asks_are_refused_and_no_close_is_told()
    {
        return ClientContract.TellsReconnectOnceReconnecting(new Benches());
    }

    // spec 15.15
    [Fact]
    public Task A_dispose_made_by_a_listener_of_reconnect_leaves_its_client_closed_the_reconnection_cancelled()
    {
        return ClientContract.DisposedByAListenerOfReconnect(new Benches());
    }

    // spec 15.15
    [Fact]
    public Task Closes_what_the_last_attempt_of_a_reconnection_opened_as_it_was_ended_and_nothing_its_client_opened_since()
    {
        return ClientContract.ClosesWhatTheLastAttemptOpened(new Benches());
    }

    // spec 15.15
    [Fact]
    public Task Fails_a_connect_whose_timeout_its_clock_cannot_arm_its_client_closed_its_server_never_reached()
    {
        return ClientContract.FailsAConnectItsClockCannotArm(new Benches());
    }

    // spec 15.15
    [Fact]
    public Task Fails_a_connect_by_the_first_of_its_ends_to_come_cancelled_disposed_or_timed_out()
    {
        return ClientContract.FailsByTheFirstOfItsEnds(new Benches());
    }

    // spec 15.15
    [Fact]
    public Task Fails_a_connect_cancelled_as_it_opens_its_client_closed_and_never_opens_past_its_cancel()
    {
        return ClientContract.CancelledAsItOpens(new Benches(), 0);
    }

    [Fact]
    public Task A_dispose_as_its_connect_opens_leaves_no_connection_open_behind_it()
    {
        return ClientContract.DisposedAsItOpens(new Benches(), 0);
    }

    // spec 15.9, 15.15
    [Fact]
    public async Task Loses_its_connection_when_its_clock_arms_none_of_its_waits_what_the_clock_refused_told_before_its_close()
    {
        var pause = TimeSpan.FromMilliseconds(50);
        var inactivity = TimeSpan.FromSeconds(37);
        var clock = new RefusingClock(TimeProvider.System);

        foreach (var (wait, options) in new[]
        {
            ("pause", new HttpTransportClientOptions { Pause = pause }),
            ("inactivity", new HttpTransportClientOptions { InactivityTimeout = inactivity }),
            ("busy", NotListening),
        })
        {
            clock.Refused = null;

            var fetch = new Fetch();
            await using var faked = new Faked(new HttpTransportClient(options with { Clock = clock, Handler = fetch }), fetch);
            var told = new ConcurrentQueue<string>();
            var errors = new ConcurrentQueue<Exception>();

            faked.Client.Error += (reason) =>
            {
                errors.Enqueue(reason);
                told.Enqueue("error");
            };
            faked.Client.Close += (wasClean, wasQuick) =>
            {
                told.Enqueue($"close {wasClean} {wasQuick}");
            };

            // * a connect of no timeout arms nothing
            var connecting = faked.Client.Connect(new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, Timeout = Timeout.InfiniteTimeSpan, CancellationToken = Cancelled });

            (await fetch.CallOf(0)).Answer(DrawnOf(options.IsListening));
            await connecting.WaitAsync(Patience, Cancelled);

            if (wait == "busy")
            {
                clock.Refused = TimeSpan.FromSeconds(2);

                var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Cancel, (1, 0)), false));

                (await fetch.CallOf(1)).Answer(BusyOf(503, "2"));

                // settled, as any whose connection drops
                await sending.WaitAsync(Patience, Cancelled);
            }
            else if (wait == "pause")
            {
                clock.Refused = pause;
                (await fetch.CallOf(1)).Answer(new Answer { Status = 204 });
            }
            else
            {
                clock.Refused = inactivity;
                (await fetch.CallOf(1)).Fail();
            }

            Assert.Equal((false, false), await faked.Closed());
            await fetch.CallOf(2);
            await Quiet();
            Assert.Equal((wait, ReadyState.Closed), (wait, faked.Client.ReadyState));
            Assert.Equal(["error", "close False False"], told);

            var failure = Assert.Single(errors);

            Assert.Equal(clock.Refusal.Message, failure.Message);
            Assert.Same(clock.Refusal, failure.InnerException);

            // its server told that it goes, and nothing after
            Assert.Equal([HttpMethod.Post, wait == "busy" ? HttpMethod.Post : HttpMethod.Get, HttpMethod.Delete], MethodsOf(fetch));
        }
    }

    [Fact]
    public async Task Refuses_a_text_message_before_it_goes_its_connection_kept_spec_15_2()
    {
        await using var faked = await ConnectFake(NotListening);
        // the text judged ahead of its credential
        var text = new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), true) { Credential = " padded" };

        Assert.Equal("an HTTP exchange carries one envelope, as bytes (Parameter 'message')", (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return faked.Client.Send(text).WaitAsync(Patience, Cancelled);
        })).Message);
        Assert.Equal((1, ReadyState.Open), (faked.Fetch.Count, faked.Client.ReadyState));

        // the bytes sent next go first and alone
        var bytes = EnvelopeOf(EnvelopeKind.Request, (3, 0));
        var sending = faked.Client.Send(new TransportMessage(bytes, false));

        (await faked.Fetch.CallOf(1)).Answer(new Answer { Status = 204 });
        await sending.WaitAsync(Patience, Cancelled);
        Assert.Equal((2, ReadyState.Open), (faked.Fetch.Count, faked.Client.ReadyState));
        Assert.Equal(bytes, faked.Fetch.Calls[1].Body);

        // its state judged first
        await faked.Client.CloseConnection().WaitAsync(Patience, Cancelled);
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return faked.Client.Send(text).WaitAsync(Patience, Cancelled);
        });
    }

    [Fact]
    public Task A_dispose_settles_though_a_callback_on_its_connect_s_token_throws()
    {
        return ClientContract.DisposedWhateverItsHandlerRegistered(Benches.Over);
    }

    [Theory]
    [InlineData("dispose")]
    [InlineData("disconnect")]
    [InlineData("quick disconnect")]
    [InlineData("reconnect")]
    public async Task Ends_its_connection_though_a_callback_on_a_send_s_token_throws_or_blocks(string ended)
    {
        using var released = new ManualResetEventSlim();

        Action throwing = () =>
        {
            throw new InvalidOperationException("the callback failed");
        };
        Action blocking = () =>
        {
            // well past what the end is given, so one that waits for it fails
            released.Wait(Patience * 3);
        };

        foreach (var registered in new[] { throwing, blocking })
        {
            await using var faked = await ConnectFake(NotListening, new Fetch { OnCut = registered });
            var sending = faked.Client.Send(new TransportMessage(EnvelopeOf(EnvelopeKind.Request, (1, 0)), false));

            await faked.Fetch.CallOf(1);

            // off the test's own turn, which a callback run within the end would hold
            var ending = Task.Run(() =>
            {
                return ended switch
                {
                    "dispose" => faked.Client.DisposeAsync().AsTask(),
                    "reconnect" => faked.Client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 1, CancellationToken = Cancelled }),
                    _ => faked.Client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = ended == "quick disconnect" }),
                };
            }, Cancelled);

            if (ended == "reconnect")
            {
                (await PostAfter(faked.Fetch, 1)).Answer(DrawnOf(false));
            }

            await ending.WaitAsync(Patience, Cancelled);
            await sending.WaitAsync(Patience, Cancelled);
            Assert.Equal(ended == "reconnect" ? ReadyState.Open : ReadyState.Closed, faked.Client.ReadyState);
        }

        released.Set();

        // the first POST made past the call of rank `index`: a DELETE nobody waits on may come before it
        static async Task<Call> PostAfter(Fetch fetch, int index)
        {
            for (var next = index + 1; ; next += 1)
            {
                var call = await fetch.CallOf(next);

                if (call.Method == HttpMethod.Post)
                {
                    return call;
                }
            }
        }
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_a_connect_its_supplied_executor_makes_within_a_reconnection_s_attempt_the_attempt_going_on()
    {
        var target = new HttpTransportClientConnectOptions { Host = Host, Port = 8_080, CancellationToken = Cancelled };
        HttpTransportClient? client = null;
        Task? made = null;
        var draws = 0;
        var fetch = new Fetch((call) =>
        {
            if (call.Method != HttpMethod.Post)
            {
                return new Answer { Status = 204 };
            }

            draws += 1;

            if (draws == 2)
            {
                // * the reconnection's own token given to it too: it is no attempt all the same
                made = client?.Connect(target);
            }

            return DrawnOf(false);
        });
        await using var faked = await ConnectFake(NotListening, fetch);

        client = faked.Client;
        await client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 1, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);

        Assert.NotNull(made);
        Assert.Equal("the transport client is already reconnecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return made;
        })).Message);
        Assert.Equal((ReadyState.Open, 2), (client.ReadyState, draws));
    }
}
