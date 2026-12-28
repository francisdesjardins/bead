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
using System.Threading.Channels;
using Bead.Tests;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Transport.WebSockets.Tests;

/// <summary>
/// <see cref="WebSocketTransportClient"/>, on a <see cref="ClientWebSocket"/>, against a transport
/// server on Kestrel, and against a listener of the tests' own that answers a handshake its way,
/// refuses it, or never answers it: how it connects, what it delivers, how its connection closes,
/// and how it reconnects.
/// </summary>
public sealed partial class WebSocketTransportClientTests : IAsyncLifetime
{
    // constants

    private const string Host = "127.0.0.1";
    private const string SubprotocolRefusal = "a connect's subprotocols are tokens, no two alike in any ASCII case";

    // a bearer credential, RFC 6750's own example, its auth-scheme included
    private const string Bearer = "Bearer mF_9.B5f-4.1JqM";

    // the words of a host's refusal, which name nothing of it (spec 13.4)
    private const string NoHost = "the host given is no host name a client dials";

    // a router's largest envelope by default (spec 15.3)
    private const int EnvelopeLimit = 16_778_240;

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    // a frame of an opcode RFC 6455 reserves, which fails the connection that reads it (§5.2)
    private static readonly byte[] ReservedFrame = [0x83, 0x01, 0x78];

    private readonly WebSocketTransportServer _server = new();
    private readonly Channel<(bool WasClean, string ConnectionHandle)> _closes = Channel.CreateUnbounded<(bool, string)>();
    private readonly Channel<string> _connections = Channel.CreateUnbounded<string>();
    private readonly WebSocketTransportClient _client = new();
    private int _port;

    // helpers

    // the scope releases every task before its caller forces collection of the late failure
    private async Task<WeakReference> LateUpgrade(string ending)
    {
        var time = new FakeTimeProvider();
        using var handler = new PendingUpgrade();
        using var cancelling = new CancellationTokenSource();
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time, Handler = handler });
        var connecting = client.Connect(Target with { Timeout = TimeSpan.FromMilliseconds(100), CancellationToken = cancelling.Token });
        var outcome = Record.ExceptionAsync(() => { return connecting; });
        await handler.Entered.Task.WaitAsync(Patience, Cancelled);
        if (ending == "cancel") { await cancelling.CancelAsync(); }
        else if (ending == "timeout") { time.Advance(TimeSpan.FromMilliseconds(100)); }
        else { await client.DisposeAsync(); }
        var failure = await outcome.AsTask().WaitAsync(Patience, Cancelled);
        if (ending == "cancel") { Assert.IsAssignableFrom<OperationCanceledException>(failure); }
        else if (ending == "timeout") { Assert.IsType<TimeoutException>(failure); }
        else { Assert.Equal("the transport client was disposed as it connected", Assert.IsType<WebSocketException>(failure).Message); }
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        handler.Answer.TrySetException(new InvalidOperationException("late upgrade failure"));
        // this continuation waits for delivery without reading the failure it must leave to the client
        await handler.Answer.Task.ContinueWith((_) => { }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        return new WeakReference(handler.Answer.Task);
    }

    private sealed class PendingUpgrade : HttpMessageHandler
    {
        public TaskCompletionSource Entered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<HttpResponseMessage> Answer { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Entered.TrySetResult();
            return Answer.Task;
        }
    }

    private sealed class ObservedRequests(bool refuse) : DelegatingHandler(new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        ConnectCallback = (context, token) =>
        {
            return refuse
                ? ValueTask.FromException<Stream>(new IOException("the test refuses its socket"))
                : HappyEyeballs.ConnectCallback(context, token);
        },
    })
    {
        public ConcurrentQueue<Uri> Uris { get; } = new();

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Uris.Enqueue(request.RequestUri!);

            return base.SendAsync(request, cancellationToken);
        }
    }

    // what sends a handshake over a socket whose stream the test arms: each write refused then, as
    // a broken connection refuses it, and its first dispose, which the client's abort of its socket
    // makes, throwing and ending nothing
    private sealed class RefusedDrops() : DelegatingHandler(new SocketsHttpHandler { AllowAutoRedirect = false })
    {
        public TaskCompletionSource<ArmedStream> Stream { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var response = await base.SendAsync(request, cancellationToken);

            response.Content = new ArmedContent(response.Content, Stream);

            return response;
        }
    }

    // the content of an upgrade answered, its stream one the test arms; it disposes the content it
    // wraps
    private sealed class ArmedContent(HttpContent inner, TaskCompletionSource<ArmedStream> made) : HttpContent
    {
        protected override Stream CreateContentReadStream(CancellationToken cancellationToken)
        {
            return Made(inner.ReadAsStream(cancellationToken));
        }

        protected override Task<Stream> CreateContentReadStreamAsync()
        {
            return CreateContentReadStreamAsync(CancellationToken.None);
        }

        protected override async Task<Stream> CreateContentReadStreamAsync(CancellationToken cancellationToken)
        {
            return Made(await inner.ReadAsStreamAsync(cancellationToken));
        }

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            return inner.CopyToAsync(stream, context);
        }

        protected override bool TryComputeLength(out long length)
        {
            length = 0;

            return false;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                inner.Dispose();
            }

            base.Dispose(disposing);
        }

        private ArmedStream Made(Stream stream)
        {
            var armed = new ArmedStream(stream);

            made.TrySetResult(armed);

            return armed;
        }
    }

    // a socket's stream that, once armed, refuses each write and throws at its first dispose,
    // leaving its socket open; what it reads passes the token it is given
    private sealed class ArmedStream(Stream inner) : Stream
    {
        private int _isArmed;
        private int _refusesDrop;
        private int _drops;

        // its socket, which a dispose that threw left open
        public Stream Inner
        {
            get
            {
                return inner;
            }
        }

        // how many of its disposes threw
        public int Drops
        {
            get
            {
                return Volatile.Read(ref _drops);
            }
        }

        public override bool CanRead
        {
            get
            {
                return inner.CanRead;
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
                return inner.CanWrite;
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

        public void Arm()
        {
            ArmDrop();
            Volatile.Write(ref _isArmed, 1);
        }

        // its first dispose alone throws, each write going through
        public void ArmDrop()
        {
            Volatile.Write(ref _refusesDrop, 1);
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            throw new NotSupportedException();
        }

        public override void SetLength(long value)
        {
            throw new NotSupportedException();
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            return inner.Read(buffer, offset, count);
        }

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
        {
            return ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
        }

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            return inner.ReadAsync(buffer, cancellationToken);
        }

        public override void Write(byte[] buffer, int offset, int count)
        {
            AssertWritable();
            inner.Write(buffer, offset, count);
        }

        public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
        {
            return WriteAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
        }

        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Volatile.Read(ref _isArmed) == 1)
            {
                return ValueTask.FromException(new IOException("write refused"));
            }

            return inner.WriteAsync(buffer, cancellationToken);
        }

        public override void Flush()
        {
            inner.Flush();
        }

        public override Task FlushAsync(CancellationToken cancellationToken)
        {
            return inner.FlushAsync(cancellationToken);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && Interlocked.Exchange(ref _refusesDrop, 0) == 1)
            {
                Interlocked.Increment(ref _drops);

                throw new InvalidOperationException("abort refused");
            }

            if (disposing)
            {
                inner.Dispose();
            }

            base.Dispose(disposing);
        }

        private void AssertWritable()
        {
            if (Volatile.Read(ref _isArmed) == 1)
            {
                throw new IOException("write refused");
            }
        }
    }


    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    private WebSocketTransportClientConnectOptions Target
    {
        get
        {
            return new WebSocketTransportClientConnectOptions { Host = Host, Port = _port };
        }
    }

    private static async Task<T> Next<T>(Channel<T> channel, TimeSpan? within = null)
    {
        return await channel.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(within ?? Patience, Cancelled);
    }

    // whether the peer closed its end of the connection: what is read then is nothing, or a reset
    private static async Task<bool> IsClosed(TcpClient peer)
    {
        try
        {
            return await peer.GetStream().ReadAsync(new byte[1], Cancelled).AsTask().WaitAsync(Patience, Cancelled) == 0;
        }
        catch (IOException)
        {
            return true;
        }
    }

    // the same wait after every failed attempt
    private static TransportClientReconnectDelay DelayOf(TimeSpan delay)
    {
        return new TransportClientReconnectDelay(delay);
    }

    // ! a bind of port 0 draws a port free on its own family only, which another test's listener may
    // hold on the other loopback. A localhost name's connect tries the IPv4 one first and reaches
    // that listener. The server starts on the loopback given, on a port drawn free on both, and the
    // other loopback keeps that port held, bound and not listening, until disposed
    private static async Task<ClosedPort> StartedAloneOn(WebSocketTransportServer server, string address)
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

    // each close the client raises, in order
    private static Channel<(bool WasClean, bool WasQuick)> ClosesOf(WebSocketTransportClient client)
    {
        var closes = Channel.CreateUnbounded<(bool, bool)>();

        client.Close += (wasClean, wasQuick) =>
        {
            closes.Writer.TryWrite((wasClean, wasQuick));
        };

        return closes;
    }

    // what a client tells as its connection ends, in order: each error, then its close, which ends it
    private static (List<object> Told, Task Closed) EndOf(WebSocketTransportClient client)
    {
        var told = new List<object>();
        var closed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        client.Error += (reason) =>
        {
            lock (told)
            {
                told.Add(reason);
            }
        };
        client.Close += (wasClean, wasQuick) =>
        {
            lock (told)
            {
                told.Add((wasClean, wasQuick));
            }

            closed.TrySetResult();
        };

        return (told, closed.Task);
    }

    // what it told, each error by its type and its message, or kept whole, each close as it came
    private static object[] Described(List<object> told, bool isWorded = true)
    {
        lock (told)
        {
            return [.. told.Select((each) =>
            {
                return isWorded && each is Exception reason ? $"{reason.GetType().Name}: {reason.Message}" : each;
            })];
        }
    }

    // the status of the close a client sends, the first frame it sends, masked as a client's are
    private static async Task<int> CloseCodeOf(NetworkStream stream)
    {
        var head = new byte[2];

        await stream.ReadExactlyAsync(head, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

        Assert.Equal((0x88, 0x80), ((int)head[0], head[1] & 0x80));

        var mask = new byte[4];
        var payload = new byte[head[1] & 0x7F];

        await stream.ReadExactlyAsync(mask, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
        await stream.ReadExactlyAsync(payload, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

        return ((payload[0] ^ mask[0]) << 8) | (payload[1] ^ mask[1]);
    }

    // a client's 1009, as its Error tells it
    private static string TooBig(int maximumMessageBytes)
    {
        return string.Create(CultureInfo.InvariantCulture, $"InvalidDataException: the connection is closed with 1009: a message past its maximumMessageBytes, {maximumMessageBytes} bytes");
    }

    // the Authorization lines of a request's head, their values as they came
    private static List<string> AuthorizationsOf(byte[] head)
    {
        return [.. Encoding.ASCII.GetString(head)
            .Split("\r\n")
            .Where((line) =>
            {
                return line.StartsWith("Authorization:", StringComparison.OrdinalIgnoreCase);
            })
            .Select((line) =>
            {
                return line["Authorization:".Length..].Trim(' ', '\t');
            })];
    }

    // a connect the listener refuses: it fails, and its target is the one a reconnection takes
    private static async Task ConnectRefused(WebSocketTransportClient client, Listener listener)
    {
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, _) = await listener.Next();

        await Listener.Refuse(peer, 503);
        await Assert.ThrowsAsync<WebSocketException>(() =>
        {
            return connecting.WaitAsync(Patience, Cancelled);
        });
    }

    // a connect offering the subprotocols given, answered 101 with the fields given beside its
    // accept: it fails, the client closed, and its socket let go
    private async Task AssertRefusedOver101(string fields, IReadOnlyList<string>? offered)
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Protocols = offered, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            await Listener.Upgrade(peer, (head, fields));

            await Assert.ThrowsAsync<WebSocketException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });
            Assert.Equal(ReadyState.Closed, _client.ReadyState);

            var buffer = new byte[1024];
            int read;

            do
            {
                read = await peer.GetStream().ReadAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
            }
            while (read > 0);
        }
    }

    /// <summary>
    /// A listener of the tests' own: it takes each connection's first bytes, a request's head or a
    /// TLS hello, and answers the handshake, or refuses it, only when told to.
    /// </summary>
    private sealed class Listener : IDisposable
    {
        private readonly TcpListener _listener;

        public Listener(IPAddress address)
        {
            _listener = new TcpListener(address, 0);
            _listener.Start();
        }

        public int Port
        {
            get
            {
                return ((IPEndPoint)_listener.LocalEndpoint).Port;
            }
        }

        // whether a connection waits to be taken
        public bool IsPending
        {
            get
            {
                return _listener.Pending();
            }
        }

        // the next connection, and what it sent first: a request's head, or a TLS hello
        public async Task<(TcpClient Peer, byte[] Head)> Next()
        {
            var peer = await _listener.AcceptTcpClientAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled);
            var head = new List<byte>();
            var buffer = new byte[1024];

            do
            {
                var count = await peer.GetStream().ReadAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

                head.AddRange(buffer[..count]);
            }
            while (head[0] == (byte)'G' && !Encoding.ASCII.GetString([.. head]).EndsWith("\r\n\r\n", StringComparison.Ordinal));

            return (peer, [.. head]);
        }

        // answers the handshake the head asked for, and leaves the frames that follow to be read raw
        public static Task Upgrade(TcpClient peer, byte[] head)
        {
            return Upgrade(peer, (head, ""));
        }

        // and with `Fields`, each ended by its CRLF, beside its own
        public static async Task Upgrade(TcpClient peer, (byte[] Head, string Fields) answer)
        {
            await peer.GetStream().WriteAsync(
                Encoding.ASCII.GetBytes($"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {AcceptOf(answer.Head)}\r\n{answer.Fields}\r\n"),
                Cancelled);
        }

        // the Sec-WebSocket-Accept that answers the key the head asked with
        public static string AcceptOf(byte[] head)
        {
            var key = Encoding.ASCII.GetString(head)
                .Split("\r\n")
                .Single((line) =>
                {
                    return line.StartsWith("Sec-WebSocket-Key:", StringComparison.OrdinalIgnoreCase);
                })["Sec-WebSocket-Key:".Length..]
                .Trim();

            // the handshake's own hash, which RFC 6455 names: nothing secret rests on it
#pragma warning disable CA5350
            return Convert.ToBase64String(SHA1.HashData(Encoding.ASCII.GetBytes($"{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11")));
#pragma warning restore CA5350
        }

        // answers the handshake the head asked for, and gives the server's end of the socket
        public static async Task<WebSocket> Answer(TcpClient peer, byte[] head)
        {
            await Upgrade(peer, head);

            return WebSocket.CreateFromStream(peer.GetStream(), new WebSocketCreationOptions { IsServer = true, KeepAliveInterval = TimeSpan.Zero });
        }

        // refuses the handshake with a status of its own, which the client's error names, and hangs up
        public static Task Refuse(TcpClient peer, int status)
        {
            return Refuse(peer, (status, null));
        }

        // and with its mark, when it is a refusal of the transport's own
        public static async Task Refuse(TcpClient peer, (int Status, string? Reason) refusal)
        {
            var mark = refusal.Reason is { } reason ? $"Bead-Refusal: {reason}\r\n" : "";

            using (peer)
            {
                await peer.GetStream().WriteAsync(
                    Encoding.ASCII.GetBytes($"HTTP/1.1 {refusal.Status} Refused\r\n{mark}Content-Length: 0\r\nConnection: close\r\n\r\n"),
                    Cancelled);
            }
        }

        public void Dispose()
        {
            _listener.Dispose();
        }
    }

    // definition

    [Fact]
    public async Task Keeps_the_error_the_implementation_reported_as_the_connect_error_cause()
    {
        using var closed = new ClosedPort();
        var failure = await Assert.ThrowsAsync<WebSocketException>(() =>
        {
            return _client.Connect(Target with { Port = closed.Port, CancellationToken = Cancelled });
        });

        Assert.Equal(SocketError.ConnectionRefused, Assert.IsType<SocketException>(failure.GetBaseException()).SocketErrorCode);

        // * and says it
        Assert.EndsWith($": {failure.InnerException?.InnerException?.Message}", failure.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Passes_the_protocols_to_the_handshake()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Protocols = ["echo"], CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            Assert.Contains("\r\nSec-WebSocket-Protocol: echo\r\n", Encoding.ASCII.GetString(head), StringComparison.OrdinalIgnoreCase);
            await Listener.Upgrade(peer, (head, "Sec-WebSocket-Protocol: echo\r\n"));
            await connecting.WaitAsync(Patience, Cancelled);
            Assert.Equal(ReadyState.Open, _client.ReadyState);
        }
    }

    [Fact]
    public async Task Carries_no_credential_the_envelope_alone_goes()
    {
        var messages = Channel.CreateUnbounded<TransportMessage>();
        _server.Message += (message, _) => { messages.Writer.TryWrite(message); };
        await _client.Connect(Target with { CancellationToken = Cancelled });
        await _client.Send(new TransportMessage("hello"u8.ToArray(), false) { Credential = Bearer });
        var received = await Next(messages);

        Assert.Equal("hello"u8.ToArray(), received.Bytes.ToArray());
        Assert.False(received.IsText);
        Assert.Null(received.Credential);
        Assert.False(_client.Carries(Bearer));
    }

    [Fact]
    public async Task Reads_a_message_of_frames_past_64_KiB_whose_first_came_with_its_101()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var messages = Channel.CreateUnbounded<TransportMessage>();
        var errors = new ConcurrentQueue<Exception>();
        _client.Message += (message) => { messages.Writer.TryWrite(message); };
        _client.Error += (error) => { errors.Enqueue(error); };
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            var payload = Enumerable.Repeat((byte)0x2A, 200_000).ToArray();
            var frame = new byte[10];
            frame[0] = 0x82;
            frame[1] = 127;
            System.Buffers.Binary.BinaryPrimitives.WriteUInt64BigEndian(frame.AsSpan(2), (ulong)payload.Length);
            var upgrade = Encoding.ASCII.GetBytes($"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {Listener.AcceptOf(head)}\r\n\r\n");
            byte[] opening = [.. upgrade, .. frame, .. payload[..1_000]];
            await peer.GetStream().WriteAsync(opening, Cancelled);
            await connecting.WaitAsync(Patience, Cancelled);
            await peer.GetStream().WriteAsync(payload.AsMemory(1_000), Cancelled);

            Assert.Equal(payload, (await Next(messages)).Bytes.ToArray());
            Assert.Empty(errors);
        }
    }

    [Fact]
    public async Task Resolves_when_connecting_to_a_valid_endpoint()
    {
        await _client.Connect(Target with { CancellationToken = Cancelled });
        var handle = await Next(_connections);

        Assert.Equal(ReadyState.Open, _client.ReadyState);
        Assert.Equal(handle, Assert.Single(_server.Clients).ConnectionHandle);
    }

    [Fact]
    public async Task Echoes_a_round_trip()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var messages = Channel.CreateUnbounded<TransportMessage>();
        _client.Message += (message) =>
        {
            messages.Writer.TryWrite(message);
        };
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var socket = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
            await _client.Send(new TransportMessage("ping"u8.ToArray(), false));
            var buffer = new byte[16];
            var received = await socket.ReceiveAsync(buffer, Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal(WebSocketMessageType.Binary, received.MessageType);
            Assert.True(received.EndOfMessage);
            await socket.SendAsync(buffer.AsMemory(0, received.Count), WebSocketMessageType.Binary, true, Cancelled);
            Assert.Equal("ping"u8.ToArray(), (await Next(messages)).Bytes.ToArray());
        }
    }

    [Fact]
    public async Task Resolves_when_disconnecting()
    {
        await _client.Connect(Target with { CancellationToken = Cancelled });
        await _client.CloseConnection().WaitAsync(Patience, Cancelled);
        Assert.Equal(ReadyState.Closed, _client.ReadyState);
    }

    [Fact]
    public async Task Emits_close_with_was_clean_true_and_was_quick_false_when_the_client_disconnects()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var closes = ClosesOf(_client);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var socket = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
            var disconnecting = _client.CloseConnection();
            var close = await socket.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal(WebSocketMessageType.Close, close.MessageType);
            Assert.Equal(WebSocketCloseStatus.NormalClosure, close.CloseStatus);
            await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled);
            await disconnecting.WaitAsync(Patience, Cancelled);
            Assert.Equal((true, false), await Next(closes));
            Assert.Equal(ReadyState.Closed, _client.ReadyState);
        }
    }

    // spec 15.2
    [Fact]
    public async Task Asks_its_credential_provider_outside_the_call_to_connect_before_the_connect_settles()
    {
        // whether the application's call to connect runs, as each ask of its provider saw it on its
        // own thread
        using var isCalling = new ThreadLocal<bool>();
        var asked = new ConcurrentQueue<bool>();
        Task connecting;

        isCalling.Value = true;
        try
        {
            connecting = _client.Connect(Target with
            {
                CancellationToken = Cancelled,
                Credential = new((_) =>
                {
                    asked.Enqueue(isCalling.Value);

                    return ValueTask.FromResult(Bearer);
                }),
            });
        }
        finally
        {
            isCalling.Value = false;
        }

        await connecting.WaitAsync(Patience, Cancelled);

        // read once the connect settled: a provider not asked yet would pass a read before it
        Assert.Equal([false], asked);
        Assert.Equal(ReadyState.Open, _client.ReadyState);
    }

    // spec 15.15
    [Fact]
    public async Task Bounds_an_unresponsive_WebSocket_handshake_by_cancellation_timeout_and_disposal()
    {
        var unobserved = new ConcurrentQueue<Exception>();
        void Observe(object? sender, UnobservedTaskExceptionEventArgs args)
        {
            foreach (var reason in args.Exception.Flatten().InnerExceptions)
            {
                if (reason.Message.Contains("late upgrade failure", StringComparison.Ordinal))
                {
                    unobserved.Enqueue(reason);
                    args.SetObserved();
                }
            }
        }
        TaskScheduler.UnobservedTaskException += Observe;
        try
        {
            foreach (var ending in new[] { "cancel", "timeout", "dispose" })
            {
                var released = await LateUpgrade(ending);
                // ! a deadline, never a count of tries: under coverage, the late upgrade's task can
                // hold its reference past ten collections a yield apart
                var deadline = DateTime.UtcNow + Patience;
                while (released.IsAlive && DateTime.UtcNow < deadline)
                {
                    GC.Collect();
                    GC.WaitForPendingFinalizers();
                    await Task.Delay(TimeSpan.FromMilliseconds(10), Cancelled);
                }
                Assert.False(released.IsAlive);
                GC.Collect();
                GC.WaitForPendingFinalizers();
            }
            Assert.Empty(unobserved);
        }
        finally
        {
            TaskScheduler.UnobservedTaskException -= Observe;
        }
    }

    public async ValueTask InitializeAsync()
    {
        _server.Close += (wasClean, connectionHandle) =>
        {
            _closes.Writer.TryWrite((wasClean, connectionHandle));
        };
        _server.Connection += (connectionHandle) =>
        {
            _connections.Writer.TryWrite(connectionHandle);
        };
        _port = (await _server.Start(new TransportServerStartOptions { Address = Host, FindOpenPort = true, CancellationToken = Cancelled })).Port;
    }

    public async ValueTask DisposeAsync()
    {
        await _client.DisposeAsync();
        await _server.Stop();
    }

    [Fact]
    public void Prints_no_credential_nor_its_provider()
    {
        var given = new WebSocketTransportClientConnectOptions { Host = "127.0.0.1", Port = 8080, Credential = "Bearer good" };
        var asked = given with
        {
            Credential = new((_) =>
            {
                return ValueTask.FromResult("Bearer good");
            }),
        };

        Assert.DoesNotContain("good", given.ToString(), StringComparison.Ordinal);
        Assert.StartsWith("WebSocketTransportClientConnectOptions { Host = 127.0.0.1, Port = 8080, Secured = False, Pathname = /, Protocols = , Timeout = 00:00:30, Credential = set, CancellationToken = ", given.ToString(), StringComparison.Ordinal);
        Assert.Contains("Credential = set, CancellationToken = ", asked.ToString(), StringComparison.Ordinal);
        Assert.Contains("Credential = none, CancellationToken = ", (given with { Credential = null }).ToString(), StringComparison.Ordinal);
        Assert.Equal("CredentialSource { Value = set }", given.Credential.ToString());
        Assert.Equal("CredentialSource { Provider = set }", asked.Credential.ToString());
    }

    [Fact]
    public void Pings_once_silent_for_30_seconds_waits_30_seconds_and_asks_for_the_root_over_ws_when_told_nothing()
    {
        var options = new WebSocketTransportClientOptions();
        var target = new WebSocketTransportClientConnectOptions { Host = Host, Port = 80 };
        var disconnect = new TransportClientDisconnectOptions();
        var reconnect = new TransportClientReconnectOptions();

        Assert.Equal(TimeSpan.FromSeconds(30), options.Heartbeat);
        Assert.Equal(TimeSpan.FromSeconds(5), options.CloseTimeout);
        Assert.Null(options.MaximumMessageBytes);
        Assert.Null(options.Clock);
        Assert.Equal(("/", false, TimeSpan.FromSeconds(30)), (target.Pathname, target.Secured, target.Timeout));
        Assert.Null(target.Protocols);
        Assert.Equal((true, false), (disconnect.IsClean, disconnect.IsQuick));
        Assert.Equal(((int?)null, false), (reconnect.MaximumAttempts, reconnect.CancellationToken.CanBeCanceled));
        Assert.Null(reconnect.Delay);
        Assert.Null(reconnect.Tap);
    }

    // spec 15.15
    [Fact]
    public async Task Holds_one_ready_state_at_a_time_from_uninitialized_to_closed()
    {
        using var listener = new Listener(IPAddress.Loopback);

        Assert.Equal(ReadyState.Uninitialized, _client.ReadyState);

        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        // the listener holds the handshake, so nothing on another thread moves the state meanwhile
        Assert.Equal(ReadyState.Connecting, _client.ReadyState);

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
            Assert.Equal(ReadyState.Open, _client.ReadyState);

            // the server's end reads nothing yet, so the close waits for its answer
            var closing = _client.CloseConnection();

            Assert.Equal(ReadyState.Closing, _client.ReadyState);

            var received = await server.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal(WebSocketMessageType.Close, received.MessageType);
            await server.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled);
            await closing.WaitAsync(Patience, Cancelled);
            Assert.Equal(ReadyState.Closed, _client.ReadyState);
        }
    }

    [Fact]
    public async Task Carries_no_credential_its_upgrade_did_not_carry_and_is_secure_under_wss_or_to_a_loopback_host_judged_by_the_URL_it_was_given()
    {
        await using var faraway = new WebSocketTransportClient();
        await using var secured = new WebSocketTransportClient();
        var instant = TimeSpan.FromMilliseconds(1);

        // judged from what it connects with, before its first connect from nothing
        Assert.Equal((false, false), (_client.Carries(Bearer), _client.IsSecure));
        await _client.Connect(Target with { CancellationToken = Cancelled });
        Assert.Equal((false, true), (_client.Carries(Bearer), _client.IsSecure));

        using var observed = new ObservedRequests(true);

        foreach (var (host, tls, expected) in new[]
        {
            ("bead.example", true, true),
            ("localhost", false, true),
            ("127.0.0.1", false, true),
            ("::1", false, true),
            ("bead.example", false, false),
            ("192.0.2.1", false, false),
            ("192.0.2.1", true, true),
        })
        {
            await using var judged = new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = observed });

            await Assert.ThrowsAsync<WebSocketException>(() =>
            {
                return judged.Connect(new WebSocketTransportClientConnectOptions { Host = host, Port = 8_080, Secured = tls, CancellationToken = Cancelled });
            });
            Assert.Equal((false, expected), (judged.Carries(Bearer), judged.IsSecure));
        }

        // off the machine, in the clear or under TLS, whether its connect went through or not
        await Assert.ThrowsAnyAsync<Exception>(() =>
        {
            return faraway.Connect(new WebSocketTransportClientConnectOptions { Host = "192.0.2.1", Port = 80, Timeout = instant, CancellationToken = Cancelled });
        });
        await Assert.ThrowsAnyAsync<Exception>(() =>
        {
            return secured.Connect(new WebSocketTransportClientConnectOptions { Host = "192.0.2.1", Port = 443, Secured = true, Timeout = instant, CancellationToken = Cancelled });
        });
        Assert.Equal((false, true), (faraway.IsSecure, secured.IsSecure));
    }

    [Fact]
    public async Task Throws_what_its_socket_threw_when_nothing_listens_ending_closed_and_can_connect_again()
    {
        using var closed = new ClosedPort();

        await Assert.ThrowsAsync<WebSocketException>(() =>
        {
            return _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = closed.Port, CancellationToken = Cancelled });
        });
        Assert.Equal(ReadyState.Closed, _client.ReadyState);

        await _client.Connect(Target with { CancellationToken = Cancelled });

        Assert.Equal(ReadyState.Open, _client.ReadyState);
    }

    [Fact]
    public async Task Rejects_with_a_programmer_error_when_connecting_twice()
    {
        await _client.Connect(Target with { CancellationToken = Cancelled });
        await Next(_connections);

        var refused = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return _client.Connect(Target with { CancellationToken = Cancelled });
        });

        Assert.Equal("the transport client is already open", refused.Message);
        Assert.Equal(ReadyState.Open, _client.ReadyState);
        Assert.Single(_server.ConnectionHandles);
        Assert.True(_connections.Reader.Count == 0);
    }

    [Fact]
    public async Task Rejects_a_second_connect_while_the_first_is_connecting_opening_one_socket_only()
    {
        var first = _client.Connect(Target with { CancellationToken = Cancelled });

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return _client.Connect(Target with { CancellationToken = Cancelled });
        });
        await first.WaitAsync(Patience, Cancelled);
        await Next(_connections);

        Assert.Equal(ReadyState.Open, _client.ReadyState);
        Assert.Single(_server.ConnectionHandles);
    }

    // spec 15.2
    [Fact]
    public async Task Writes_no_Origin_on_its_upgrade()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
        }

        var lines = Encoding.ASCII.GetString(head).Split("\r\n");

        // a page's browser writes its own, which the server judges; the client, none
        Assert.StartsWith("GET ", lines[0], StringComparison.Ordinal);
        Assert.DoesNotContain(lines, (line) =>
        {
            return line.StartsWith("Origin:", StringComparison.OrdinalIgnoreCase);
        });
    }

    [Fact]
    public async Task Rejects_a_connect_while_a_disconnect_is_pending()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            // under way as long as the server's end reads nothing, whatever the machine's pace
            var closing = _client.CloseConnection();

            Assert.Equal("the transport client is already closing", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
            {
                return _client.Connect(Target with { CancellationToken = Cancelled });
            })).Message);
            Assert.Equal(WebSocketMessageType.Close, (await server.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled)).MessageType);
            await server.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled);
            await closing.WaitAsync(Patience, Cancelled);
        }

        await _client.Connect(Target with { CancellationToken = Cancelled });

        Assert.Equal(ReadyState.Open, _client.ReadyState);
    }

    // spec 15.15
    [Fact]
    public async Task Rejects_with_a_cancel_error_closed_when_its_signal_aborts_during_the_handshake()
    {
        using var before = new CancellationTokenSource();

        await before.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return _client.Connect(Target with { CancellationToken = before.Token });
        });
        Assert.Equal(ReadyState.Uninitialized, _client.ReadyState);

        using var listener = new Listener(IPAddress.Loopback);
        using var during = new CancellationTokenSource();
        Assert.Empty(_server.ConnectionHandles);
        Assert.Equal(0, _connections.Reader.Count);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = during.Token });
        var (peer, _) = await listener.Next();

        using (peer)
        {
            await during.CancelAsync();

            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });
            Assert.Equal(ReadyState.Closed, _client.ReadyState);
            Assert.True(await IsClosed(peer));
        }

        await _client.Connect(Target with { CancellationToken = Cancelled });

        Assert.Equal(ReadyState.Open, _client.ReadyState);
    }

    // spec 15.15
    [Fact]
    public async Task Throws_a_TimeoutException_past_its_timeout_ending_closed_and_drops_the_socket_that_never_finished_its_handshake()
    {
        var time = new FakeTimeProvider();
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Timeout = TimeSpan.FromMilliseconds(100), CancellationToken = Cancelled });
        var (peer, _) = await listener.Next();

        using (peer)
        {
            time.Advance(TimeSpan.FromMilliseconds(100));

            Assert.Equal("timed out after 100ms", (await Assert.ThrowsAsync<TimeoutException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            })).Message);
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            Assert.True(await IsClosed(peer));
        }
    }

    [Fact]
    public async Task Waits_on_its_handshake_without_end_with_an_infinite_timeout_until_its_token_is_cancelled()
    {
        var time = new SteppingClock(DateTimeOffset.UnixEpoch);
        using var listener = new Listener(IPAddress.Loopback);
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Timeout = Timeout.InfiniteTimeSpan, CancellationToken = source.Token });
        var (peer, _) = await listener.Next();

        using (peer)
        {
            // a day, where the 30 seconds a timeout left at its default would have passed: no timer
            // armed, and still connecting
            await time.Advance(TimeSpan.FromDays(1));

            Assert.Empty(time.Dues());
            Assert.False(connecting.IsCompleted);
            Assert.Equal(ReadyState.Connecting, client.ReadyState);

            await source.CancelAsync();

            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
    }

    // spec 15.15
    [Fact]
    public async Task Finishes_a_connect_whose_provider_completion_callback_throws()
    {
        var callback = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var reason = new InvalidOperationException("provider callback failed");
        await using var client = new WebSocketTransportClient();
        var errors = new List<Exception>();
        client.Error += errors.Add;
        await client.Connect(Target with
        {
            Credential = new((token) =>
            {
                token.Register(() => { callback.TrySetResult(); throw reason; });
                return ValueTask.FromResult(Bearer);
            }),
            CancellationToken = Cancelled,
        }).WaitAsync(Patience, Cancelled);
        await callback.Task.WaitAsync(Patience, Cancelled);
        Assert.Equal(ReadyState.Open, client.ReadyState);
        Assert.Empty(errors);
        await client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
    }

    // spec 15.15
    [Fact]
    public async Task Writes_no_credential_that_settles_in_the_turn_its_client_is_disposed()
    {
        using var handler = new PendingUpgrade();
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = handler });
        var messages = new List<TransportMessage>();
        client.Message += messages.Add;
        var failure = await Assert.ThrowsAsync<WebSocketException>(() =>
        {
            return client.Connect(Target with
            {
                Credential = new(async (_) =>
                {
                    await client.DisposeAsync();
                    return Bearer;
                }),
                CancellationToken = Cancelled,
            }).WaitAsync(Patience, Cancelled);
        });
        Assert.Equal("the transport client was disposed as it connected", failure.Message);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.False(client.Carries(Bearer));
        Assert.False(handler.Entered.Task.IsCompleted);
        Assert.Empty(messages);
        Assert.Empty(_server.ConnectionHandles);
    }

    // spec 15.15
    [Fact]
    public async Task Writes_no_credential_that_settles_in_the_turn_its_attempt_ends()
    {
        foreach (var ending in new[] { "cancel", "timeout", "dispose" })
        {
            var time = new FakeTimeProvider();
            var answer = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            using var cancelling = new CancellationTokenSource();
            using var handler = new PendingUpgrade();
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time, Handler = handler });
            var connecting = client.Connect(Target with { Timeout = TimeSpan.FromMilliseconds(100), Credential = new((_) => { entered.TrySetResult(); return new ValueTask<string>(answer.Task); }), CancellationToken = cancelling.Token });
            var outcome = Record.ExceptionAsync(() => { return connecting; });
            await entered.Task.WaitAsync(Patience, Cancelled);
            if (ending == "cancel") { await cancelling.CancelAsync(); }
            else if (ending == "timeout") { time.Advance(TimeSpan.FromMilliseconds(100)); }
            else { await client.DisposeAsync(); }
            answer.TrySetResult(Bearer);
            var failure = await outcome.AsTask().WaitAsync(Patience, Cancelled);
            if (ending == "cancel") { Assert.IsAssignableFrom<OperationCanceledException>(failure); }
            else if (ending == "timeout") { Assert.IsType<TimeoutException>(failure); }
            else { Assert.Equal("the transport client was disposed as it connected", Assert.IsType<WebSocketException>(failure).Message); }
            Assert.False(handler.Entered.Task.IsCompleted);
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            Assert.False(client.Carries(Bearer));
            Assert.Empty(_server.ConnectionHandles);
        }
    }

    // spec 15.15
    [Fact]
    public async Task Bounds_a_pending_credential_provider_by_cancellation_timeout_and_disposal()
    {
        foreach (var ending in new[] { "cancel", "timeout", "dispose" })
        {
            foreach (var late in new[] { "value", "failure" })
            {
                var time = new FakeTimeProvider();
                var entered = new TaskCompletionSource<CancellationToken>(TaskCreationOptions.RunContinuationsAsynchronously);
                var answer = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
                using var cancelling = new CancellationTokenSource();
                await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });
                var connecting = client.Connect(Target with { Timeout = TimeSpan.FromMilliseconds(100), Credential = new((token) => { entered.TrySetResult(token); return new ValueTask<string>(answer.Task); }), CancellationToken = cancelling.Token });
                var outcome = Record.ExceptionAsync(() => { return connecting; });
                var providerToken = await entered.Task.WaitAsync(Patience, Cancelled);
                if (ending == "cancel") { await cancelling.CancelAsync(); }
                else if (ending == "timeout") { time.Advance(TimeSpan.FromMilliseconds(100)); }
                else { await client.DisposeAsync(); }
                var failure = await outcome.AsTask().WaitAsync(Patience, Cancelled);
                if (ending == "cancel") { Assert.IsAssignableFrom<OperationCanceledException>(failure); }
                else if (ending == "timeout") { Assert.IsType<TimeoutException>(failure); }
                else { Assert.Equal("the transport client was disposed as it connected", Assert.IsType<WebSocketException>(failure).Message); }
                Assert.Equal(ReadyState.Closed, client.ReadyState);
                Assert.False(client.Carries(Bearer));
                Assert.True(providerToken.IsCancellationRequested);
                if (late == "value") { answer.TrySetResult(Bearer); }
                else { answer.TrySetException(new InvalidOperationException("late provider failure")); }
                // a round trip through the server lets a late continuation reach it before the count
                await using var probe = new WebSocketTransportClient();
                await probe.Connect(Target with { CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                var probeHandle = await Next(_connections);
                Assert.Single(_server.ConnectionHandles);
                await probe.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
                Assert.Equal(probeHandle, (await Next(_closes)).ConnectionHandle);
                Assert.Empty(_server.ConnectionHandles);
                Assert.Equal(0, _connections.Reader.Count);
            }
        }
    }

    // spec 15.2, spec 15.15
    [Fact]
    public async Task Asks_another_provider_while_an_earlier_source_stays_pending_and_holds_only_its_own_later_attempts()
    {
        foreach (var late in new[] { "value", "failure" })
        {
            var time = new FakeTimeProvider();
            var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var answer = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var cancelling = new CancellationTokenSource();
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });
            var calls = 0;
            var otherCalls = 0;
            Func<CancellationToken, ValueTask<string>> provider = (_) =>
            {
                calls++;
                entered.TrySetResult();
                return calls == 1 ? new ValueTask<string>(answer.Task) : ValueTask.FromResult("Bearer renewed");
            };
            try
            {
                var first = client.Connect(Target with { Credential = new(provider), CancellationToken = cancelling.Token });
                var failed = Record.ExceptionAsync(() => { return first; });
                await entered.Task.WaitAsync(Patience, Cancelled);
                await cancelling.CancelAsync();
                Assert.IsAssignableFrom<OperationCanceledException>(await failed.AsTask().WaitAsync(Patience, Cancelled));
                await client.Connect(Target with { Credential = new((_) => { otherCalls++; return ValueTask.FromResult(Bearer); }), CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                Assert.Equal(1, otherCalls);
                Assert.Equal(1, calls);
                Assert.Equal(ReadyState.Open, client.ReadyState);
                Assert.True(client.Carries(Bearer));
                await client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
                var held = client.Connect(Target with { Credential = new(provider), Timeout = TimeSpan.FromMilliseconds(100), CancellationToken = Cancelled });
                var refused = Record.ExceptionAsync(() => { return held; });
                time.Advance(TimeSpan.FromMilliseconds(100));
                Assert.IsType<TimeoutException>(await refused.AsTask().WaitAsync(Patience, Cancelled));
                Assert.Equal(ReadyState.Closed, client.ReadyState);
                Assert.Equal(1, calls);
                if (late == "failure") { answer.TrySetException(new InvalidOperationException("abandoned provider failure")); }
                else { answer.TrySetResult("Bearer abandoned"); }
                await client.Connect(Target with { Credential = new(provider), CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                Assert.Equal(2, calls);
                Assert.Equal(1, otherCalls);
                Assert.Equal(ReadyState.Open, client.ReadyState);
                Assert.True(client.Carries("Bearer renewed"));
                Assert.False(client.Carries("Bearer abandoned"));
                Assert.False(client.Carries(Bearer));
                await client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
            }
            finally { answer.TrySetResult(""); }
        }
    }

    // spec 15.2
    [Fact]
    public async Task Waits_for_an_abandoned_provider_call_to_settle_before_invoking_the_provider_anew()
    {
        foreach (var late in new[] { "value", "failure" })
        {
            foreach (var next in new[] { "value", "failure" })
            {
                var answer = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
                var renewed = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
                var entered = new TaskCompletionSource<CancellationToken>(TaskCreationOptions.RunContinuationsAsynchronously);
                var enteredAgain = new TaskCompletionSource<CancellationToken>(TaskCreationOptions.RunContinuationsAsynchronously);
                using var cancelling = new CancellationTokenSource();
                await using var client = new WebSocketTransportClient();
                var calls = 0;
                var settled = false;
                var options = Target with
                {
                    Credential = new(async (token) =>
                    {
                        calls++;
                        if (calls == 1)
                        {
                            entered.TrySetResult(token);
                            try
                            {
                                var value = await answer.Task;
                                token.ThrowIfCancellationRequested();
                                return value;
                            }
                            finally { settled = true; }
                        }
                        Assert.True(settled);
                        Assert.False(token.IsCancellationRequested);
                        enteredAgain.TrySetResult(token);
                        var result = await renewed.Task;
                        token.ThrowIfCancellationRequested();
                        return result;
                    }),
                };
                try
                {
                    var first = client.Connect(options with { CancellationToken = cancelling.Token });
                    var failed = Record.ExceptionAsync(() => { return first; });
                    var firstToken = await entered.Task.WaitAsync(Patience, Cancelled);
                    await cancelling.CancelAsync();
                    Assert.IsAssignableFrom<OperationCanceledException>(await failed.AsTask().WaitAsync(Patience, Cancelled));
                    Assert.True(firstToken.IsCancellationRequested);
                    var second = client.Connect(options with { CancellationToken = Cancelled });
                    var outcome = Record.ExceptionAsync(() => { return second; });
                    Assert.Equal(1, calls);
                    Assert.False(settled);
                    Assert.Equal(ReadyState.Connecting, client.ReadyState);
                    if (late == "failure") { answer.TrySetException(new InvalidOperationException("abandoned provider failure")); }
                    else { answer.TrySetResult("Bearer abandoned"); }
                    var secondToken = await enteredAgain.Task.WaitAsync(Patience, Cancelled);
                    Assert.Equal(2, calls);
                    Assert.NotEqual(firstToken, secondToken);
                    Assert.Equal(ReadyState.Connecting, client.ReadyState);
                    if (next == "failure")
                    {
                        var failure = new InvalidOperationException("renewed provider failure");
                        renewed.TrySetException(failure);
                        var refused = Assert.IsType<WebSocketException>(await outcome.AsTask().WaitAsync(Patience, Cancelled));
                        Assert.Equal("the credential provider failed", refused.Message);
                        Assert.Same(failure, refused.InnerException);
                        Assert.Equal(ReadyState.Closed, client.ReadyState);
                    }
                    else
                    {
                        renewed.TrySetResult(Bearer);
                        await second.WaitAsync(Patience, Cancelled);
                        Assert.Equal(ReadyState.Open, client.ReadyState);
                        Assert.True(client.Carries(Bearer));
                        Assert.False(client.Carries("Bearer abandoned"));
                        await client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
                    }
                    Assert.Equal(2, calls);
                }
                finally
                {
                    answer.TrySetResult("");
                    renewed.TrySetResult("");
                }
            }
        }
    }

    // spec 15.2, 15.15
    [Fact]
    public async Task Bounds_the_wait_for_an_abandoned_provider_call_by_cancellation_timeout_and_disposal()
    {
        foreach (var ending in new[] { "cancel", "timeout", "dispose" })
        {
            foreach (var late in new[] { "value", "failure" })
            {
                var time = new FakeTimeProvider();
                var answer = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
                var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                using var cancelling = new CancellationTokenSource();
                using var waiting = new CancellationTokenSource();
                await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });
                var calls = 0;
                var options = Target with
                {
                    Credential = new(async (token) =>
                    {
                        calls++;
                        entered.TrySetResult();
                        var value = await answer.Task;
                        token.ThrowIfCancellationRequested();
                        return value;
                    }),
                };
                try
                {
                    var first = client.Connect(options with { CancellationToken = cancelling.Token });
                    var failed = Record.ExceptionAsync(() => { return first; });
                    await entered.Task.WaitAsync(Patience, Cancelled);
                    await cancelling.CancelAsync();
                    Assert.IsAssignableFrom<OperationCanceledException>(await failed.AsTask().WaitAsync(Patience, Cancelled));
                    var second = client.Connect(options with { Timeout = TimeSpan.FromMilliseconds(100), CancellationToken = waiting.Token });
                    var outcome = Record.ExceptionAsync(() => { return second; });
                    Assert.Equal(ReadyState.Connecting, client.ReadyState);
                    Assert.Equal(1, calls);
                    if (ending == "cancel") { await waiting.CancelAsync(); }
                    else if (ending == "timeout") { time.Advance(TimeSpan.FromMilliseconds(100)); }
                    else { client.Drop(); }
                    var failure = await outcome.AsTask().WaitAsync(Patience, Cancelled);
                    if (ending == "cancel") { Assert.IsAssignableFrom<OperationCanceledException>(failure); }
                    else if (ending == "timeout") { Assert.Equal("timed out after 100ms", Assert.IsType<TimeoutException>(failure).Message); }
                    else { Assert.Equal("the transport client was disposed as it connected", Assert.IsType<WebSocketException>(failure).Message); }
                    Assert.Equal(ReadyState.Closed, client.ReadyState);
                    if (late == "failure") { answer.TrySetException(new InvalidOperationException("abandoned provider failure")); }
                    else { answer.TrySetResult(Bearer); }

                    // * its late outcome serves none: a connect after it opens without it
                    await client.Connect(Target with { CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                    Assert.Equal(ReadyState.Open, client.ReadyState);
                    Assert.False(client.Carries(Bearer));
                    Assert.Equal(1, calls);
                    await client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
                }
                finally { answer.TrySetResult(""); }
            }
        }
    }

    [Fact]
    public async Task Treats_a_provider_own_cancellation_as_its_failure_while_the_attempt_stays_live()
    {
        var reason = new OperationCanceledException("provider cancelled");
        await using var client = new WebSocketTransportClient();
        var refused = await Assert.ThrowsAsync<WebSocketException>(() => { return client.Connect(Target with { Credential = new((_) => { throw reason; }), CancellationToken = Cancelled }); });
        Assert.Equal("the credential provider failed", refused.Message);
        Assert.Same(reason, refused.InnerException);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
    }

    [Fact]
    public async Task Keeps_its_timeout_when_the_provider_completion_callback_throws()
    {
        var time = new FakeTimeProvider();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var callback = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var answer = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var reason = new InvalidOperationException("provider callback failed");
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });
        var connecting = client.Connect(Target with
        {
            Timeout = TimeSpan.FromMilliseconds(100),
            Credential = new((token) =>
            {
                token.Register(() => { callback.TrySetResult(); throw reason; });
                entered.TrySetResult(); return new ValueTask<string>(answer.Task);
            }),
            CancellationToken = Cancelled,
        });
        var outcome = Record.ExceptionAsync(() => { return connecting; });
        await entered.Task.WaitAsync(Patience, Cancelled);
        time.Advance(TimeSpan.FromMilliseconds(100));
        var failure = Assert.IsType<TimeoutException>(await outcome.AsTask().WaitAsync(Patience, Cancelled));
        Assert.Equal("timed out after 100ms", failure.Message);
        await callback.Task.WaitAsync(Patience, Cancelled);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        answer.TrySetException(new InvalidOperationException("late provider failure"));
    }

    [Fact]
    public async Task Disposes_while_a_credential_provider_runs_synchronous_code()
    {
        using var release = new ManualResetEventSlim();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var client = new WebSocketTransportClient();
        var connecting = Task.Run(() =>
        {
            return client.Connect(Target with
            {
                Credential = new((_) =>
                {
                    entered.TrySetResult();
                    release.Wait(Cancelled);
                    return ValueTask.FromResult(Bearer);
                }),
                CancellationToken = Cancelled,
            });
        }, Cancelled);
        try
        {
            await entered.Task.WaitAsync(Patience, Cancelled);
            await Task.Run(async () => { await client.DisposeAsync(); }, Cancelled).WaitAsync(Patience, Cancelled);
        }
        finally
        {
            release.Set();
        }
        var failure = await Assert.ThrowsAsync<WebSocketException>(() => { return connecting.WaitAsync(Patience, Cancelled); });
        Assert.Equal("the transport client was disposed as it connected", failure.Message);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
    }

    [Fact]
    public async Task Finishes_a_connect_while_its_provider_callback_blocks()
    {
        using var release = new ManualResetEventSlim();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var left = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var client = new WebSocketTransportClient();
        try
        {
            var connecting = client.Connect(Target with
            {
                Credential = new((token) =>
                {
                    token.Register(() => { entered.TrySetResult(); release.Wait(Cancelled); left.TrySetResult(); });
                    return ValueTask.FromResult(Bearer);
                }),
                CancellationToken = Cancelled,
            });
            await entered.Task.WaitAsync(Patience, Cancelled);
            await connecting.WaitAsync(Patience, Cancelled);
            Assert.Equal(ReadyState.Open, client.ReadyState);
            await client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
        }
        finally { release.Set(); await left.Task.WaitAsync(Patience, Cancelled); }
    }

    // spec 15.15
    [Fact]
    public async Task DisposeAsync_while_connecting_fails_the_connect_ending_closed_and_closes_its_socket()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        // the handshake under way, which the listener never answers
        var (peer, _) = await listener.Next();

        using (peer)
        {
            await _client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

            await Assert.ThrowsAsync<WebSocketException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });
            Assert.Equal(ReadyState.Closed, _client.ReadyState);
            Assert.True(await IsClosed(peer));
        }
    }

    [Fact]
    public async Task Offers_its_protocols_in_the_handshake()
    {
        using var listener = new Listener(IPAddress.Loopback);
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Protocols = ["v2.echo", "echo"], CancellationToken = source.Token });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            Assert.Contains("\r\nSec-WebSocket-Protocol: v2.echo, echo\r\n", Encoding.ASCII.GetString(head), StringComparison.OrdinalIgnoreCase);

            // the listener never answers: the connect ends by its token
            await source.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });
        }
    }

    [Theory]
    [InlineData("rpc", "/rpc")]
    [InlineData("/rpc", "/rpc")]
    [InlineData(null, "/")]
    public async Task Requests_the_path_its_pathname_names(string? pathname, string expected)
    {
        using var listener = new Listener(IPAddress.Loopback);
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var target = new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = source.Token };
        var connecting = _client.Connect(pathname is null ? target : target with { Pathname = pathname });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            Assert.StartsWith($"GET {expected} HTTP/1.1\r\n", Encoding.ASCII.GetString(head), StringComparison.Ordinal);

            // the listener never answers: the connect ends by its token
            await source.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });
        }
    }

    // spec 15.40
    [Fact]
    public async Task Sends_the_path_its_pathname_writes_octet_for_octet_in_its_upgrade()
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
            using var listener = new Listener(IPAddress.Loopback);
            using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
            await using var client = new WebSocketTransportClient();
            var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Pathname = pathname, CancellationToken = source.Token });
            var (peer, head) = await listener.Next();

            using (peer)
            {
                // * no WebSocket server judges a path: the line is what is asserted, not an open
                Assert.StartsWith($"GET {target} HTTP/1.1\r\n", Encoding.ASCII.GetString(head), StringComparison.Ordinal);
                await source.CancelAsync();
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                {
                    return connecting.WaitAsync(Patience, Cancelled);
                });
            }
        }
    }

    // spec 15.40, 13.4, 7.7
    [Fact]
    public async Task Refuses_a_pathname_whose_path_holds_00_at_its_connect_after_its_host_and_before_anything_moves()
    {
        (string Pathname, string Escaped)[] cases = [("bead\u0000path", "bead\\u0000path"), ("bead%00path", "bead%00path")];

        foreach (var (pathname, escaped) in cases)
        {
            using var observed = new ObservedRequests(true);
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = observed });
            var refused = await Assert.ThrowsAsync<ConnectException>(() =>
            {
                return client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = 8_080, Pathname = pathname, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            Assert.Equal($"the pathname \"{escaped}\" writes a path that holds %00, which no Bead server takes", refused.Message);

            // * as it was, and not secure, though the loopback it names is: no upgrade was sent
            Assert.Equal((ReadyState.Uninitialized, false, 0), (client.ReadyState, client.IsSecure, observed.Uris.Count));
        }

        // * the host is refused first, and before a credential's own checks
        using var spy = new ObservedRequests(true);
        await using var named = new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = spy });
        var host = await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return named.Connect(new WebSocketTransportClientConnectOptions { Host = "foo.123", Port = 8_080, Pathname = "bead%00path", Credential = Bearer, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(NoHost, host.Message);
        Assert.Equal((ReadyState.Uninitialized, false, 0), (named.ReadyState, named.IsSecure, spy.Uris.Count));
    }

    // spec 13.4, 15.15
    [Fact]
    public async Task Refuses_each_connect_target_refusal_of_the_vectors_before_anything_moves_its_state_its_security_and_its_target_as_they_were()
    {
        foreach (var entry in ConnectTargetRefusals.All)
        {
            // * once without a credential, and once with one, which its host or its port refuses first
            foreach (var credential in new[] { null, Bearer })
            {
                var named = $"{entry.Name}, {(credential is null ? "no credential" : "a credential")}";
                using var observed = new ObservedRequests(true);
                await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = observed });
                var refused = await Record.ExceptionAsync(() =>
                {
                    return client.Connect(new WebSocketTransportClientConnectOptions { Host = entry.Host, Port = entry.Port, Credential = credential, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                });

                // * read once the refusal settled: a connect that moved hands its upgrade on before it does
                Assert.True(refused is not null, named);
                Assert.Equal(
                    (named, entry.IsPort ? typeof(ArgumentOutOfRangeException) : typeof(ConnectException), true, null, ReadyState.Uninitialized, false, 0),
                    (named, refused.GetType(), refused.Message.StartsWith(entry.Words, StringComparison.Ordinal), refused.InnerException, client.ReadyState, client.IsSecure, observed.Uris.Count));

                var reconnect = await Assert.ThrowsAsync<InvalidOperationException>(() =>
                {
                    return client.Reconnect(new TransportClientReconnectOptions()).WaitAsync(Patience, Cancelled);
                });

                Assert.Equal((named, "the transport client was never connected"), (named, reconnect.Message));
            }
        }
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_a_connect_whose_signal_has_already_ended_before_anything_moves_its_state_its_security_and_its_target_as_they_were()
    {
        using var observed = new ObservedRequests(true);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = observed });
        using var ended = new CancellationTokenSource();
        await ended.CancelAsync();

        Assert.False(client.IsSecure);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return client.Connect(new WebSocketTransportClientConnectOptions { Host = "127.0.0.1", Port = 8_080, CancellationToken = ended.Token }).WaitAsync(Patience, Cancelled);
        });
        var reconnect = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Reconnect(new TransportClientReconnectOptions { CancellationToken = ended.Token }).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal("the transport client was never connected", reconnect.Message);
        Assert.Equal((ReadyState.Uninitialized, false, 0), (client.ReadyState, client.IsSecure, observed.Uris.Count));
    }

    // spec 15.2, 15.15
    [Fact]
    public async Task Refuses_a_list_of_subprotocols_that_is_not_tokens_no_two_alike_at_its_connect_after_its_path_and_before_its_credential_naming_nothing_of_it_and_before_anything_moves()
    {
        foreach (var name in Vectors.NamesOf("subprotocolLists"))
        {
            var entry = Vectors.Of("subprotocolLists", name.Data);
            if (entry.GetProperty("taken").GetBoolean())
            {
                continue;
            }

            using var observed = new ObservedRequests(true);
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = observed });
            var refused = await Assert.ThrowsAsync<ArgumentException>("given", () =>
            {
                return client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = 8_080, Protocols = WebSocketHandshakeTests.ProtocolsOf(entry), CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            Assert.Equal(new ArgumentException(SubprotocolRefusal, "given").Message, refused.Message);
            Assert.Null(refused.InnerException);
            Assert.Equal(ReadyState.Uninitialized, client.ReadyState);
            Assert.Empty(observed.Uris);
        }
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_what_a_connect_is_given_in_15_15_s_order_the_first_that_fails()
    {
        const string InTheClear = "a credential never crosses off the machine in the clear: connect over wss, or to a host on the loopback";
        var provider = (CancellationToken _) =>
        {
            return ValueTask.FromResult(Bearer);
        };
        (string Case, WebSocketTransportClientConnectOptions Given, string Refusal)[] cases =
        [
            ("its timeout before its port", new() { Host = "localhost", Port = 65_536, Timeout = TimeSpan.Zero }, "a connect's timeout is a number of milliseconds from 1 to 2147483647, or infinite for never, not 0"),
            ("its port before its host", new() { Host = "x y", Port = 65_536 }, "a connect's port is a whole number from 1 to 65535, not 65536"),
            ("its host before its path", new() { Host = "x y", Port = 8_080, Pathname = "bead%00path" }, NoHost),
            ("its path before its subprotocols", new() { Host = "evil.example", Port = 8_080, Pathname = "bead%00path", Protocols = ["a b"], Credential = Bearer }, "the pathname \"bead%00path\" writes a path that holds %00, which no Bead server takes"),
            ("its subprotocols before its credential", new() { Host = "evil.example", Port = 8_080, Protocols = ["a b"], Credential = $" {Bearer}" }, SubprotocolRefusal),
            ("its host before its credential, which a host refused leaves unjudged", new() { Host = "x y", Port = 8_080, Credential = Bearer }, NoHost),
            ("a credential that is no field value before a credential in the clear", new() { Host = "evil.example", Port = 8_080, Credential = $" {Bearer}" }, "a credential holds visible ASCII, spaces and tabs alone, none first or last"),
            ("a credential in the clear", new() { Host = "evil.example", Port = 8_080, Credential = Bearer }, InTheClear),
            ("a provider in the clear", new() { Host = "evil.example", Port = 8_080, Credential = new(provider) }, InTheClear),
        ];
        using var observed = new ObservedRequests(true);

        foreach (var (named, given, refusal) in cases)
        {
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = observed });
            var refused = await Record.ExceptionAsync(() =>
            {
                return client.Connect(given with { CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            // * an ArgumentException's message ends with .NET's parameter suffix
            Assert.True(refused is not null, named);
            Assert.Equal((named, true, ReadyState.Uninitialized), (named, refused.Message.StartsWith(refusal, StringComparison.Ordinal), client.ReadyState));
        }

        Assert.Empty(observed.Uris);
    }

    [Fact]
    public async Task Offers_no_extension_in_its_upgrade_permessage_deflate_among_them()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        Assert.DoesNotContain("\r\nSec-WebSocket-Extensions:", Encoding.ASCII.GetString(head), StringComparison.OrdinalIgnoreCase);
        await Listener.Refuse(peer, 503);
        await Assert.ThrowsAsync<WebSocketException>(() =>
        {
            return connecting.WaitAsync(Patience, Cancelled);
        });
        Assert.Equal(ReadyState.Closed, _client.ReadyState);
    }

    [Fact]
    public async Task Fails_a_101_that_names_an_extension_it_never_offered()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            await Listener.Upgrade(peer, (head, "Sec-WebSocket-Extensions: permessage-deflate\r\n"));

            var refused = await Assert.ThrowsAsync<WebSocketException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });

            Assert.Contains("extension never offered", refused.Message, StringComparison.Ordinal);
            Assert.Equal(ReadyState.Closed, _client.ReadyState);

            // its socket let go: the listener's read meets its end
            var buffer = new byte[1024];
            int read;

            do
            {
                read = await peer.GetStream().ReadAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
            }
            while (read > 0);
        }
    }

    // spec 15.2; WHATWG WebSockets §2.2
    [Fact]
    public async Task Fails_its_connect_on_a_101_that_names_none_of_the_subprotocols_it_offered()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Protocols = ["chat", "bead"], CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            Assert.Contains("\r\nSec-WebSocket-Protocol: chat, bead\r\n", Encoding.ASCII.GetString(head), StringComparison.OrdinalIgnoreCase);
            await Listener.Upgrade(peer, (head, ""));

            var refused = await Assert.ThrowsAsync<WebSocketException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });

            Assert.Contains("names none of the subprotocols", refused.Message, StringComparison.Ordinal);
            Assert.Equal(ReadyState.Closed, _client.ReadyState);

            // its socket let go: the listener's read meets its end
            var buffer = new byte[1024];
            int read;

            do
            {
                read = await peer.GetStream().ReadAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
            }
            while (read > 0);
        }
    }

    // spec 15.2; RFC 6455 §4.1, §4.3, §11.3.4: one field line, equal to an offer byte for byte
    [Theory]
    [InlineData("Sec-WebSocket-Protocol: BEAD\r\n")]
    [InlineData("Sec-WebSocket-Protocol: bead\r\nSec-WebSocket-Protocol: bead\r\n")]
    [InlineData("Sec-WebSocket-Protocol: bead\r\nSec-WebSocket-Protocol: chat\r\n")]
    public async Task Fails_its_connect_on_a_101_whose_subprotocol_is_not_one_line_equal_to_an_offer_BEAD_bead_twice_or_bead_then_chat(string fields)
    {
        await AssertRefusedOver101(fields, ["bead"]);
    }

    // spec 15.2: a client that offered none takes no field, an empty one included
    [Fact]
    public async Task Fails_its_connect_on_a_101_that_carries_a_subprotocol_field_an_empty_one_when_it_offered_none()
    {
        await AssertRefusedOver101("Sec-WebSocket-Protocol: \r\n", null);
    }

    // RFC 6455 §4.1 and RFC 9110 §7.6.1 read `Connection` as a list of tokens, which .NET's client
    // matches whole against `Upgrade`, as tungstenite does and `ws` does not; a row of docs/support.md
    [Fact]
    public async Task Fails_a_101_whose_Connection_lists_upgrade_among_other_tokens()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            await peer.GetStream().WriteAsync(
                Encoding.ASCII.GetBytes($"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: keep-alive, Upgrade\r\nSec-WebSocket-Accept: {Listener.AcceptOf(head)}\r\n\r\n"),
                Cancelled);

            await Assert.ThrowsAsync<WebSocketException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });
            Assert.Equal(ReadyState.Closed, _client.ReadyState);

            // its socket let go: the listener's read meets its end
            var buffer = new byte[1024];
            int read;

            do
            {
                read = await peer.GetStream().ReadAsync(buffer, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
            }
            while (read > 0);
        }
    }

    [Fact]
    public async Task Asks_for_wss_when_secured()
    {
        using var closed = new ClosedPort();

        await Assert.ThrowsAsync<WebSocketException>(() =>
        {
            return _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = closed.Port, Secured = true, CancellationToken = Cancelled });
        });

        using var listener = new Listener(IPAddress.Loopback);
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Secured = true, CancellationToken = source.Token });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            // a TLS handshake record, where ws would have asked with GET
            Assert.Equal(0x16, head[0]);

            await source.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });
        }

        // a real upgrade and binary messages in both directions, trusting the peer's certificate alone
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        using var made = new CertificateRequest("CN=127.0.0.1", key, HashAlgorithmName.SHA256)
            .CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(1));
        using var certificate = X509CertificateLoader.LoadPkcs12(made.Export(X509ContentType.Pfx), null);
        var builder = WebApplication.CreateSlimBuilder();

        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel((options) =>
        {
            options.Listen(IPAddress.Loopback, 0, (listen) =>
            {
                listen.Protocols = HttpProtocols.Http1AndHttp2;
                listen.UseHttps(certificate);
            });
        });
        await using var application = builder.Build();
        var accepted = new TaskCompletionSource<WebSocket>(TaskCreationOptions.RunContinuationsAsynchronously);
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        application.UseWebSockets();
        application.Run(async (context) =>
        {
            using var socket = await context.WebSockets.AcceptWebSocketAsync();

            accepted.TrySetResult(socket);
            await released.Task;
        });
        await application.StartAsync(Cancelled);

        using var handler = new SocketsHttpHandler
        {
            // as the client's own: no redirect followed
            AllowAutoRedirect = false,
            SslOptions = new SslClientAuthenticationOptions
            {
                RemoteCertificateValidationCallback = (_, offered, _, _) =>
                {
                    return offered is not null && offered.GetCertHashString() == certificate.GetCertHashString();
                },
            },
        };
        await using var secured = new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = handler });
        var messages = Channel.CreateUnbounded<TransportMessage>();

        secured.Message += (message) =>
        {
            messages.Writer.TryWrite(message);
        };

        try
        {
            await secured.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = new Uri(application.Urls.Single()).Port, Secured = true, CancellationToken = Cancelled });
            var socket = await accepted.Task.WaitAsync(Patience, Cancelled);
            var buffer = new byte[16];

            await secured.Send(new TransportMessage("hello"u8.ToArray(), false));
            var received = await socket.ReceiveAsync(buffer, Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal((WebSocketMessageType.Binary, true, "hello"), (received.MessageType, received.EndOfMessage, Encoding.UTF8.GetString(buffer, 0, received.Count)));
            await socket.SendAsync("again"u8.ToArray(), WebSocketMessageType.Binary, true, Cancelled);
            var heard = await Next(messages);

            Assert.Equal("again", Encoding.UTF8.GetString(heard.Bytes.Span));
            Assert.False(heard.IsText);
            Assert.True(secured.IsSecure);

            var closing = secured.CloseConnection();

            Assert.Equal(WebSocketMessageType.Close, (await socket.ReceiveAsync(buffer, Cancelled).WaitAsync(Patience, Cancelled)).MessageType);
            await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", Cancelled);
            await closing.WaitAsync(Patience, Cancelled);
        }
        finally
        {
            released.TrySetResult();
        }
    }

    [Fact]
    public async Task Brackets_an_IPv6_literal_host()
    {
        using var observed = new ObservedRequests(true);

        foreach (var host in new[] { "::1", "[::1]", "127.0.0.1", "example.test" })
        {
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = observed });

            await Assert.ThrowsAsync<WebSocketException>(() =>
            {
                return client.Connect(new WebSocketTransportClientConnectOptions { Host = host, Port = 8_080, CancellationToken = Cancelled });
            });
        }

        Assert.Equal(
            ["ws://[::1]:8080/", "ws://[::1]:8080/", "ws://127.0.0.1:8080/", "ws://example.test:8080/"],
            observed.Uris.Select((uri) =>
            {
                Assert.True(uri.Scheme is "http" or "ws");

                return $"ws://{uri.Authority}{uri.PathAndQuery}";
            }));

        foreach (var host in new[] { "127.0.0.1", "localhost" })
        {
            await using var client = new WebSocketTransportClient();

            await client.Connect(new WebSocketTransportClientConnectOptions { Host = host, Port = _port, CancellationToken = Cancelled });
            Assert.Equal(ReadyState.Open, client.ReadyState);
        }

        if (!Socket.OSSupportsIPv6)
        {
            return;
        }

        await using var server = new WebSocketTransportServer();
        var port = (await server.Start(new TransportServerStartOptions { Address = "::1", FindOpenPort = true, CancellationToken = Cancelled })).Port;

        foreach (var host in new[] { "::1", "[::1]" })
        {
            await using var client = new WebSocketTransportClient();

            await client.Connect(new WebSocketTransportClientConnectOptions { Host = host, Port = port, CancellationToken = Cancelled });

            Assert.Equal(ReadyState.Open, client.ReadyState);
        }
    }

    [Fact]
    public async Task Its_own_close_or_dispose_raises_a_clean_close_not_quick_on_both_ends()
    {
        await using var defaulted = new WebSocketTransportClient();
        await using var disposed = new WebSocketTransportClient();

        foreach (var (client, end) in new (WebSocketTransportClient, Func<Task>)[]
        {
            (_client, () =>
            {
                return _client.CloseConnection();
            }),
            // options given and left at their defaults close as none given
            (defaulted, () =>
            {
                return defaulted.CloseConnection(new TransportClientDisconnectOptions());
            }),
            (disposed, () =>
            {
                return disposed.DisposeAsync().AsTask();
            }),
        })
        {
            var closes = ClosesOf(client);

            await client.Connect(Target with { CancellationToken = Cancelled });

            var connectionHandle = await Next(_connections);

            await end().WaitAsync(Patience, Cancelled);

            Assert.Equal((true, false), await Next(closes));
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            Assert.Equal((true, connectionHandle), await Next(_closes));
        }
    }

    [Fact]
    public async Task Says_a_close_the_server_made_was_neither_clean_nor_quick_and_refuses_a_send_after_it()
    {
        var closes = ClosesOf(_client);

        await _client.Connect(Target with { CancellationToken = Cancelled });

        var connectionHandle = await Next(_connections);

        // closed with 1000, by the server: not this side's close
        await _server.CloseConnection(connectionHandle).WaitAsync(Patience, Cancelled);
        Assert.Equal((false, false), await Next(closes));
        Assert.Equal(ReadyState.Closed, _client.ReadyState);
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return _client.Send(new TransportMessage(new byte[] { 1 }, false));
        });
    }

    // debugging 9.7
    [Fact]
    public async Task Refuses_a_send_by_its_ready_state_before_the_open_and_as_a_disconnection_after_it_in_each_state_it_holds()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient();
        var target = new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled };
        var refusals = new List<string>();

        // never connected
        refusals.Add(await SendRefusals.Of(client));

        // connecting, its handshake unanswered
        var connecting = client.Connect(target);
        var (peer, head) = await listener.Next();

        refusals.Add(await SendRefusals.Of(client));

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            // open, the send going
            refusals.Add(await SendRefusals.Of(client));

            // closing, its close unanswered while the server's end reads nothing
            var closing = client.CloseConnection();

            refusals.Add(await SendRefusals.Of(client));

            // then answered: what was sent read, then the close
            WebSocketReceiveResult received;

            do
            {
                received = await server.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled);
            }
            while (received.MessageType != WebSocketMessageType.Close);

            await server.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled);
            await closing.WaitAsync(Patience, Cancelled);
        }

        // closed by its own close
        refusals.Add(await SendRefusals.Of(client));

        // reconnecting, its handshake unanswered, then ended by its token
        using var ending = new CancellationTokenSource();
        var reconnecting = client.Reconnect(new TransportClientReconnectOptions { CancellationToken = ending.Token });
        var (unanswered, _) = await listener.Next();

        using (unanswered)
        {
            refusals.Add(await SendRefusals.Of(client));
            await ending.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return reconnecting.WaitAsync(Patience, Cancelled);
            });

            // ! the client lets go of it first: closed under a request being cancelled, it is dialed
            // again by the platform, and the listener's next connection is one that never speaks
            Assert.True(await IsClosed(unanswered));
        }

        // closed by a connect that started and failed: its server refusing it
        await ConnectRefused(client, listener);
        refusals.Add(await SendRefusals.Of(client));

        // * each dispose on a client of its own, a dispose being final: read as it settles, with
        // nothing awaited between, it leaves the client closed whatever its state (spec 15.15)
        foreach (var state in new[] { "never connected", "connecting", "reconnecting" })
        {
            using var held = new Listener(IPAddress.Loopback);
            await using var disposed = new WebSocketTransportClient(new WebSocketTransportClientOptions { CloseTimeout = TimeSpan.FromMilliseconds(200) });
            var heldTarget = target with { Port = held.Port };
            var peers = new List<IDisposable>();
            var closes = 0;
            var interrupted = Task.CompletedTask;

            if (state == "connecting")
            {
                // its handshake unanswered
                interrupted = disposed.Connect(heldTarget);
                peers.Add((await held.Next()).Peer);
            }
            else if (state == "reconnecting")
            {
                // its attempt's handshake unanswered
                var opening = disposed.Connect(heldTarget);
                var (openedPeer, openedHead) = await held.Next();

                peers.Add(openedPeer);
                peers.Add(await Listener.Answer(openedPeer, openedHead));
                await opening.WaitAsync(Patience, Cancelled);
                interrupted = disposed.Reconnect();
                peers.Add((await held.Next()).Peer);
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
                Assert.Equal("the transport client was disposed as it connected", (await Assert.ThrowsAsync<WebSocketException>(() =>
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

            foreach (var opened in peers)
            {
                opened.Dispose();
            }
        }

        // * a dispose during a close still waiting on its server cuts it short: its close told once,
        // as it asked, before the dispose settles, and the server's late close tells nothing. A
        // quick close, a send made before it and disposed at once, has told its own close already
        var closeTimeout = TimeSpan.FromMilliseconds(200);

        foreach (var isQuick in new[] { false, true })
        {
            using var held = new Listener(IPAddress.Loopback);
            await using var disposed = new WebSocketTransportClient(new WebSocketTransportClientOptions { CloseTimeout = closeTimeout });
            var closes = new ConcurrentQueue<(bool IsClean, bool IsQuick)>();
            var errors = new ConcurrentQueue<Exception>();
            var opening = disposed.Connect(target with { Port = held.Port });
            var (heldPeer, heldHead) = await held.Next();

            using var owned = heldPeer;
            using var server = await Listener.Answer(heldPeer, heldHead);

            await opening.WaitAsync(Patience, Cancelled);

            // a quick one's send, which holds nothing: a WebSocket send waits on no answer
            if (isQuick)
            {
                await disposed.Send(new TransportMessage(new byte[] { 0xa1 }, false)).WaitAsync(Patience, Cancelled);
            }

            disposed.Close += (isClean, isQuickClose) =>
            {
                closes.Enqueue((isClean, isQuickClose));
            };
            disposed.Error += (reason) =>
            {
                errors.Enqueue(reason);
            };

            // the server leaves its close unanswered, and a quick one is disposed at once
            var disconnecting = disposed.CloseConnection(new TransportClientDisconnectOptions { IsQuick = isQuick });

            await disposed.DisposeAsync();

            var settled = (State: disposed.ReadyState, Closes: closes.ToArray(), Errors: errors.Count);

            Assert.Equal((isQuick, ReadyState.Closed, 0), (isQuick, settled.State, settled.Errors));
            Assert.Equal([(true, isQuick)], settled.Closes);

            // the close cut short settles
            await disconnecting.WaitAsync(Patience, Cancelled);
            refusals.Add(await SendRefusals.Of(disposed));

            // the server's close, late, then past the released socket's close timeout and a second
            try
            {
                await server.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled);
            }
            catch (Exception reason) when (reason is WebSocketException or IOException)
            {
                // the socket dropped already: the late close cannot go out
            }

            await Task.Delay(closeTimeout + TimeSpan.FromSeconds(1), Cancelled);

            Assert.Equal((isQuick, ReadyState.Closed, 0), (isQuick, disposed.ReadyState, errors.Count));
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
            ],
            refusals);
    }

    // a context that holds the first continuation posted to it, the one of a connect whose socket
    // opened, for the test to run; each later one runs on the pool
    private sealed class HeldOpen : SynchronizationContext
    {
        public TaskCompletionSource<Action> Posted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override void Post(SendOrPostCallback d, object? state)
        {
            if (!Posted.TrySetResult(() =>
            {
                d(state);
            }))
            {
                ThreadPool.QueueUserWorkItem((_) =>
                {
                    d(state);
                });
            }
        }
    }

    // a connect started under a context that holds its end once its socket opened
    private static (Task Connecting, HeldOpen Held) ConnectHeld(WebSocketTransportClient client, WebSocketTransportClientConnectOptions target)
    {
        var held = new HeldOpen();
        var previous = SynchronizationContext.Current;

        SynchronizationContext.SetSynchronizationContext(held);

        try
        {
            return (client.Connect(target), held);
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(previous);
        }
    }

    // spec 15.15
    [Fact]
    public async Task A_dispose_between_the_open_and_the_end_of_connect_is_not_undone()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient();
        var closes = ClosesOf(client);
        var target = new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled };
        var (connecting, held) = ConnectHeld(client, target);
        var (peer, head) = await listener.Next();

        using (peer)
        using (await Listener.Answer(peer, head))
        {
            // its socket open, the end of its connect held
            var resume = await held.Posted.Task.WaitAsync(Patience, Cancelled);

            // * the internal drop, which TypeScript's dispose symbol and Rust's drop reach
            client.Drop();
            resume();

            var failure = await Assert.ThrowsAsync<WebSocketException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });

            // the guard's own, where the handshake's end wraps its reason
            Assert.Equal(("the transport client was disposed as it connected", null), (failure.Message, failure.InnerException));
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            Assert.True(await IsClosed(peer));
            Assert.False(closes.Reader.TryRead(out _));
        }

        // a connect after it, its server gone before its end ran
        var (again, heldAgain) = ConnectHeld(client, target);
        var (next, nextHead) = await listener.Next();

        using (next)
        using (await Listener.Answer(next, nextHead))
        {
            var resumeAgain = await heldAgain.Posted.Task.WaitAsync(Patience, Cancelled);

            next.Dispose();
            resumeAgain();
        }

        // * it opened all the same (RFC 6455 §4.1): its connect resolves, its client closed
        await again.WaitAsync(Patience, Cancelled);
        // the close of a connection that did open, once
        Assert.Equal((false, false), await Next(closes));
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.False(closes.Reader.TryRead(out _));
    }

    // spec 15.15; RFC 6455 §4.1: a WebSocket opens with its 101, whatever its server wrote after it
    [Fact]
    public async Task Opens_on_a_101_written_together_with_a_close_hears_what_came_before_it_once_open_and_tells_one_close()
    {
        // unmasked, as a server sends them
        byte[] message = [0x82, 0x01, 0x2A];
        byte[] close = [0x88, 0x02, 0x03, 0xE8];

        foreach (var frames in new byte[][] { close, [.. message, .. close] })
        {
            using var listener = new Listener(IPAddress.Loopback);
            await using var client = new WebSocketTransportClient();
            var (told, closed) = EndOf(client);

            client.Message += (heard) =>
            {
                lock (told)
                {
                    told.Add((Convert.ToHexString(heard.Bytes.Span), client.ReadyState));
                }
            };

            var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
            var (peer, head) = await listener.Next();

            using (peer)
            {
                // the 101 and its frames in one write, which the client reads in one read
                byte[] written = [.. Encoding.ASCII.GetBytes($"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {Listener.AcceptOf(head)}\r\n\r\n"), .. frames];

                await peer.GetStream().WriteAsync(written, Cancelled);
                await connecting.WaitAsync(Patience, Cancelled);

                // its close answered, the server ends its socket
                Assert.Equal(1000, await CloseCodeOf(peer.GetStream()));
                peer.Client.Shutdown(SocketShutdown.Send);
                await closed.WaitAsync(Patience, Cancelled);
            }

            // * what came before the close, heard open, then one unclean close
            object[] expected = frames.Length == close.Length ? [(false, false)] : [("2A", ReadyState.Open), (false, false)];

            Assert.Equal(expected, Described(told));
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
    }

    [Fact]
    public async Task Refuses_a_close_before_it_connects_and_once_closed()
    {
        Assert.Equal(ReadyState.Uninitialized, (await Assert.ThrowsAsync<ReadyStateException>(() =>
        {
            return _client.CloseConnection();
        })).Got);

        await _client.Connect(Target with { CancellationToken = Cancelled });
        await _client.CloseConnection().WaitAsync(Patience, Cancelled);

        var refused = await Assert.ThrowsAsync<ReadyStateException>(() =>
        {
            return _client.CloseConnection();
        });

        Assert.Equal((ReadyState.Closed, "the transport client is closed, not open"), (refused.Got, refused.Message));
    }

    [Fact]
    public async Task Says_a_quick_close_was_quick_and_settles_it_without_waiting_on_the_server()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var closes = ClosesOf(_client);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            // the server's end has read nothing yet: a close that waited for its answer would wait
            // out its close timeout, 5 s
            var again = new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled };
            Task? reconnecting = null;

            // a listener of its close connects again, and keeps that connect
            _client.Close += (_, _) =>
            {
                reconnecting ??= _client.Connect(again);
            };

            await _client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true }).WaitAsync(TimeSpan.FromSeconds(2), Cancelled);

            // * its close told last: what its listener started is not undone, and a second connect
            // is refused by it
            Assert.True(_client.ReadyState is ReadyState.Connecting or ReadyState.Open, $"{_client.ReadyState}");
            var refused = (await Assert.ThrowsAsync<InvalidOperationException>(() =>
            {
                return _client.Connect(again);
            })).Message;

            Assert.True(refused is "the transport client is already connecting" or "the transport client is already open", refused);
            Assert.Equal((true, true), await Next(closes));
            Assert.NotNull(reconnecting);

            // one socket more, which opens
            var (next, nextHead) = await listener.Next();

            using var nextPeer = next;
            using var nextServer = await Listener.Answer(next, nextHead);

            await reconnecting.WaitAsync(Patience, Cancelled);
            Assert.False(listener.IsPending);

            // its close went out all the same, going away, which a server does not call clean
            var received = await server.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal(WebSocketMessageType.Close, received.MessageType);
            Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, received.CloseStatus);
        }
    }

    // spec 15.15
    [Fact]
    public async Task A_dispose_during_a_close_settles_it_its_close_told_once_a_second_close_refused_meanwhile_and_a_connect_after_it_refused()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var closeTimeout = TimeSpan.FromMilliseconds(200);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { CloseTimeout = closeTimeout });
        var closes = ClosesOf(client);
        var target = new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled };
        var connecting = client.Connect(target);
        var (peer, head) = await listener.Next();

        // * a server that reads nothing, so it never answers the close
        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            var disconnecting = client.CloseConnection();

            Assert.Equal(ReadyState.Closing, (await Assert.ThrowsAsync<ReadyStateException>(() =>
            {
                return client.CloseConnection();
            })).Got);

            var disposing = client.DisposeAsync().AsTask();

            await disconnecting.WaitAsync(Patience, Cancelled);
            await disposing.WaitAsync(Patience, Cancelled);

            // past its close timeout, and 1 s: cut short by the dispose, which tells its close once
            await Task.Delay(closeTimeout + TimeSpan.FromSeconds(1), Cancelled);

            Assert.Equal((1, ReadyState.Closed), (closes.Reader.Count, client.ReadyState));
            Assert.Equal((true, false), await Next(closes));
        }

        Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return client.Connect(target);
        })).Message);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
    }

    [Fact]
    public async Task A_second_disconnect_rejected_leaves_the_first_for_a_drop_to_settle_with_no_close()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var closes = ClosesOf(_client);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            // the server's end reads nothing, so it never answers the close
            var first = _client.CloseConnection();

            Assert.Equal(ReadyState.Closing, (await Assert.ThrowsAsync<ReadyStateException>(() =>
            {
                return _client.CloseConnection();
            })).Got);

            // * the internal drop, which TypeScript's dispose symbol and Rust's drop reach
            _client.Drop();

            // well within the close timeout, 5 s, which only a close nothing settled waits out
            await first.WaitAsync(TimeSpan.FromSeconds(2), Cancelled);

            Assert.Equal(ReadyState.Closed, _client.ReadyState);
            // dropped without a handshake: a drop tells no close, and a dispose tells it
            Assert.True(closes.Reader.Count == 0);
        }

        // a connect after it opens again
        await _client.Connect(Target with { CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        Assert.Equal(ReadyState.Open, _client.ReadyState);
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_a_replacement_its_close_listener_asks_for_before_dispose_completes()
    {
        var closes = new List<(bool WasClean, bool WasQuick)>();
        var errors = new List<Exception>();
        Task<Exception?>? replacement = null;

        _client.Close += (clean, quick) =>
        {
            closes.Add((clean, quick));
            replacement = Record.ExceptionAsync(() => { return _client.Connect(Target with { CancellationToken = Cancelled }); }).AsTask();
        };
        _client.Error += errors.Add;
        await _client.Connect(Target with { CancellationToken = Cancelled });
        await _client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Closed, _client.ReadyState);
        Assert.NotNull(replacement);
        var failure = await replacement.WaitAsync(Patience, Cancelled);

        // * its dispose final: the replacement refused before anything moves
        Assert.Equal("the transport client is disposed", Assert.IsType<ObjectDisposedException>(failure).Message);
        Assert.Equal(ReadyState.Closed, _client.ReadyState);
        Assert.Equal([(true, false)], closes);
        Assert.Empty(errors);
    }

    [Fact]
    public async Task A_dispose_on_a_client_never_connected_leaves_it_closed_refusing_a_send_and_a_connect()
    {
        await _client.DisposeAsync();

        Assert.Equal(ReadyState.Closed, _client.ReadyState);
        Assert.Equal("the transport client is closed, not open", (await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return _client.Send(new TransportMessage(new byte[] { 1 }, false));
        })).Message);
        Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return _client.Connect(Target with { CancellationToken = Cancelled });
        })).Message);
    }

    // spec 15.15
    [Fact]
    public async Task A_dispose_on_an_open_client_leaves_it_closed_refusing_a_send_and_a_connect()
    {
        await _client.Connect(Target with { CancellationToken = Cancelled });
        await _client.DisposeAsync();

        Assert.Equal(ReadyState.Closed, _client.ReadyState);
        Assert.Equal("the transport client is closed, not open", (await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return _client.Send(new TransportMessage(new byte[] { 1 }, false));
        })).Message);
        Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return _client.Connect(Target with { CancellationToken = Cancelled });
        })).Message);
        Assert.Equal(ReadyState.Closed, _client.ReadyState);
    }

    // spec 15.15
    [Fact]
    public async Task A_dispose_disconnects_an_open_client_and_leaves_one_never_opened_closed()
    {
        var closes = ClosesOf(_client);

        await _client.Connect(Target with { CancellationToken = Cancelled });

        var handle = await Next(_connections);

        await _client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

        // * closed cleanly, told at each end
        Assert.Equal(ReadyState.Closed, _client.ReadyState);
        Assert.Equal((true, false), await Next(closes));
        Assert.Equal((true, handle), await Next(_closes));

        // never opened: dropped, nothing told
        await using var never = new WebSocketTransportClient();
        var neverCloses = ClosesOf(never);

        await never.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

        Assert.Equal((ReadyState.Closed, 0), (never.ReadyState, neverCloses.Reader.Count));
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_a_connect_or_a_reconnect_once_disposed_its_state_kept_no_reconnect_told()
    {
        var timed = Target with { Timeout = TimeSpan.FromMilliseconds(100), CancellationToken = Cancelled };
        var reconnects = 0;

        ((IRouterClientTransport)_client).Reconnect += () =>
        {
            Interlocked.Increment(ref reconnects);
        };
        await _client.Connect(timed);
        await Next(_connections);
        await _client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

        // * refused ahead of what else it would refuse: a timeout out of bounds
        Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return _client.Connect(timed with { Timeout = TimeSpan.Zero });
        })).Message);
        Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return _client.Connect(timed);
        })).Message);
        Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return _client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), CancellationToken = Cancelled });
        })).Message);

        // past a reconnection's first attempt, made at once, its connect's timeout, and 1 s, Kestrel's
        // heartbeat
        await Task.Delay(TimeSpan.FromMilliseconds(100 + 1_000 + 1), Cancelled);

        Assert.Equal((0, 0, ReadyState.Closed), (Volatile.Read(ref reconnects), _connections.Reader.Count, _client.ReadyState));

        // never connected: refused as disposed, not as never connected, closed still
        await using var never = new WebSocketTransportClient();

        await never.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

        Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return never.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), CancellationToken = Cancelled });
        })).Message);
        await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return never.Connect(timed);
        });
        Assert.Equal((ReadyState.Closed, 0), (never.ReadyState, _connections.Reader.Count));
    }

    // spec 15.15
    [Fact]
    public async Task A_dispose_cancels_a_reconnection_under_way_which_reopens_no_connection()
    {
        // * a server that refuses each upgrade. A port not listening would not do: on Windows a
        // connect given up by its timeout goes on in the platform's handler, and reaches the port
        // once it listens
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient();
        var target = new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Timeout = TimeSpan.FromMilliseconds(100), CancellationToken = Cancelled };
        var waits = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var connecting = client.Connect(target);

        await Listener.Refuse((await listener.Next()).Peer, 503);
        await Assert.ThrowsAsync<WebSocketException>(() =>
        {
            return connecting.WaitAsync(Patience, Cancelled);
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

        // its first attempt refused
        await Listener.Refuse((await listener.Next()).Peer, 503);

        // * the dispose between two attempts, once the wait has begun
        Assert.Equal(1, await waits.Task.WaitAsync(Patience, Cancelled));
        await client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);

        // past the attempts left, each its delay and its connect's timeout, and 1 s
        await Task.Delay(TimeSpan.FromMilliseconds(1_500), Cancelled);

        var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(TransportReconnection.Cancelled, cancelled.Message);
        Assert.Equal(ReadyState.Closed, client.ReadyState);

        // no connection came to it after the attempt it refused
        Assert.False(listener.IsPending);
    }

    // spec 15.15
    [Fact]
    public async Task A_later_dispose_settles_with_the_first_telling_no_second_close()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var closeTimeout = TimeSpan.FromMilliseconds(200);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { CloseTimeout = closeTimeout });
        var closes = ClosesOf(client);
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        // * a server that reads nothing, so it holds its Close
        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            // the second made while the first's clean close waits on its server
            var first = client.DisposeAsync().AsTask();
            var second = client.DisposeAsync().AsTask();

            Assert.Same(first, second);
            await first.WaitAsync(Patience, Cancelled);

            // past its close timeout, and 1 s, a socket's granularity
            await Task.Delay(closeTimeout + TimeSpan.FromSeconds(1), Cancelled);

            Assert.Equal(1, closes.Reader.Count);

            // a third, after both, settles with them
            Assert.True(client.DisposeAsync().AsTask().IsCompletedSuccessfully);
            Assert.Equal((ReadyState.Closed, 1), (client.ReadyState, closes.Reader.Count));
        }
    }

    [Fact]
    public async Task Writes_the_credential_it_is_given_on_its_upgrade_and_carries_those_bytes_alone()
    {
        using var listener = new Listener(IPAddress.Loopback);
        Assert.False(_client.Carries(Bearer));
        var upgrades = new List<string[]>();
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Credential = Bearer, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();
        upgrades.Add([.. AuthorizationsOf(head)]);

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            // its Authorization, one line, as given
            Assert.Equal([Bearer], AuthorizationsOf(head));

            // those bytes alone, none a byte off, longer or shorter, nor trimmed of what a field
            // cannot hold
            Assert.True(_client.Carries(Bearer));
            Assert.All(new[] { "Bearer mF_9.B5f-4.1JqN", $"{Bearer}x", Bearer[..^1], $" {Bearer}", "", "Bearer mF_9.B5f-4.1Jq?" }, (other) =>
            {
                Assert.False(_client.Carries(other), other);
            });

            // the envelope alone goes: a credential a message is given is not sent beside it
            await _client.Send(new TransportMessage("hello"u8.ToArray(), false) { Credential = Bearer }).WaitAsync(Patience, Cancelled);

            var buffer = new byte[16];
            var received = await server.ReceiveAsync(buffer, Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal((WebSocketMessageType.Binary, "hello"), (received.MessageType, Encoding.ASCII.GetString(buffer, 0, received.Count)));
            await _client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
        }

        // none once its connection is gone, and none on an upgrade given none, an empty one among them
        Assert.False(_client.Carries(Bearer));

        var reconnecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (reopened, reopenedHead) = await listener.Next();
        using (reopened)
        using (await Listener.Answer(reopened, reopenedHead))
        {
            await reconnecting.WaitAsync(Patience, Cancelled);
            upgrades.Add([.. AuthorizationsOf(reopenedHead)]);
            Assert.Empty(AuthorizationsOf(reopenedHead));
            Assert.False(_client.Carries(""));
            Assert.False(_client.Carries(Bearer));
            await _client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
        }

        foreach (var given in new[] { null, "" })
        {
            await using var client = new WebSocketTransportClient();
            var bare = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Credential = given, CancellationToken = Cancelled });
            var (other, otherHead) = await listener.Next();
            upgrades.Add([.. AuthorizationsOf(otherHead)]);

            using (other)
            using (await Listener.Answer(other, otherHead))
            {
                await bare.WaitAsync(Patience, Cancelled);
                Assert.Empty(AuthorizationsOf(otherHead));
                Assert.False(client.Carries(""));
                Assert.False(client.Carries(Bearer));
            }
        }
        Assert.Equal(new string[][] { [Bearer], [], [], [] }, upgrades);
    }

    [Fact]
    public async Task Binds_a_connects_credential_from_configuration()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Bead:Host"] = Host,
                ["Bead:Port"] = listener.Port.ToString(CultureInfo.InvariantCulture),
                ["Bead:Credential"] = Bearer,
            })
            .Build();
        var bound = configuration.GetSection("Bead").Get<WebSocketTransportClientConnectOptions>();

        Assert.NotNull(bound);

        var connecting = _client.Connect(bound with { CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
            Assert.Equal([Bearer], AuthorizationsOf(head));
            Assert.True(_client.Carries(Bearer));
            await _client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
        }
    }

    // spec 15.2, 15.15
    [Fact]
    public async Task Calls_its_credential_provider_at_each_attempt_a_reconnection_s_included_and_carries_the_bytes_it_handed()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var tokens = new List<CancellationToken>();
        var handed = 0;
        await using var client = new WebSocketTransportClient();
        var target = new WebSocketTransportClientConnectOptions
        {
            Host = Host,
            Port = listener.Port,
            Credential = new((token) =>
            {
                tokens.Add(token);
                handed += 1;

                // * its second call throws: that attempt fails, its throw the cause, and the next calls it again
                return handed == 2 ? throw new InvalidOperationException("the token store is away") : ValueTask.FromResult($"Bearer token-{handed}");
            }),
        };
        var connecting = client.Connect(target with { CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
            Assert.Equal(["Bearer token-1"], AuthorizationsOf(head));
            Assert.Equal((true, 1), (client.Carries("Bearer token-1"), handed));

            var reconnecting = client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), MaximumAttempts = 2 });
            var (again, againHead) = await listener.Next();

            using (again)
            using (await Listener.Answer(again, againHead))
            {
                await reconnecting.WaitAsync(Patience, Cancelled);

                // the failed attempt went nowhere: the next one carries what the provider handed it
                Assert.Equal(["Bearer token-3"], AuthorizationsOf(againHead));
                Assert.Equal((false, true, 3), (client.Carries("Bearer token-1"), client.Carries("Bearer token-3"), handed));
                // each told when its attempt is over
                Assert.All(tokens, (token) =>
                {
                    Assert.True(token.IsCancellationRequested);
                });
                Assert.Equal(3, tokens.Count);
                await client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
            }
        }

        // a provider's throw fails the connect, its cause
        await using var failing = new WebSocketTransportClient();
        var away = new InvalidOperationException("the token store is away");
        var thrown = await Assert.ThrowsAsync<WebSocketException>(() =>
        {
            return failing.Connect(
                target with
                {
                    Credential = new((_) =>
                    {
                        throw away;
                    }),
                    CancellationToken = Cancelled,
                });
        });

        Assert.Equal(("the credential provider failed", away, ReadyState.Closed), (thrown.Message, thrown.InnerException, failing.ReadyState));
        Assert.False(listener.IsPending);
    }

    [Fact]
    public async Task Refuses_a_credential_that_is_no_field_value_a_space_or_a_tab_first_or_last_among_them_or_over_a_URL_in_the_clear_off_the_loopback_before_its_upgrade_goes()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var target = new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port };

        foreach (var credential in new[] { $" {Bearer}", $"{Bearer} ", $"\t{Bearer}", $"{Bearer}\t", "Bearer a\r\nb", "Bearer é", "Bearer \0" })
        {
            Assert.Equal(
                "a credential holds visible ASCII, spaces and tabs alone, none first or last (Parameter 'credential')",
                (await Assert.ThrowsAsync<ArgumentException>(() =>
                {
                    return _client.Connect(target with { Credential = credential, CancellationToken = Cancelled });
                })).Message);
        }

        // the upgrade itself would carry it in the clear, a provider's alike, which is never called
        var called = 0;

        var provider = (CancellationToken _) =>
        {
            called += 1;

            return ValueTask.FromResult(Bearer);
        };

        foreach (var faraway in new[] { target with { Host = "192.0.2.1", Credential = Bearer }, target with { Host = "example.com", Credential = new(provider) } })
        {
            Assert.Equal(
                "a credential never crosses off the machine in the clear: connect over wss, or to a host on the loopback (Parameter 'options')",
                (await Assert.ThrowsAsync<ArgumentException>(() =>
                {
                    return _client.Connect(faraway with { CancellationToken = Cancelled });
                })).Message);
        }

        // nothing moved: no state, no target a reconnection replays, no upgrade sent
        Assert.Equal(0, called);
        Assert.Equal(ReadyState.Uninitialized, _client.ReadyState);
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return _client.Reconnect();
        });
        Assert.False(listener.IsPending);

        // a provider that gives none against its type, refused too: it never connects as nobody
        await using var unprovided = new WebSocketTransportClient();

        Assert.Equal(
            "a credential holds visible ASCII, spaces and tabs alone, none first or last (Parameter 'credential')",
            (await Assert.ThrowsAsync<ArgumentException>(() =>
            {
                return unprovided.Connect(
                    target with
                    {
                        Credential = new((_) =>
                        {
                            return ValueTask.FromResult<string>(null!);
                        }),
                        CancellationToken = Cancelled,
                    });
            })).Message);
        Assert.False(listener.IsPending);

        // a provider's value, held alike once handed: the connect fails, and a reconnection does not
        // try again what no attempt would mend
        await using var client = new WebSocketTransportClient();
        var handed = Bearer;
        var connecting = client.Connect(
            target with
            {
                Credential = new((_) =>
                {
                    called += 1;

                    return ValueTask.FromResult(handed);
                }),
                CancellationToken = Cancelled,
            });
        var (peer, head) = await listener.Next();

        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
            handed = $"{Bearer} ";

            await Assert.ThrowsAsync<ArgumentException>(() =>
            {
                return client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), MaximumAttempts = 3 }).WaitAsync(Patience, Cancelled);
            });
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            Assert.Equal(2, called);
            Assert.Contains($"Authorization: {Bearer}\r\n", Encoding.ASCII.GetString(head), StringComparison.OrdinalIgnoreCase);
        }

        Assert.False(listener.IsPending);
    }

    // spec 15.15
    [Fact]
    public async Task Opens_no_connection_when_its_credential_provider_settles_after_cancellation()
    {
        var entered = new TaskCompletionSource<CancellationToken>(TaskCreationOptions.RunContinuationsAsynchronously);
        var answer = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var errors = new List<Exception>();
        var closes = ClosesOf(_client);
        var opened = 0;

        _client.Error += errors.Add;
        _client.Opened += () =>
        {
            opened += 1;
        };

        var connecting = _client.Connect(Target with
        {
            Credential = new((token) =>
            {
                entered.TrySetResult(token);

                return new ValueTask<string>(answer.Task);
            }),
            CancellationToken = cancelling.Token,
        });
        var providerToken = await entered.Task.WaitAsync(Patience, Cancelled);

        try
        {
            await cancelling.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => { return connecting.WaitAsync(Patience, Cancelled); });
            Assert.True(providerToken.IsCancellationRequested);
        }
        finally
        {
            answer.TrySetResult(Bearer);
        }
        Assert.Equal(ReadyState.Closed, _client.ReadyState);
        Assert.False(_client.Carries(Bearer));
        Assert.Equal(0, opened);
        Assert.Empty(_server.ConnectionHandles);
        Assert.Equal(0, _connections.Reader.Count);
        Assert.Equal(0, closes.Reader.Count);
        Assert.Empty(errors);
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
                        return new WebSocketTransportClient(new WebSocketTransportClientOptions { MaximumMessageBytes = maximumMessageBytes });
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
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { MaximumMessageBytes = maximumMessageBytes });

            Assert.Equal(maximumMessageBytes, client.MaximumMessageBytes);
        }
    }

    [Fact]
    public async Task Closes_with_1009_a_message_past_an_envelope_s_limit_16778240_bytes_when_told_no_bound()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var messages = Channel.CreateUnbounded<TransportMessage>();
        var closes = ClosesOf(_client);

        _client.Message += (message) =>
        {
            messages.Writer.TryWrite(message);
        };

        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            // an envelope's limit is taken whole, one byte more closes
            await server.SendAsync(new byte[EnvelopeLimit], WebSocketMessageType.Binary, true, Cancelled);

            Assert.Equal(EnvelopeLimit, (await Next(messages)).Bytes.Length);

            var sending = server.SendAsync(new byte[EnvelopeLimit + 1], WebSocketMessageType.Binary, true, Cancelled);
            var received = await server.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal((WebSocketMessageType.Close, WebSocketCloseStatus.MessageTooBig), (received.MessageType, received.CloseStatus));

            // what is left of the message goes, or fails as the socket goes: either way it is heard no more
            server.Abort();
            await Task.WhenAny(sending).WaitAsync(Patience, Cancelled);
            await Next(closes);

            Assert.True(messages.Reader.Count == 0);
            Assert.Equal(ReadyState.Closed, _client.ReadyState);
        }
    }

    [Fact]
    public async Task Tells_a_server_that_drops_without_its_closing_handshake_by_a_FIN_or_a_reset_by_its_unclean_close_alone_no_error()
    {
        using var listener = new Listener(IPAddress.Loopback);

        foreach (var isReset in new[] { false, true })
        {
            await using var client = new WebSocketTransportClient();
            var (told, closed) = EndOf(client);
            var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
            var (peer, head) = await listener.Next();

            using (peer)
            {
                await Listener.Upgrade(peer, head);
                await connecting.WaitAsync(Patience, Cancelled);

                if (isReset)
                {
                    // a linger of 0: its close an abort, a reset sent rather than a FIN (RFC 9293 §3.10.5)
                    peer.Client.LingerState = new LingerOption(true, 0);
                    peer.Client.Close();
                }
                else
                {
                    peer.Client.Shutdown(SocketShutdown.Send);
                }

                await closed.WaitAsync(Patience, Cancelled);

                Assert.Equal(new object[] { (false, false) }, Described(told));
            }
        }
    }

    // spec 15.3 and 15.12: a paused connection reads nothing of its socket, whose end it meets at
    // once all the same
    [Fact]
    public async Task Tells_its_close_at_once_when_its_server_ends_the_connection_while_it_is_paused_by_a_FIN_or_a_reset()
    {
        using var listener = new Listener(IPAddress.Loopback);

        foreach (var isReset in new[] { false, true })
        {
            // * no heartbeat, never resumed: its socket's end alone tells its close
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Heartbeat = Timeout.InfiniteTimeSpan });
            var (told, closed) = EndOf(client);
            var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
            var (peer, head) = await listener.Next();

            using (peer)
            {
                await Listener.Upgrade(peer, head);
                await connecting.WaitAsync(Patience, Cancelled);
                client.Pause();
                await Task.Delay(50, Cancelled);

                if (isReset)
                {
                    // a linger of 0: its close an abort, a reset sent rather than a FIN (RFC 9293 §3.10.5)
                    peer.Client.LingerState = new LingerOption(true, 0);
                    peer.Client.Close();
                }
                else
                {
                    peer.Client.Shutdown(SocketShutdown.Send);
                }

                await closed.WaitAsync(Patience, Cancelled);

                Assert.Equal(new object[] { (false, false) }, Described(told));
                Assert.Equal(ReadyState.Closed, client.ReadyState);
            }
        }
    }

    [Fact]
    public async Task Tells_a_protocol_error_on_its_connection_once_then_its_unclean_close()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var (told, closed) = EndOf(_client);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);
            await peer.GetStream().WriteAsync(ReservedFrame, Cancelled);
            await peer.GetStream().WriteAsync(ReservedFrame, Cancelled);
            await closed.WaitAsync(Patience, Cancelled);

            Assert.Collection(
                Described(told, false),
                (error) =>
                {
                    Assert.Equal(WebSocketError.Faulted, Assert.IsType<WebSocketException>(error).WebSocketErrorCode);
                },
                (close) =>
                {
                    Assert.Equal((false, false), close);
                });
            Assert.Equal(ReadyState.Closed, _client.ReadyState);
        }
    }

    // RFC 6455 §8.1: .NET fails a text message that is no UTF-8 with 1007, and a close whose reason
    // is no UTF-8 with 1002, where `ws` and the Rust side send 1007; rows of docs/support.md
    [Fact]
    public async Task Closes_with_1007_a_text_message_from_its_server_that_is_no_UTF_8_and_with_1002_a_close_whose_reason_is_no_UTF_8()
    {
        var codes = new List<int>();

        // unmasked, as a server sends them
        foreach (var frame in new byte[][] { [0x81, 0x02, 0xFF, 0xFE], [0x88, 0x04, 0x03, 0xE8, 0xFF, 0xFE] })
        {
            using var listener = new Listener(IPAddress.Loopback);
            await using var client = new WebSocketTransportClient();
            var (told, closed) = EndOf(client);
            var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
            var (peer, head) = await listener.Next();

            using (peer)
            {
                await Listener.Upgrade(peer, head);
                await connecting.WaitAsync(Patience, Cancelled);
                await peer.GetStream().WriteAsync(frame, Cancelled);
                codes.Add(await CloseCodeOf(peer.GetStream()));
                await closed.WaitAsync(Patience, Cancelled);

                Assert.Collection(
                    Described(told, false),
                    (error) =>
                    {
                        Assert.Equal(WebSocketError.Faulted, Assert.IsType<WebSocketException>(error).WebSocketErrorCode);
                    },
                    (close) =>
                    {
                        Assert.Equal((false, false), close);
                    });
                Assert.Equal(ReadyState.Closed, client.ReadyState);
            }
        }

        Assert.Equal([1007, 1002], codes);
    }

    [Fact]
    public async Task Fails_with_1009_a_message_past_its_bound_telling_one_error_that_names_maximumMessageBytes_then_an_unclean_close_even_when_its_server_answers_its_close()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { MaximumMessageBytes = 1024 });
        var (told, closed) = EndOf(client);
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            var sending = server.SendAsync(new byte[4096], WebSocketMessageType.Binary, true, Cancelled);
            var received = await server.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal((WebSocketMessageType.Close, WebSocketCloseStatus.MessageTooBig), (received.MessageType, received.CloseStatus));

            // its close answered with a 1009 of its own
            await server.CloseOutputAsync(WebSocketCloseStatus.MessageTooBig, null, Cancelled);
            await closed.WaitAsync(Patience, Cancelled);
            await Task.WhenAny(sending).WaitAsync(Patience, Cancelled);

            Assert.Equal(new object[] { TooBig(1024), (false, false) }, Described(told));
        }
    }

    [Fact]
    public async Task Fails_with_1009_a_message_past_its_bound_for_a_server_that_never_answers_telling_one_error_then_an_unclean_close_once_its_close_timeout_passed()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { MaximumMessageBytes = 1024, CloseTimeout = TimeSpan.FromMilliseconds(200) });
        var (told, closed) = EndOf(client);
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            var sending = server.SendAsync(new byte[4096], WebSocketMessageType.Binary, true, Cancelled);
            var received = await server.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled);
            var began = TimeProvider.System.GetTimestamp();

            // it reads its close and answers nothing, its socket held open
            Assert.Equal((WebSocketMessageType.Close, WebSocketCloseStatus.MessageTooBig), (received.MessageType, received.CloseStatus));

            await closed.WaitAsync(Patience, Cancelled);
            await Task.WhenAny(sending).WaitAsync(Patience, Cancelled);

            Assert.True(TimeProvider.System.GetElapsedTime(began) >= TimeSpan.FromMilliseconds(150));
            Assert.Equal(new object[] { TooBig(1024), (false, false) }, Described(told));
        }
    }

    [Fact]
    public async Task Fails_its_connection_on_a_protocol_error_whose_error_listener_throws_telling_its_close_all_the_same_and_dropping_what_it_threw()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var closes = ClosesOf(_client);
        var heard = new ConcurrentQueue<Exception>();

        _client.Error += (_) =>
        {
            throw new InvalidOperationException("an error listener that throws");
        };
        _client.Error += (reason) =>
        {
            heard.Enqueue(reason);
        };

        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);
            await peer.GetStream().WriteAsync(ReservedFrame, Cancelled);

            Assert.Equal((false, false), await Next(closes));
            // * what the listener threw is dropped: the listener after it told the failure, and
            // nothing else
            Assert.Equal(WebSocketError.Faulted, Assert.IsType<WebSocketException>(Assert.Single(heard)).WebSocketErrorCode);
            Assert.Equal(ReadyState.Closed, _client.ReadyState);
        }
    }

    // spec 15.1: what its socket throws as its transport drops it is the connection's error; the
    // answer to its server's close that cannot go out is its peer's I/O, which no error tells
    [Fact]
    public async Task Ends_a_connection_whose_drop_throws_after_its_answer_to_a_close_fails_telling_what_it_threw_once_and_its_close()
    {
        using var listener = new Listener(IPAddress.Loopback);
        using var handler = new RefusedDrops();
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Heartbeat = Timeout.InfiniteTimeSpan, Handler = handler });
        var (told, closed) = EndOf(client);
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);

            var stream = await handler.Stream.Task.WaitAsync(Patience, Cancelled);

            // its answer to the close refused, and its socket's abort throwing, its socket left open
            stream.Arm();
            // a close of its server's, 1000, unmasked as a server's is
            await peer.GetStream().WriteAsync(new byte[] { 0x88, 0x02, 0x03, 0xE8 }, Cancelled);
            await closed.WaitAsync(Patience, Cancelled);

            Assert.Equal(1, stream.Drops);
            Assert.Equal(new object[] { "InvalidOperationException: abort refused", (false, false) }, Described(told));
            Assert.Equal(ReadyState.Closed, client.ReadyState);

            // its socket, which the abort left open, ends after the connection: nothing more is told
            await stream.Inner.DisposeAsync();

            Assert.True(await IsClosed(peer));
            Assert.Equal(2, Described(told).Length);
        }
    }

    // spec 15.1: what its socket throws as its transport drops a server that never answered its
    // disconnect within its close timeout is the connection's error, and its close is unclean
    [Fact]
    public async Task Ends_a_connection_whose_drop_throws_at_its_close_timeout_after_a_disconnect_telling_what_it_threw_once_and_its_close_unclean()
    {
        using var listener = new Listener(IPAddress.Loopback);
        using var handler = new RefusedDrops();
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Heartbeat = Timeout.InfiniteTimeSpan, CloseTimeout = TimeSpan.FromMilliseconds(200), Handler = handler });
        var (told, closed) = EndOf(client);
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);

            var stream = await handler.Stream.Task.WaitAsync(Patience, Cancelled);

            // its close goes out, the server never answers it, and its socket's abort throws, its
            // socket left open
            stream.ArmDrop();
            await client.CloseConnection().WaitAsync(Patience, Cancelled);
            await closed.WaitAsync(Patience, Cancelled);

            Assert.Equal(1000, await CloseCodeOf(peer.GetStream()));
            Assert.Equal(1, stream.Drops);
            Assert.Equal(new object[] { "InvalidOperationException: abort refused", (false, false) }, Described(told));
            Assert.Equal(ReadyState.Closed, client.ReadyState);

            // its socket, which the abort left open, ends after the connection: nothing more is told
            await stream.Inner.DisposeAsync();

            Assert.True(await IsClosed(peer));
            Assert.Equal(2, Described(told).Length);
        }
    }

    [Fact]
    public async Task Raises_no_message_for_what_comes_after_it_sent_its_close()
    {
        await NoMessageAfterClose([1], [2]);
    }

    [Fact]
    public async Task Emits_no_message_once_a_disconnect_has_begun()
    {
        await NoMessageAfterClose("early"u8.ToArray(), "late"u8.ToArray());
    }

    private async Task NoMessageAfterClose(byte[] early, byte[] late)
    {
        using var listener = new Listener(IPAddress.Loopback);
        var messages = Channel.CreateUnbounded<TransportMessage>();
        var closes = ClosesOf(_client);

        _client.Message += (message) =>
        {
            messages.Writer.TryWrite(message);
        };

        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
            await server.SendAsync(early, WebSocketMessageType.Binary, true, Cancelled);

            Assert.Equal(early, (await Next(messages)).Bytes.ToArray());

            var closing = _client.CloseConnection();
            var received = await server.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal(WebSocketMessageType.Close, received.MessageType);

            // sent once the client's close came: the client reads it to its close, and drops it
            await server.SendAsync(late, WebSocketMessageType.Binary, true, Cancelled);
            await server.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled);
            await closing.WaitAsync(Patience, Cancelled);
            await Next(closes);

            Assert.True(messages.Reader.Count == 0);
        }
    }

    // spec 15.12.17; RFC 6455 §7.1.1
    [Fact]
    public async Task A_paused_connection_closes_cleanly()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var messages = Channel.CreateUnbounded<TransportMessage>();
        var closes = ClosesOf(_client);

        _client.Message += (message) =>
        {
            messages.Writer.TryWrite(message);
        };

        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
            _client.Pause();
            await server.SendAsync(new byte[4], WebSocketMessageType.Binary, true, Cancelled);
            await Task.Delay(TimeSpan.FromMilliseconds(50), Cancelled);

            // * paused, its socket reads no more, what it brought held
            Assert.True(messages.Reader.Count == 0);

            var watch = System.Diagnostics.Stopwatch.StartNew();
            var closing = _client.CloseConnection();
            var received = await server.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal(WebSocketMessageType.Close, received.MessageType);
            await server.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled);
            await closing.WaitAsync(Patience, Cancelled);

            // it read its server's Close, its own pause opened: clean, long before its close timeout
            Assert.Equal((true, false), await Next(closes));
            Assert.InRange(watch.Elapsed, TimeSpan.Zero, TimeSpan.FromMilliseconds(1_500));
            Assert.True(messages.Reader.Count == 0);
        }

        // * its pause outlasts the connection: one connected after holds until resumed
        connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        (peer, head) = await listener.Next();

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
            await server.SendAsync(new byte[] { 7 }, WebSocketMessageType.Binary, true, Cancelled);
            await Task.Delay(TimeSpan.FromMilliseconds(50), Cancelled);

            Assert.True(messages.Reader.Count == 0);

            _client.Resume();

            Assert.Equal(new byte[] { 7 }, (await Next(messages)).Bytes.ToArray());
        }
    }

    // the next frame the client sends on `stream`, its opcode and its payload unmasked; none once
    // its socket ended or was reset
    [Fact]
    public async Task Answers_once_a_ping_it_reads_between_its_close_and_its_peer_s()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();
        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);
            var stream = peer.GetStream();
            var closing = _client.CloseConnection();
            var close = await FrameFrom(stream);
            Assert.NotNull(close);
            Assert.Equal(0x8, close.Value.Opcode);
            Assert.Equal(new byte[] { 3, 232 }, close.Value.Payload);

            await stream.WriteAsync(new byte[] { 0x89, 4, 0x62, 0x65, 0x61, 0x64 }, Cancelled);
            var pong = await FrameFrom(stream);
            Assert.NotNull(pong);
            Assert.Equal(0xA, pong.Value.Opcode);
            Assert.Equal("bead"u8.ToArray(), pong.Value.Payload);

            await stream.WriteAsync(new byte[] { 0x88, 2, 3, 232 }, Cancelled);
            peer.Client.Shutdown(SocketShutdown.Send);
            Assert.Null(await FrameFrom(stream));
            await closing.WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task Sends_its_automatic_WebSocket_pong_after_the_application_frame_that_holds_its_send()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();
        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);
            var stream = peer.GetStream();
            var payload = new byte[1024 * 1024];
            var sending = Enumerable.Range(0, 64).Select((_) =>
            {
                return _client.Send(new TransportMessage(payload, false));
            }).ToArray();
            // the ping once its first frame is on the wire, or its pong may go before any frame
            using (var patience = CancellationTokenSource.CreateLinkedTokenSource(Cancelled))
            {
                patience.CancelAfter(Patience);
                while (peer.Available == 0) { await Task.Delay(1, patience.Token); }
            }
            await stream.WriteAsync(new byte[] { 0x89, 0x01, 0x07 }, Cancelled);
            await Task.Delay(TimeSpan.FromMilliseconds(100), Cancelled);
            Assert.Contains(sending, (task) => { return !task.IsCompleted; });

            var messages = 0;
            var hasPong = false;
            while (messages < sending.Length || !hasPong)
            {
                var frame = await FrameFrom(stream);
                Assert.NotNull(frame);
                if (frame.Value.Opcode == 0xA)
                {
                    Assert.True(messages > 0);
                    Assert.Equal(new byte[] { 7 }, frame.Value.Payload);
                    hasPong = true;
                }
                else
                {
                    Assert.Equal(0x2, frame.Value.Opcode);
                    Assert.Equal(payload.Length, frame.Value.Payload.Length);
                    messages += 1;
                }
            }

            await Task.WhenAll(sending).WaitAsync(Patience, Cancelled);
            Assert.Equal(ReadyState.Open, _client.ReadyState);
        }
    }

    private static async Task<(int Opcode, byte[] Payload)?> FrameFrom(NetworkStream stream)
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

            var mask = new byte[4];
            var payload = new byte[length];

            await stream.ReadExactlyAsync(mask, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
            await stream.ReadExactlyAsync(payload, Cancelled).AsTask().WaitAsync(Patience, Cancelled);

            for (var index = 0; index < payload.Length; index += 1)
            {
                payload[index] ^= mask[index % 4];
            }

            return (head[0] & 0x0F, payload);
        }
        catch (Exception reason) when (reason is EndOfStreamException or IOException)
        {
            return null;
        }
    }

    // spec 15.3 and 15.12
    [Fact]
    public async Task Drops_a_connection_paused_past_twice_its_heartbeat_by_its_own_heartbeat_its_server_answering_every_ping()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Heartbeat = TimeSpan.FromMilliseconds(200) });
        var (told, closed) = EndOf(client);

        // * paused within the hand of a message, as a router at its intake's bound pauses: it reads
        // nothing more of its server, the echo of its ping among it
        client.Message += (_) =>
        {
            client.Pause();
        };

        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);

            var stream = peer.GetStream();

            // a message, unmasked as a server sends it
            await stream.WriteAsync(new byte[] { 0x82, 0x01, 0x01 }, Cancelled);

            var ping = await FrameFrom(stream);

            Assert.Equal(0x9, ping?.Opcode);

            byte[] pong = [0x8A, (byte)ping!.Value.Payload.Length, .. ping.Value.Payload];

            await stream.WriteAsync(pong, Cancelled);
            Assert.Null(await FrameFrom(stream));

            // told closed, unclean, while still paused, and nothing else
            await closed.WaitAsync(Patience, Cancelled);
            Assert.Equal(new object[] { (false, false) }, Described(told));
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
    }

    // spec 15.3 and 15.12
    [Fact]
    public async Task Drops_a_connection_paused_between_messages_past_twice_its_heartbeat_by_its_own_heartbeat_its_server_answering_every_ping()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Heartbeat = TimeSpan.FromMilliseconds(200) });
        var (told, closed) = EndOf(client);
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);

            var stream = peer.GetStream();
            var frame = await FrameFrom(stream);

            Assert.Equal(0x9, frame?.Opcode);

            // * paused once it pinged, outside the hand of a message, as a router pauses on its
            // intake's bound: its read already waits on its server, and reads nothing more of it
            client.Pause();

            for (var pings = 0; frame is { Opcode: 0x9 } ping && pings < 20; pings += 1)
            {
                // a pong, unmasked as a server sends one
                byte[] pong = [0x8A, (byte)ping.Payload.Length, .. ping.Payload];

                await stream.WriteAsync(pong, Cancelled);
                frame = await FrameFrom(stream);
            }

            Assert.Null(frame);

            // told closed, unclean, while still paused, and nothing else
            await closed.WaitAsync(Patience, Cancelled);
            Assert.Equal(new object[] { (false, false) }, Described(told));
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
    }

    // spec 15.1 and 15.12: its socket's end, which ends a paused connection, drops nothing of one
    // not paused; a close its server made is told unclean (spec 15.3)
    [Fact]
    public async Task Delivers_each_of_300_messages_its_server_sends_in_one_write_with_its_close_and_its_end_then_tells_its_close()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient();
        var (told, closed) = EndOf(client);
        var messages = Channel.CreateUnbounded<TransportMessage>();

        client.Message += (message) =>
        {
            messages.Writer.TryWrite(message);
        };

        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();
        var bytes = new List<byte>();

        for (var index = 0; index < 300; index += 1)
        {
            // unmasked, as a server sends them
            bytes.AddRange([0x82, 0x02, (byte)(index >> 8), (byte)index]);
        }

        bytes.AddRange([0x88, 0x02, 0x03, 0xE8]);

        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);
            await peer.GetStream().WriteAsync(bytes.ToArray(), Cancelled);
            peer.Client.Shutdown(SocketShutdown.Send);
            await closed.WaitAsync(Patience, Cancelled);
        }

        for (var index = 0; index < 300; index += 1)
        {
            Assert.Equal([(byte)(index >> 8), (byte)index], (await Next(messages)).Bytes.ToArray());
        }

        Assert.Equal(new object[] { (false, false) }, Described(told));
    }

    // spec 15.2
    [Fact]
    public async Task Emits_what_the_server_sends_text_as_text_binary_as_bytes()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var messages = Channel.CreateUnbounded<TransportMessage>();
        var errors = Channel.CreateUnbounded<Exception>();

        _client.Message += (message) =>
        {
            messages.Writer.TryWrite(message);
        };
        _client.Error += (reason) =>
        {
            errors.Writer.TryWrite(reason);
        };

        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
            await server.SendAsync(Encoding.UTF8.GetBytes("text"), WebSocketMessageType.Text, true, Cancelled);
            await server.SendAsync(Encoding.UTF8.GetBytes("binary"), WebSocketMessageType.Binary, true, Cancelled);

            var text = await Next(messages);
            var binary = await Next(messages);

            // * each handed on whole, a text one marked so: its router judges it, its transport reports
            // nothing of it (spec 15.2)
            Assert.Equal("text"u8.ToArray(), text.Bytes.ToArray());
            Assert.True(text.IsText);
            Assert.Equal("binary"u8.ToArray(), binary.Bytes.ToArray());
            Assert.False(binary.IsText);
            Assert.True(errors.Reader.Count == 0);
        }
    }

    [Fact]
    public async Task Hears_the_next_message_after_a_message_listener_throws_the_throw_reported()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var thrown = new InvalidOperationException("a message listener that throws");
        var messages = Channel.CreateUnbounded<TransportMessage>();
        var errors = Channel.CreateUnbounded<Exception>();
        var throws = 1;

        _client.Message += (_) =>
        {
            if (Interlocked.Exchange(ref throws, 0) == 1)
            {
                throw thrown;
            }
        };
        _client.Message += (message) =>
        {
            messages.Writer.TryWrite(message);
        };
        _client.Error += (reason) =>
        {
            errors.Writer.TryWrite(reason);
        };

        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
            foreach (var (bytes, type) in new[]
            {
                (Encoding.UTF8.GetBytes("first"), WebSocketMessageType.Text),
                (new byte[] { 1 }, WebSocketMessageType.Binary),
                (Encoding.UTF8.GetBytes("second"), WebSocketMessageType.Text),
                (new byte[] { 2 }, WebSocketMessageType.Binary),
            })
            {
                await server.SendAsync(bytes, type, true, Cancelled);

                var message = await Next(messages);

                Assert.Equal(bytes, message.Bytes.ToArray());
                Assert.Equal(type == WebSocketMessageType.Text, message.IsText);
            }
            Assert.Same(thrown, await Next(errors));
            Assert.True(errors.Reader.Count == 0);
            Assert.Equal(ReadyState.Open, _client.ReadyState);
        }
    }

    [Fact]
    public async Task Writes_its_WebSocket_ping_between_whole_frames_over_WSS_while_its_messages_go()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var front = TlsFront.Start(listener.Port, new TlsFrontOptions { Protocol = SslProtocols.Tls12 });
        var heartbeat = TimeSpan.FromSeconds(1);
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Heartbeat = heartbeat, Platform = clock, Tls = Pki.Client() });
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = front.Port, Secured = true, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();
        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);
            await clock.UntilArmed(heartbeat, Patience);
            var stream = peer.GetStream();
            var payload = new byte[65_536];
            Array.Fill(payload, (byte)0xa5);
            var sends = Enumerable.Range(0, 120).Select((_) =>
            {
                return client.Send(new TransportMessage(payload, false));
            }).ToArray();

            await clock.Advance(heartbeat);
            var messages = 0;
            var pings = 0;
            while (messages < sends.Length || pings == 0)
            {
                var frame = await FrameFrom(stream);
                Assert.NotNull(frame);
                if (frame.Value.Opcode == 0x9)
                {
                    Assert.InRange(messages, 0, sends.Length - 1);
                    Assert.Equal([0, 0, 0, 0, 0, 0, 0, 1], frame.Value.Payload);
                    await stream.WriteAsync(new byte[] { 0x8A, 8, 0, 0, 0, 0, 0, 0, 0, 1 }, Cancelled);
                    pings += 1;
                }
                else
                {
                    Assert.Equal(0x2, frame.Value.Opcode);
                    Assert.Equal(payload, frame.Value.Payload);
                    messages += 1;
                }
            }

            Assert.Equal(1, pings);
            await Task.WhenAll(sends).WaitAsync(Patience, Cancelled);
            var closing = client.CloseConnection();
            Assert.Equal(0x8, (await FrameFrom(stream))?.Opcode);
            await stream.WriteAsync(new byte[] { 0x88, 2, 3, 232 }, Cancelled);
            peer.Client.Shutdown(SocketShutdown.Send);
            await closing.WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task Closes_when_its_server_leaves_its_pings_unanswered_telling_no_error()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Heartbeat = TimeSpan.FromMilliseconds(500) });
        var (told, closed) = EndOf(client);
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            // the server's end reads nothing, so it answers no ping
            await closed.WaitAsync(TimeSpan.FromSeconds(5), Cancelled);

            Assert.Equal(new object[] { (false, false) }, Described(told));
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
    }

    [Fact]
    public async Task Pings_its_server_once_silent_for_its_heartbeat_over_a_socket_that_can_and_closes_once_its_ping_s_echo_has_not_come_within_its_heartbeat()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Heartbeat = TimeSpan.FromMilliseconds(200) });
        var (told, closed) = EndOf(client);
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();
        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);
            var stream = peer.GetStream();
            for (var beat = 1; beat <= 4; beat += 1)
            {
                var ping = await FrameFrom(stream);
                Assert.Equal(0x9, ping?.Opcode);
                if (beat < 4)
                {
                    var payload = ping!.Value.Payload;
                    await stream.WriteAsync(new byte[] { 0x8a, checked((byte)payload.Length) }.Concat(payload).ToArray(), Cancelled);
                }
            }
            await closed.WaitAsync(Patience, Cancelled);

            Assert.Equal(new object[] { (false, false) }, Described(told));
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            Assert.Null(await FrameFrom(stream));
        }
    }

    // a heartbeat refused is the durations' file's to play
    [Fact]
    public async Task Stops_beating_once_disconnected_dropped_or_closed_by_its_server_and_pings_no_socket_that_is_closing()
    {
        foreach (var ending in new[] { "disconnect", "dispose", "server" })
        {
            using var listener = new Listener(IPAddress.Loopback);
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Heartbeat = TimeSpan.FromMilliseconds(300), CloseTimeout = Timeout.InfiniteTimeSpan });
            var closes = ClosesOf(client);
            var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
            var (peer, head) = await listener.Next();
            using (peer)
            {
                await Listener.Upgrade(peer, head);
                await connecting.WaitAsync(Patience, Cancelled);
                var stream = peer.GetStream();
                var ping = await FrameFrom(stream);
                Assert.Equal(0x9, ping?.Opcode);
                var payload = ping!.Value.Payload;
                await stream.WriteAsync(new byte[] { 0x8a, checked((byte)payload.Length) }.Concat(payload).ToArray(), Cancelled);
                if (ending == "disconnect")
                {
                    var closing = client.CloseConnection();
                    Assert.Equal(0x8, (await FrameFrom(stream))?.Opcode);
                    var more = FrameFrom(stream);

                    await Task.Delay(1_500, Cancelled);
                    Assert.False(more.IsCompleted);
                    Assert.False(closing.IsCompleted);
                    await stream.WriteAsync(new byte[] { 0x88, 0x02, 0x03, 0xe8 }, Cancelled);
                    Assert.Equal((true, false), await Next(closes));
                    await closing.WaitAsync(Patience, Cancelled);
                    Assert.Null(await more.WaitAsync(Patience, Cancelled));
                }
                else if (ending == "dispose")
                {
                    var disposing = client.DisposeAsync();
                    Assert.Equal(0x8, (await FrameFrom(stream))?.Opcode);
                    await stream.WriteAsync(new byte[] { 0x88, 0x02, 0x03, 0xe8 }, Cancelled);
                    await disposing.AsTask().WaitAsync(Patience, Cancelled);
                    while (await FrameFrom(stream) is { } frame)
                    {
                        Assert.NotEqual(0x9, frame.Opcode);
                    }
                }
                else
                {
                    await stream.WriteAsync(new byte[] { 0x88, 0x02, 0x03, 0xe8 }, Cancelled);
                    await Next(closes);
                    while (await FrameFrom(stream) is { } frame)
                    {
                        Assert.NotEqual(0x9, frame.Opcode);
                    }
                }
                Assert.Equal(ReadyState.Closed, client.ReadyState);
            }
        }
    }

    [Fact]
    public async Task Beats_nothing_over_a_socket_that_cannot_ping_a_browser_s_nor_with_a_heartbeat_of_infinity()
    {
        using var listener = new Listener(IPAddress.Loopback);

        foreach (var (heartbeat, isPinging) in new[] { (TimeSpan.FromMilliseconds(200), true), (Timeout.InfiniteTimeSpan, false) })
        {
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Heartbeat = heartbeat });
            var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
            var (peer, head) = await listener.Next();

            using (peer)
            {
                // read raw, so the server's end answers nothing and every frame the client sends shows
                await Listener.Upgrade(peer, head);
                await connecting.WaitAsync(Patience, Cancelled);

                var first = new byte[1];
                var reading = peer.GetStream().ReadAsync(first, Cancelled).AsTask();
                // a ping comes within the patience of every wait; its absence is waited for a second
                var isRead = await Task.WhenAny(reading, Task.Delay(isPinging ? Patience : TimeSpan.FromSeconds(1), Cancelled)) == reading;

                Assert.Equal(isPinging, isRead);

                if (isRead)
                {
                    // a ping, its opcode 9
                    Assert.Equal(0x9, first[0] & 0x0F);
                }
                else
                {
                    // unpinged, so never dropped for a ping left unanswered
                    Assert.Equal(ReadyState.Open, client.ReadyState);
                }
            }
        }
    }

    // a WebSocket's close timeout, its client's way of the durations' file, which the durations'
    // harness plays by its refusal; this loop holds, besides, what its connections are built with
    [Fact]
    public async Task Holds_its_close_timeout_to_a_whole_number_of_milliseconds_rounded_refusing_zero_and_runs_on_the_clock_it_is_given()
    {
        var time = new FakeTimeProvider();
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });

        Assert.Same(time, client.Clock);
        Assert.Same(TimeProvider.System, _client.Clock);

        var place = Durations.PlaceOf("webSocketTransport.closeTimeout");

        foreach (var (input, outcome) in Durations.Played(place, "client"))
        {
            var given = input.Given!.Value;

            if (outcome.Outcome == "refused")
            {
                var refused = Assert.Throws<ArgumentOutOfRangeException>(() =>
                {
                    return new WebSocketTransportClient(new WebSocketTransportClientOptions { CloseTimeout = given });
                });

                Assert.StartsWith(Durations.RefusalOf(("a close timeout", place), given), refused.Message, StringComparison.Ordinal);
                Assert.Equal(nameof(WebSocketTransportClientOptions.CloseTimeout), refused.ParamName);
            }
            else
            {
                await using var taken = new WebSocketTransportClient(new WebSocketTransportClientOptions { CloseTimeout = given });

                // rounded a half away from zero, as spec 1.4 rounds, and infinite kept as it is
                var held = given == Timeout.InfiniteTimeSpan
                    ? given
                    : TimeSpan.FromMilliseconds(Math.Round(given.TotalMilliseconds, MidpointRounding.AwayFromZero));

                Assert.Equal((input.Name, held), (input.Name, taken.CloseTimeout));
            }
        }
    }

    [Fact]
    public async Task Runs_on_its_platform_s_clock_when_given_none_and_on_a_test_s_once_one_replaces_it()
    {
        var platform = new FakeTimeProvider();

        await using var onItsPlatform = new WebSocketTransportClient();
        await using var onATest = new WebSocketTransportClient(new WebSocketTransportClientOptions { Platform = platform });

        Assert.Same(TimeProvider.System, onItsPlatform.Clock);
        Assert.Same(platform, onATest.Clock);

        // * a replaced platform clock is one of its own, as any clock that is not the platform's
        var refusal = Assert.Throws<ArgumentException>(() =>
        {
            return new RouterClient(onATest, new RouterClientOptions { Clock = TimeProvider.System });
        });

        Assert.Equal(
            "a client's router runs on the clock of its transport, one of its own, and was given another, the platform's",
            refusal.Message);
    }

    [Fact]
    public async Task Drops_a_server_that_never_answers_its_disconnect_once_its_close_timeout_passed_telling_no_error_its_close_as_the_disconnect_said()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { CloseTimeout = TimeSpan.FromMilliseconds(200) });
        var (told, _) = EndOf(client);
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            var began = TimeProvider.System.GetTimestamp();
            var closing = client.CloseConnection();

            // it reads its close and answers nothing, its socket held open
            var received = await server.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal((WebSocketMessageType.Close, WebSocketCloseStatus.NormalClosure), (received.MessageType, received.CloseStatus));

            await closing.WaitAsync(Patience, Cancelled);

            Assert.True(TimeProvider.System.GetElapsedTime(began) >= TimeSpan.FromMilliseconds(150));
            Assert.Equal(new object[] { (true, false) }, Described(told));
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
    }

    // an infinite close timeout arms no timer: a server that does not answer its disconnect is
    // waited on without end, and its answer ends the close
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Waits_for_its_server_to_end_TCP_once_both_closes_went_to_its_close_timeout_or_for_a_second_on_NET(bool byServer)
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { CloseTimeout = TimeSpan.FromSeconds(3) });
        var (_, closed) = EndOf(client);
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();
        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);
            var stream = peer.GetStream();
            byte[] reply = [0x88, 2, 3, 232];
            var began = Stopwatch.StartNew();
            if (byServer)
            {
                await stream.WriteAsync(reply, Cancelled);
                Assert.Equal(0x8, (await FrameFrom(stream))?.Opcode);
                await closed.WaitAsync(Patience, Cancelled);
            }
            else
            {
                var closing = client.CloseConnection();
                Assert.Equal(0x8, (await FrameFrom(stream))?.Opcode);
                await stream.WriteAsync(reply, Cancelled);
                await closing.WaitAsync(Patience, Cancelled);
            }

            Assert.InRange(began.Elapsed.TotalMilliseconds, 900, 2_500);
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Drops_a_peer_that_does_not_answer_its_close_at_its_close_timeout_not_at_its_heartbeat(bool sendsPong)
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Heartbeat = TimeSpan.FromMilliseconds(300), CloseTimeout = TimeSpan.FromSeconds(3) });
        var (told, closed) = EndOf(client);
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();
        using (peer)
        {
            await Listener.Upgrade(peer, head);
            await connecting.WaitAsync(Patience, Cancelled);
            var stream = peer.GetStream();
            Assert.Equal(0x9, (await FrameFrom(stream))?.Opcode);
            var began = Stopwatch.StartNew();
            var closing = client.CloseConnection();
            Assert.Equal(0x8, (await FrameFrom(stream))?.Opcode);
            if (sendsPong)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(450), Cancelled);
                await stream.WriteAsync(new byte[] { 0x8A, 1, 1 }, Cancelled);
            }

            Assert.Null(await FrameFrom(stream));
            await closed.WaitAsync(Patience, Cancelled);
            Assert.Equal(new object[] { (true, false) }, Described(told));
            Assert.InRange(began.Elapsed.TotalMilliseconds, 2_900, 8_000);
            await closing.WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task Waits_on_its_server_without_end_for_a_close_timeout_of_infinity_closing_once_it_answers()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { CloseTimeout = Timeout.InfiniteTimeSpan });
        var (told, _) = EndOf(client);
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            var closing = client.CloseConnection();

            // it reads its close and answers nothing, for longer than any close timeout of these tests
            var received = await server.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled);

            Assert.Equal((WebSocketMessageType.Close, WebSocketCloseStatus.NormalClosure), (received.MessageType, received.CloseStatus));

            await Task.Delay(TimeSpan.FromMilliseconds(300), Cancelled);

            Assert.False(closing.IsCompleted);

            await server.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled);
            await closing.WaitAsync(Patience, Cancelled);

            Assert.Equal(new object[] { (true, false) }, Described(told));
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
    }

    [Fact]
    public async Task Says_whether_it_is_open_through_its_connect_its_reconnection_and_its_close()
    {
        IRouterClientTransport transport = _client;
        var reconnecting = new List<bool>();
        transport.Reconnect += () => { reconnecting.Add(transport.IsOpen); };

        Assert.False(transport.IsOpen);
        await _client.Connect(Target with { CancellationToken = Cancelled });
        Assert.True(transport.IsOpen);
        await _client.Reconnect(new TransportClientReconnectOptions { CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
        Assert.True(transport.IsOpen);
        Assert.Equal([false], reconnecting);
        await _client.CloseConnection();
        Assert.False(transport.IsOpen);
    }

    [Fact]
    public async Task Reconnects_after_a_disconnect()
    {
        await _client.Connect(Target with { CancellationToken = Cancelled });
        await _client.CloseConnection();
        await _client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.FromMilliseconds(10)), MaximumAttempts = 1 }).WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Open, _client.ReadyState);
    }

    [Fact]
    public async Task Reconnects_an_open_client_without_raising_a_close_its_replaced_connection_closed_at_the_server()
    {
        var closes = ClosesOf(_client);

        await _client.Connect(Target with { CancellationToken = Cancelled });

        var replaced = await Next(_connections);

        await _client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.FromMilliseconds(10)) }).WaitAsync(Patience, Cancelled);

        var opened = await Next(_connections);

        Assert.Equal(ReadyState.Open, _client.ReadyState);
        Assert.NotEqual(replaced, opened);
        Assert.Equal(replaced, (await Next(_closes)).ConnectionHandle);
        Assert.Equal([opened], _server.ConnectionHandles);
        Assert.True(closes.Reader.Count == 0);
    }

    [Fact]
    public async Task Reconnects_to_the_target_of_the_last_accepted_connect()
    {
        using var closed = new ClosedPort();

        await _client.Connect(Target with { CancellationToken = Cancelled });
        await Next(_connections);
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return _client.Connect(Target with { Port = closed.Port, CancellationToken = Cancelled });
        });
        await _client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero) }).WaitAsync(Patience, Cancelled);
        await Next(_connections);

        Assert.Equal(ReadyState.Open, _client.ReadyState);
    }

    [Fact]
    public async Task A_connect_refused_after_a_close_keeps_the_target_before_it_which_a_reconnection_replays()
    {
        using var closed = new ClosedPort();

        await _client.Connect(Target with { CancellationToken = Cancelled });
        await Next(_connections);
        await _client.CloseConnection().WaitAsync(Patience, Cancelled);

        var refused = await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
        {
            return _client.Connect(Target with { Port = closed.Port, Timeout = TimeSpan.FromMilliseconds(0.5), CancellationToken = Cancelled });
        });

        Assert.StartsWith("a connect's timeout is a number of milliseconds from 1 to 2147483647, or infinite for never, not 0.5", refused.Message, StringComparison.Ordinal);
        Assert.Equal(ReadyState.Closed, _client.ReadyState);
        await _client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero) }).WaitAsync(Patience, Cancelled);
        await Next(_connections);

        Assert.Equal(ReadyState.Open, _client.ReadyState);
    }

    [Fact]
    public async Task Keeps_no_token_of_a_connect_for_its_reconnections()
    {
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);

        await _client.Connect(Target with { CancellationToken = source.Token });
        await source.CancelAsync();
        await _client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero) }).WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Open, _client.ReadyState);
    }

    [Fact]
    public async Task Refuses_to_reconnect_a_client_never_connected_leaving_it_uninitialized()
    {
        Assert.Equal("the transport client was never connected", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return _client.Reconnect();
        })).Message);
        Assert.Equal(ReadyState.Uninitialized, _client.ReadyState);
    }

    [Fact]
    public async Task Rejects_while_a_disconnect_is_pending()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);

            // the server's end reads nothing, so the close stays under way until the dispose
            var closing = _client.CloseConnection();

            Assert.Equal("the transport client cannot reconnect while closing", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
            {
                return _client.Reconnect();
            })).Message);
            await _client.DisposeAsync();
            await closing.WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task Rejects_while_a_connect_is_pending_and_that_connect_still_opens()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { CloseTimeout = TimeSpan.FromMilliseconds(100) });

        // under way as long as its handshake is held, whatever the machine's pace
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = "127.0.0.1", Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();

        using var held = peer;

        Assert.Equal("the transport client cannot reconnect while connecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Reconnect();
        })).Message);
        await Listener.Upgrade(peer, head);
        await connecting.WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Open, client.ReadyState);
    }

    [Fact]
    public async Task Refuses_a_second_reconnection_leaving_the_first_alone()
    {
        var time = new FakeTimeProvider();
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });
        var taps = Channel.CreateUnbounded<(TimeSpan Delay, int Attempt)>();

        await ConnectRefused(client, listener);

        var first = client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = DelayOf(TimeSpan.FromMilliseconds(20)),
            Tap = (delay, attempt) =>
            {
                taps.Writer.TryWrite((delay, attempt));
            },
        });

        Assert.Equal("the transport client is already reconnecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Reconnect();
        })).Message);
        Assert.Equal(ReadyState.Reconnecting, client.ReadyState);

        var (refused, _) = await listener.Next();

        await Listener.Refuse(refused, 503);
        await Next(taps);
        time.Advance(TimeSpan.FromMilliseconds(20));

        var (peer, head) = await listener.Next();

        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await first.WaitAsync(Patience, Cancelled);

            Assert.Equal(ReadyState.Open, client.ReadyState);
        }
    }

    [Fact]
    public async Task Rejects_a_connect_while_reconnecting()
    {
        var time = new FakeTimeProvider();
        using var listener = new Listener(IPAddress.Loopback);
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });
        var taps = Channel.CreateUnbounded<(TimeSpan Delay, int Attempt)>();

        await ConnectRefused(client, listener);

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = DelayOf(TimeSpan.FromMinutes(1)),
            CancellationToken = source.Token,
            Tap = (delay, attempt) =>
            {
                taps.Writer.TryWrite((delay, attempt));
            },
        });
        var (refused, _) = await listener.Next();

        await Listener.Refuse(refused, 503);
        await Next(taps);

        Assert.Equal("the transport client is already reconnecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        })).Message);

        await source.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });
        Assert.Equal(ReadyState.Closed, client.ReadyState);
    }

    [Fact]
    public async Task Passes_on_what_its_tap_throws_ending_closed_with_no_attempt_after_it_and_no_wait_left_armed()
    {
        var time = new SteppingClock(DateTimeOffset.UnixEpoch);
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });
        var failure = new FormatException("tap_error");

        await ConnectRefused(client, listener);

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = DelayOf(TimeSpan.FromMilliseconds(10)),
            Tap = (_, _) =>
            {
                throw failure;
            },
        });
        var (refused, _) = await listener.Next();

        await Listener.Refuse(refused, 503);
        Assert.Same(failure, await Assert.ThrowsAsync<FormatException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        }));
        Assert.Equal(ReadyState.Closed, client.ReadyState);

        // its wait disposed with it: no timer left to bring an attempt after
        Assert.Empty(time.Dues());
        Assert.False(listener.IsPending);
    }

    [Fact]
    public async Task Throws_an_InvalidOperationException_ending_closed_when_its_delay_throws()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient();

        await ConnectRefused(client, listener);

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = new TransportClientReconnectDelay((_, _) =>
            {
                throw new FormatException("decay_error");
            }),
        });
        var (refused, _) = await listener.Next();

        await Listener.Refuse(refused, 503);

        var thrown = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal("decay_error", thrown.Message);
        Assert.IsType<FormatException>(thrown.InnerException);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
    }

    [Fact]
    public async Task Raises_reconnect_once_as_it_starts_open_or_closed_and_not_on_a_misuse()
    {
        var reconnects = 0;

        ((IRouterClientTransport)_client).Reconnect += () =>
        {
            Interlocked.Increment(ref reconnects);
        };

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return _client.Reconnect();
        });
        Assert.Equal(0, reconnects);

        await _client.Connect(Target with { CancellationToken = Cancelled });
        await _client.Reconnect().WaitAsync(Patience, Cancelled);
        await _client.CloseConnection();
        await _client.Reconnect().WaitAsync(Patience, Cancelled);

        Assert.Equal(2, reconnects);
    }

    [Fact]
    public async Task Reconnects_though_a_reconnect_listener_throws_the_throw_reported_the_next_listener_told()
    {
        var thrown = new InvalidOperationException("a reconnect listener that throws");
        var reported = new List<Exception>();
        var told = 0;

        ((IRouterClientTransport)_client).Reconnect += () =>
        {
            throw thrown;
        };
        ((IRouterClientTransport)_client).Reconnect += () =>
        {
            Interlocked.Increment(ref told);
        };
        _client.Error += (reason) =>
        {
            lock (reported)
            {
                reported.Add(reason);
            }
        };

        await _client.Connect(Target with { CancellationToken = Cancelled });
        await _client.Reconnect().WaitAsync(Patience, Cancelled);

        // the reconnection went on to its attempt, which opened
        Assert.Equal(ReadyState.Open, _client.ReadyState);
        Assert.Equal(1, told);
        lock (reported)
        {
            Assert.Equal([thrown], reported);
        }
    }

    [Fact]
    public async Task Makes_its_first_attempt_at_once()
    {
        // a clock that never moves: a first attempt that waited would wait for ever
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = new FakeTimeProvider() });

        await client.Connect(Target with { CancellationToken = Cancelled });
        await client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.FromMinutes(1)) }).WaitAsync(Patience, Cancelled);

        Assert.Equal(ReadyState.Open, client.ReadyState);
    }

    [Fact]
    public async Task Waits_its_delay_after_each_failed_attempt_connecting_once_per_attempt()
    {
        var time = new FakeTimeProvider();
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });
        var taps = Channel.CreateUnbounded<(TimeSpan Delay, int Attempt)>();
        var attempts = new List<TimeSpan>();

        await ConnectRefused(client, listener);

        var started = time.GetUtcNow();
        var reconnecting = client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = DelayOf(TimeSpan.FromMilliseconds(60)),
            Tap = (delay, attempt) =>
            {
                taps.Writer.TryWrite((delay, attempt));
            },
        });

        for (var refusals = 0; refusals < 2; refusals += 1)
        {
            var (refused, _) = await listener.Next();

            attempts.Add(time.GetUtcNow() - started);
            await Listener.Refuse(refused, 503);
            await Next(taps);
            time.Advance(TimeSpan.FromMilliseconds(60));
        }

        var (peer, head) = await listener.Next();

        attempts.Add(time.GetUtcNow() - started);

        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await reconnecting.WaitAsync(Patience, Cancelled);
        }

        Assert.Equal([TimeSpan.Zero, TimeSpan.FromMilliseconds(60), TimeSpan.FromMilliseconds(120)], attempts);
        Assert.False(listener.IsPending);
    }

    [Fact]
    public async Task Arms_its_wait_before_its_tap_hears_it_so_a_tap_that_moves_the_clock_by_the_wait_lets_the_next_attempt_follow_with_no_other_move()
    {
        var time = new FakeTimeProvider();
        using var listener = new Listener(IPAddress.Loopback);
        using var observed = new ObservedRequests(false);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time, Handler = observed });

        await ConnectRefused(client, listener);

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = DelayOf(TimeSpan.FromMilliseconds(60)),
            Tap = (delay, _) =>
            {
                time.Advance(delay);
            },
        });
        var (first, _) = await listener.Next();

        await Listener.Refuse(first, 503);

        var (peer, head) = await listener.Next();

        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await reconnecting.WaitAsync(Patience, Cancelled);

            Assert.Equal(ReadyState.Open, client.ReadyState);
            Assert.Equal(3, observed.Uris.Count);
            Assert.False(listener.IsPending);
        }
    }

    [Fact]
    public async Task Tells_its_tap_the_wait_and_the_attempt_that_failed_and_nothing_when_the_first_succeeds()
    {
        var taps = new ConcurrentQueue<(TimeSpan Delay, int Attempt)>();
        var tap = (TimeSpan delay, int attempt) =>
        {
            taps.Enqueue((delay, attempt));
        };

        await _client.Connect(Target with { CancellationToken = Cancelled });
        await _client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.FromMilliseconds(10)), Tap = tap }).WaitAsync(Patience, Cancelled);

        Assert.Empty(taps);

        using var listener = new Listener(IPAddress.Loopback);
        await using var failingOnce = new WebSocketTransportClient();

        await ConnectRefused(failingOnce, listener);

        var reconnecting = failingOnce.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.FromMilliseconds(10)), Tap = tap });
        var (refused, _) = await listener.Next();

        await Listener.Refuse(refused, 503);

        var (peer, head) = await listener.Next();

        using (peer)
        using (await Listener.Answer(peer, head))
        {
            await reconnecting.WaitAsync(Patience, Cancelled);
        }

        Assert.Equal([(TimeSpan.FromMilliseconds(10), 1)], taps);
    }

    [Fact]
    public async Task Hands_its_delay_function_the_wait_before_and_the_attempt_that_failed()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient();
        var seen = new ConcurrentQueue<(TimeSpan? PreviousDelay, int Attempt)>();

        await ConnectRefused(client, listener);

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = new TransportClientReconnectDelay((previousDelay, attempt) =>
            {
                seen.Enqueue((previousDelay, attempt));

                return (previousDelay ?? TimeSpan.FromMilliseconds(5)) * 2;
            }),
            MaximumAttempts = 4,
        });

        for (var refusals = 0; refusals < 4; refusals += 1)
        {
            var (refused, _) = await listener.Next();

            await Listener.Refuse(refused, 503);
        }

        await Assert.ThrowsAsync<ReconnectException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });
        Assert.Equal(
            [(null, 1), (TimeSpan.FromMilliseconds(10), 2), (TimeSpan.FromMilliseconds(20), 3)],
            seen);
    }

    [Fact]
    public async Task Names_the_status_and_the_reason_of_an_upgrade_refused()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var failures = new List<(string Message, WebSocketError Error, Type? Inner)>();

        // marked, as a server's refusal of its own; then unmarked, a gateway's
        foreach (var refusal in new (int, string?)[] { (403, "host-refused"), (502, null) })
        {
            await using var client = new WebSocketTransportClient();
            var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
            var (peer, _) = await listener.Next();

            await Listener.Refuse(peer, refusal);

            var thrown = await Assert.ThrowsAsync<WebSocketException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });

            failures.Add((thrown.Message, thrown.WebSocketErrorCode, thrown.InnerException?.GetType()));
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }

        // the platform's own failure kept as its cause
        Assert.Equal(
            [
                ("the server refused the upgrade: 403 host-refused", WebSocketError.NotAWebSocket, typeof(WebSocketException)),
                ("the server refused the upgrade: 502", WebSocketError.NotAWebSocket, typeof(WebSocketException)),
            ],
            failures);
    }

    [Fact]
    public async Task Fails_its_connect_on_a_redirect_answered_to_its_upgrade_naming_its_status()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Credential = Bearer, CancellationToken = Cancelled });
        var (peer, _) = await listener.Next();

        // to a server that would take the upgrade: followed, the connect would open there
        using (peer)
        {
            await peer.GetStream().WriteAsync(
                Encoding.ASCII.GetBytes($"HTTP/1.1 302 Found\r\nLocation: ws://{Host}:{_port}/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                Cancelled);

            var thrown = await Assert.ThrowsAsync<WebSocketException>(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });

            Assert.Equal("the server refused the upgrade: 302", thrown.Message);
        }

        Assert.Equal(ReadyState.Closed, _client.ReadyState);
        Assert.Empty(_server.ConnectionHandles);
        Assert.Equal(0, _connections.Reader.Count);
        Assert.False(_client.Carries(Bearer));
    }

    [Fact]
    public async Task Connects_by_a_name_to_a_server_that_listens_on_one_loopback_family_alone_whichever_it_is()
    {
        var connects = new List<(string Address, TimeSpan Took)>();

        foreach (var address in Addresses.ReachedByLocalhost())
        {
            await using var server = new WebSocketTransportServer();
            using var held = await StartedAloneOn(server, address);
            await using var client = new WebSocketTransportClient();
            var started = TimeProvider.System.GetTimestamp();

            await client.Connect(new WebSocketTransportClientConnectOptions { Host = "localhost", Port = held.Port, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            connects.Add((address, TimeProvider.System.GetElapsedTime(started)));
            Assert.Equal((address, ReadyState.Open), (address, client.ReadyState));
        }

        // the families raced: neither waits out the other's refusal, two seconds on Windows
        Assert.All(connects, (connect) =>
        {
            Assert.True(connect.Took < TimeSpan.FromSeconds(1.5), $"{connect.Address}: {connect.Took}");
        });
    }

    [Fact]
    public async Task Carries_the_last_failure_of_a_reconnect_an_upgrade_refused_unmarked_named_by_its_status_over_ws()
    {
        using var listener = new Listener(IPAddress.Loopback);
        var closes = ClosesOf(_client);
        var connecting = _client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
        var (peer, head) = await listener.Next();
        using (peer)
        using (var server = await Listener.Answer(peer, head))
        {
            await connecting.WaitAsync(Patience, Cancelled);
            await server.CloseAsync(WebSocketCloseStatus.EndpointUnavailable, null, Cancelled).WaitAsync(Patience, Cancelled);
        }
        await Next(closes);
        var reconnecting = _client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.FromMilliseconds(10)), MaximumAttempts = 2 });
        for (var attempt = 0; attempt < 2; attempt += 1)
        {
            var (refused, _) = await listener.Next();
            await Listener.Refuse(refused, 502);
        }
        var failure = await Assert.ThrowsAsync<ReconnectException>(() => { return reconnecting.WaitAsync(Patience, Cancelled); });

        Assert.Equal("the server refused the upgrade: 502", Assert.IsType<WebSocketException>(failure.InnerException).Message);
        Assert.Equal(ReadyState.Closed, _client.ReadyState);
    }

    [Fact]
    public async Task Rejects_with_a_disconnect_error_after_disconnecting()
    {
        await _client.Connect(Target with { CancellationToken = Cancelled });
        await _client.CloseConnection().WaitAsync(Patience, Cancelled);
        var failure = await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return _client.Send(new TransportMessage("HelloWorld"u8.ToArray(), false));
        });

        Assert.Equal("the transport client is closed, not open", failure.Message);
    }

    [Fact]
    public async Task Throws_a_ReconnectException_carrying_the_last_failure_ending_closed()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient();

        await ConnectRefused(client, listener);

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), MaximumAttempts = 2 });

        // each refused with a status of its own, which its failure names
        foreach (var status in new[] { 501, 502 })
        {
            var (refused, _) = await listener.Next();

            await Listener.Refuse(refused, status);
        }

        var thrown = await Assert.ThrowsAsync<ReconnectException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal("attempt 2 reached", thrown.Message);
        Assert.Contains("502", Assert.IsType<WebSocketException>(thrown.InnerException).Message, StringComparison.Ordinal);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.False(listener.IsPending);
    }

    [Fact]
    public async Task Always_makes_one_attempt_even_with_a_maximum_of_zero()
    {
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient();

        await ConnectRefused(client, listener);

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), MaximumAttempts = 0 });
        var (refused, _) = await listener.Next();

        await Listener.Refuse(refused, 503);
        await Assert.ThrowsAsync<ReconnectException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });

        Assert.False(listener.IsPending);
    }

    [Fact]
    public async Task Makes_five_attempts_a_second_apart_when_told_nothing()
    {
        var time = new FakeTimeProvider();
        using var listener = new Listener(IPAddress.Loopback);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });
        var taps = Channel.CreateUnbounded<(TimeSpan Delay, int Attempt)>();

        await ConnectRefused(client, listener);

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions
        {
            Tap = (delay, attempt) =>
            {
                taps.Writer.TryWrite((delay, attempt));
            },
        });

        for (var attempt = 1; attempt <= 5; attempt += 1)
        {
            var (refused, _) = await listener.Next();

            await Listener.Refuse(refused, 503);

            if (attempt < 5)
            {
                Assert.Equal((TimeSpan.FromSeconds(1), attempt), await Next(taps));
                time.Advance(TimeSpan.FromSeconds(1));
            }
        }

        Assert.Equal("attempt 5 reached", (await Assert.ThrowsAsync<ReconnectException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        })).Message);
        Assert.False(listener.IsPending);
    }

    [Fact]
    public async Task Throws_an_OperationCanceledException_without_waiting_out_its_delay_when_cancelled_mid_wait()
    {
        var time = new FakeTimeProvider();
        using var listener = new Listener(IPAddress.Loopback);
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = time });
        var taps = Channel.CreateUnbounded<(TimeSpan Delay, int Attempt)>();

        await ConnectRefused(client, listener);

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = DelayOf(TimeSpan.FromMinutes(1)),
            CancellationToken = source.Token,
            Tap = (delay, attempt) =>
            {
                taps.Writer.TryWrite((delay, attempt));
            },
        });
        var (refused, _) = await listener.Next();

        await Listener.Refuse(refused, 503);
        await Next(taps);
        // once the wait began; the clock never moves, so only the cancel ends it
        await source.CancelAsync();

        var thrown = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(source.Token, thrown.CancellationToken);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.False(listener.IsPending);
    }

    [Fact]
    public async Task Never_attempts_with_a_token_cancelled_already_and_stops_at_the_wait_when_its_tap_cancels()
    {
        using var cancelled = new CancellationTokenSource();
        var reconnects = 0;

        ((IRouterClientTransport)_client).Reconnect += () =>
        {
            Interlocked.Increment(ref reconnects);
        };
        await cancelled.CancelAsync();
        await _client.Connect(Target with { CancellationToken = Cancelled });
        await Next(_connections);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return _client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), CancellationToken = cancelled.Token });
        });

        // the open connection left alone
        Assert.Equal(ReadyState.Open, _client.ReadyState);
        Assert.Equal(0, reconnects);
        Assert.True(_connections.Reader.Count == 0);

        using var listener = new Listener(IPAddress.Loopback);
        using var source = new CancellationTokenSource();
        await using var failing = new WebSocketTransportClient();

        await ConnectRefused(failing, listener);

        var reconnecting = failing.Reconnect(new TransportClientReconnectOptions
        {
            Delay = DelayOf(TimeSpan.FromMinutes(1)),
            CancellationToken = source.Token,
            Tap = (_, _) =>
            {
                source.Cancel();
            },
        });
        var (refused, _) = await listener.Next();

        await Listener.Refuse(refused, 503);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(ReadyState.Closed, failing.ReadyState);
        Assert.False(listener.IsPending);
    }

    // spec 1.4
    [Fact]
    public async Task Refuses_a_fixed_delay_out_of_bounds_as_reconnect_is_called_nothing_changed()
    {
        var closes = ClosesOf(_client);
        var reconnects = 0;

        await _client.Connect(Target with { CancellationToken = Cancelled });
        await Next(_connections);
        ((IRouterClientTransport)_client).Reconnect += () =>
        {
            Interlocked.Increment(ref reconnects);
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
                return _client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(delay), CancellationToken = new CancellationToken(true) });
            });

            Assert.Equal($"a delay is 0 for at once, or a number of milliseconds from 1 to 2147483647, not {written} (Parameter 'Delay')", refused.Message);
        }

        // nothing changed: open, no connection drawn, no reconnect told and no close
        Assert.Equal((ReadyState.Open, 0), (_client.ReadyState, reconnects));
        Assert.Single(_server.ConnectionHandles);
        Assert.Equal((0, 0), (_connections.Reader.Count, closes.Reader.Count));

        // its state's guards first: a client never connected says so
        await using var never = new WebSocketTransportClient();

        Assert.Equal("the transport client was never connected", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return never.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(Timeout.InfiniteTimeSpan) });
        })).Message);
    }

    [Fact]
    public async Task Cancels_a_reconnection_before_its_first_attempt_when_its_start_listener_cancels()
    {
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var closes = ClosesOf(_client);
        var reconnects = 0;

        ((IRouterClientTransport)_client).Reconnect += source.Cancel;
        ((IRouterClientTransport)_client).Reconnect += () =>
        {
            Interlocked.Increment(ref reconnects);
        };
        await _client.Connect(Target with { CancellationToken = Cancelled });

        var replaced = await Next(_connections);
        var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return _client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 1, CancellationToken = source.Token }).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal("the reconnection was cancelled", cancelled.Message);
        Assert.Equal((ReadyState.Closed, 1), (_client.ReadyState, reconnects));
        // the connection it replaced let go of, no attempt made, no close told
        Assert.Equal(replaced, (await Next(_closes)).ConnectionHandle);
        Assert.Empty(_server.ConnectionHandles);
        Assert.Equal((0, 0), (_connections.Reader.Count, closes.Reader.Count));
    }

    [Fact]
    public async Task Cancels_the_attempt_in_flight_when_its_token_is_cancelled()
    {
        using var listener = new Listener(IPAddress.Loopback);
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        await using var client = new WebSocketTransportClient();

        await ConnectRefused(client, listener);

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), CancellationToken = source.Token });
        // the attempt's handshake, which the listener never answers
        var (peer, _) = await listener.Next();

        using (peer)
        {
            await source.CancelAsync();

            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return reconnecting.WaitAsync(Patience, Cancelled);
            });
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            Assert.True(await IsClosed(peer));
            Assert.False(listener.IsPending);
        }
    }

    [Fact]
    public async Task Cancels_a_reconnection_whose_last_attempt_closes_before_cancellation_is_checked()
    {
        using var source = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var closes = ClosesOf(_client);
        var errors = new List<Exception>();

        _client.Error += errors.Add;
        await _client.Connect(Target with { CancellationToken = Cancelled });

        var replaced = await Next(_connections);
        Task? closing = null;
        var attempts = 0;

        _client.Opened += () =>
        {
            attempts += 1;
            Assert.Equal(ReadyState.Open, _client.ReadyState);
            closing = _client.CloseConnection(new TransportClientDisconnectOptions { IsQuick = true });
            Assert.True(closing.IsCompletedSuccessfully);
            source.Cancel();
        };

        var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return _client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 1, CancellationToken = source.Token }).WaitAsync(Patience, Cancelled);
        });

        Assert.NotNull(closing);
        await closing;

        var opened = await Next(_connections);
        var ended = new HashSet<string> { (await Next(_closes)).ConnectionHandle, (await Next(_closes)).ConnectionHandle };

        Assert.Equal("the reconnection was cancelled", cancelled.Message);
        Assert.Equal(source.Token, cancelled.CancellationToken);
        Assert.Equal(1, attempts);
        Assert.Equal(ReadyState.Closed, _client.ReadyState);
        Assert.Equal((true, true), await Next(closes));
        Assert.Equal(0, closes.Reader.Count);
        Assert.Equal(new HashSet<string> { replaced, opened }, ended);
        Assert.Empty(_server.ConnectionHandles);
        Assert.Empty(errors);
    }

    [Fact]
    public async Task Disconnects_and_throws_an_OperationCanceledException_when_cancelled_once_its_attempt_opened()
    {
        using var source = new CancellationTokenSource();
        var closes = ClosesOf(_client);

        await _client.Connect(Target with { CancellationToken = Cancelled });

        var replaced = await Next(_connections);

        // right after the attempt opened, as the TypeScript side's test cancels from its connect
        _client.Opened += () =>
        {
            source.Cancel();
        };

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return _client.Reconnect(new TransportClientReconnectOptions { Delay = DelayOf(TimeSpan.Zero), CancellationToken = source.Token }).WaitAsync(Patience, Cancelled);
        });

        var opened = await Next(_connections);

        Assert.Equal(ReadyState.Closed, _client.ReadyState);
        // the close of the disconnect, and none for the connection replaced
        Assert.Equal((true, false), await Next(closes));
        Assert.True(closes.Reader.Count == 0);
        Assert.Equal(
            new HashSet<string> { replaced, opened },
            new HashSet<string> { (await Next(_closes)).ConnectionHandle, (await Next(_closes)).ConnectionHandle });
    }

    [Fact]
    public async Task Throws_a_ReconnectException_from_what_its_socket_threw_when_the_server_is_gone()
    {
        var offered = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);
        var reentered = false;
        _client.Close += (_, _) =>
        {
            if (!reentered)
            {
                reentered = true;
                offered.TrySetResult(_client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 1 }));
            }
        };
        await _client.Connect(Target with { CancellationToken = Cancelled });
        await Next(_connections);
        await _server.Stop().WaitAsync(Patience, Cancelled);
        var reconnecting = await offered.Task.WaitAsync(Patience, Cancelled);
        var failure = await Assert.ThrowsAsync<ReconnectException>(() => { return reconnecting.WaitAsync(Patience, Cancelled); });

        Assert.IsType<WebSocketException>(failure.InnerException);
        Assert.Equal(ReadyState.Closed, _client.ReadyState);
    }

    [Fact]
    public async Task Rejects_with_a_reconnect_error_caused_by_a_connect_error_when_the_server_is_gone()
    {
        using var refused = new ClosedPort();
        var closed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        _client.Close += (_, _) =>
        {
            closed.TrySetResult();
        };
        await _client.Connect(Target with { CancellationToken = Cancelled });
        await Next(_connections);
        await _server.Stop().WaitAsync(Patience, Cancelled);
        await closed.Task.WaitAsync(Patience, Cancelled);
        await Assert.ThrowsAsync<WebSocketException>(() =>
        {
            return _client.Connect(Target with { Port = refused.Port, CancellationToken = Cancelled });
        });

        var thrown = await Assert.ThrowsAsync<ReconnectException>(() =>
        {
            return _client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 2, Delay = new TransportClientReconnectDelay(TimeSpan.FromMilliseconds(10)) }).WaitAsync(Patience, Cancelled);
        });

        Assert.IsType<WebSocketException>(thrown.InnerException);
        Assert.Equal(ReadyState.Closed, _client.ReadyState);
    }

    [Fact]
    public async Task Delivers_binary_as_bytes()
    {
        var heard = Channel.CreateUnbounded<TransportMessage>();
        _server.Message += (message, _) =>
        {
            heard.Writer.TryWrite(message);
        };
        await _client.Connect(Target with { CancellationToken = Cancelled });
        await _client.Send(new TransportMessage("hello"u8.ToArray(), false)).WaitAsync(Patience, Cancelled);

        var message = await Next(heard);

        Assert.Equal("hello"u8.ToArray(), message.Bytes.ToArray());
        Assert.False(message.IsText);
    }

    [Fact]
    public async Task Rejects_with_a_ready_state_error_before_connecting()
    {
        var refused = await Assert.ThrowsAsync<ReadyStateException>(() =>
        {
            return _client.CloseConnection();
        });

        Assert.Equal(ReadyState.Uninitialized, refused.Got);
    }

    [Fact]
    public async Task Rejects_with_a_ready_state_error_on_a_closed_connection()
    {
        await _client.Connect(Target with { CancellationToken = Cancelled });
        await _client.CloseConnection().WaitAsync(Patience, Cancelled);
        var refused = await Assert.ThrowsAsync<ReadyStateException>(() =>
        {
            return _client.CloseConnection();
        });

        Assert.Equal(ReadyState.Closed, refused.Got);
    }

    // a client under the TLS given, to the front's port, which hears one message each way with the
    // plain server behind it
    private async Task OneEachWay((WebSocketTransportClient Client, int Port) connected, bool isSecured)
    {
        var (client, port) = connected;
        var heard = Channel.CreateUnbounded<(TransportMessage Message, string ConnectionHandle)>();
        var messages = Channel.CreateUnbounded<TransportMessage>();
        Action<TransportMessage, string> listener = (message, connectionHandle) =>
        {
            heard.Writer.TryWrite((message, connectionHandle));
        };

        client.Message += (message) =>
        {
            messages.Writer.TryWrite(message);
        };
        _server.Message += listener;

        try
        {
            await client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = port, Secured = isSecured, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            await client.Send(new TransportMessage("hello"u8.ToArray(), false)).WaitAsync(Patience, Cancelled);

            var (message, connectionHandle) = await Next(heard);

            Assert.Equal("hello", Encoding.UTF8.GetString(message.Bytes.Span));
            await _server.Send(new TransportMessage("again"u8.ToArray(), false), connectionHandle).WaitAsync(Patience, Cancelled);
            Assert.Equal("again", Encoding.UTF8.GetString((await Next(messages)).Bytes.Span));
            Assert.True(client.IsSecure);
            await client.CloseConnection().WaitAsync(Patience, Cancelled);
        }
        finally
        {
            _server.Message -= listener;
        }
    }

    // spec 15.39
    [Fact]
    public async Task Connects_presenting_a_client_certificate_under_an_intermediate_to_a_server_that_requires_one_trusting_the_server_by_the_authorities_it_is_given_over_TLS_1_2_and_TLS_1_3()
    {
        foreach (var protocol in new[] { SslProtocols.Tls12, SslProtocols.Tls13 })
        {
            await using var front = TlsFront.Start(_port, new TlsFrontOptions { Protocol = protocol });
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Tls = Pki.Client() });

            await OneEachWay((client, front.Port), true);
        }
    }

    // spec 15.39
    [Fact]
    public async Task Fails_its_connect_presenting_a_client_certificate_its_server_does_not_trust_or_none_over_TLS_1_2_and_TLS_1_3()
    {
        var stranger = Pki.Client() with { Certificate = Pki.Read("stranger-client.pem"), Key = Pki.Read("stranger-client.key") };
        var none = new TlsOptions { Authorities = Pki.Read("root.pem") };

        foreach (var protocol in new[] { SslProtocols.Tls12, SslProtocols.Tls13 })
        {
            await using var front = TlsFront.Start(_port, new TlsFrontOptions { Protocol = protocol });

            foreach (var tls in new[] { stranger, none })
            {
                await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Tls = tls });

                // * under TLS 1.3 its upgrade may already be written as its server's refusal comes
                await Assert.ThrowsAnyAsync<Exception>(() =>
                {
                    return client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = front.Port, Secured = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                });
                Assert.Equal(ReadyState.Closed, client.ReadyState);
            }
        }
    }

    // spec 15.39
    [Fact]
    public async Task Fails_its_connect_to_a_server_under_no_authority_it_trusts_given_or_of_its_platform()
    {
        foreach (var (serving, tls) in new[]
        {
            ("stranger-server", Pki.Client()),
            ("server", Pki.Client() with { Authorities = null }),
        })
        {
            await using var front = TlsFront.Start(_port, new TlsFrontOptions { Serving = serving });
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Tls = tls });

            var refused = await Assert.ThrowsAnyAsync<Exception>(() =>
            {
                return client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = front.Port, Secured = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            // * and says it, where the platform's own words send to the inner exception
            Assert.EndsWith($": {refused.GetBaseException().Message}", refused.Message, StringComparison.Ordinal);
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
    }

    // spec 15.39
    [Fact]
    public async Task Connects_to_a_server_by_a_host_its_certificate_names_and_fails_its_connect_by_one_it_does_not()
    {
        var trusting = new TlsOptions { Authorities = Pki.Read("root.pem") };

        // ! TLS 1.3 first: on Windows, after TLS 1.2 to a host, a client given authorities alone is
        // refused by a front of TLS 1.3 alone at that host, its alert ProtocolVersion
        foreach (var protocol in new[] { SslProtocols.Tls13, SslProtocols.Tls12 })
        {
            // * each leaf names one host alone, which takes it, and the other host of the same front refuses it
            foreach (var (serving, named, other) in new[] { ("named-server", "localhost", "127.0.0.1"), ("addressed-server", "127.0.0.1", "localhost") })
            {
                await using var front = TlsFront.Start(_port, new TlsFrontOptions { IsRequiring = false, Protocol = protocol, Serving = serving });
                await using var taken = new WebSocketTransportClient(new WebSocketTransportClientOptions { Tls = trusting });

                await taken.Connect(new WebSocketTransportClientConnectOptions { Host = named, Port = front.Port, Secured = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                Assert.True(taken.IsSecure);
                await taken.CloseConnection().WaitAsync(Patience, Cancelled);

                await using var refused = new WebSocketTransportClient(new WebSocketTransportClientOptions { Tls = trusting });

                await Assert.ThrowsAnyAsync<Exception>(() =>
                {
                    return refused.Connect(new WebSocketTransportClientConnectOptions { Host = other, Port = front.Port, Secured = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                });
                Assert.Equal(ReadyState.Closed, refused.ReadyState);
            }
        }
    }

    // spec 13.4, 15.2
    // docs/support.md
    [Fact]
    public async Task Dials_a_port_that_Fetch_blocks_as_its_platform_does()
    {
        using var listener = BlockedPorts.Listen();
        await using var client = new WebSocketTransportClient();
        var accepting = listener.AcceptTcpClientAsync(Cancelled).AsTask();
        var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = ((IPEndPoint)listener.LocalEndpoint).Port, CancellationToken = Cancelled });

        // reached: its peer closes the socket at once
        (await accepting.WaitAsync(Patience, Cancelled)).Dispose();
        await Assert.ThrowsAnyAsync<Exception>(() =>
        {
            return connecting.WaitAsync(Patience, Cancelled);
        });
    }

    [Fact]
    public async Task Opens_over_wss_on_the_loopback_behind_a_server_that_prefers_HTTP_2_and_upgrades_over_HTTP_1_1()
    {
        using var certificate = Pki.Serving("server");
        var builder = WebApplication.CreateSlimBuilder();
        var protocols = new ConcurrentQueue<string>();

        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel((options) =>
        {
            options.Listen(IPAddress.Loopback, 0, (listen) =>
            {
                listen.Protocols = HttpProtocols.Http1AndHttp2;
                listen.UseHttps(certificate);
            });
        });
        await using var application = builder.Build();

        application.UseWebSockets();
        application.Run(async (context) =>
        {
            protocols.Enqueue(context.Request.Protocol);

            using var socket = await context.WebSockets.AcceptWebSocketAsync();

            await socket.ReceiveAsync(new byte[16], context.RequestAborted);
            await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", context.RequestAborted);
        });
        await application.StartAsync(Cancelled);

        foreach (var host in new[] { "localhost", "127.0.0.1" })
        {
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Tls = new TlsOptions { Authorities = Pki.Read("root.pem") } });

            await client.Connect(new WebSocketTransportClientConnectOptions { Host = host, Port = new Uri(application.Urls.Single()).Port, Secured = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            Assert.Equal((host, ReadyState.Open, true), (host, client.ReadyState, client.IsSecure));
            await client.CloseConnection().WaitAsync(Patience, Cancelled);
        }

        Assert.Equal(["HTTP/1.1", "HTTP/1.1"], protocols);
    }

    // spec 15.39
    [Fact]
    public async Task Connects_in_the_clear_with_tls_given_which_a_secured_connect_alone_uses()
    {
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Tls = Pki.Client() });

        // * to a host on the loopback, which is secure in the clear (spec 13.4)
        await OneEachWay((client, _port), false);
    }

    // spec 15.39
    [Fact]
    public async Task Refuses_tls_beside_what_it_is_given_that_keeps_a_TLS_of_its_own()
    {
        using var handler = new SocketsHttpHandler { AllowAutoRedirect = false };
        var refusal = Assert.Throws<ArgumentException>(() =>
        {
            return new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = handler, Tls = Pki.Client() });
        });

        Assert.Equal(("options", "tls is refused beside a Handler, which keeps a TLS of its own"), (refusal.ParamName, refusal.Message.Split(" (Parameter", 2)[0]));

        // * a tls of no member is none, taken beside it
        await using var taken = new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = handler, Tls = new TlsOptions() });

        Assert.Equal(ReadyState.Uninitialized, taken.ReadyState);
    }

    // one behaviour, whatever the transport (decision 0063)

    private sealed class Benches : IClientBenches
    {
        public async Task<ClientBench> Live(TimeProvider clock)
        {
            var server = new WebSocketTransportServer();
            var listening = await server.Start(new TransportServerStartOptions { Address = Host, FindOpenPort = true, CancellationToken = Cancelled });

            return Of(new WebSocketTransportClientOptions { Clock = clock }, new BenchEnds
            {
                Port = listening.Port,
                Server = server,
                Release = () =>
                {
                    return server.DisposeAsync().AsTask();
                },
            });
        }

        public Task<ClientBench> Silent(TimeProvider clock)
        {
            var silent = new SilentListener();

            return Task.FromResult(Of(new WebSocketTransportClientOptions { Clock = clock }, new BenchEnds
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

        // a client whose upgrade goes through the handler given, to no server
        public static ClientBench Over(HttpMessageHandler handler)
        {
            return Of(new WebSocketTransportClientOptions { Handler = handler }, new BenchEnds
            {
                Port = 8_080,
                Release = () =>
                {
                    return Task.CompletedTask;
                },
            });
        }

        private static ClientBench Of(WebSocketTransportClientOptions options, BenchEnds ends)
        {
            var client = new WebSocketTransportClient(options);

            return new ClientBench(client, new ClientBenchOptions
            {
                State = () =>
                {
                    return client.ReadyState;
                },
                Connect = (call) =>
                {
                    return client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = ends.Port, Timeout = call.Timeout, CancellationToken = call.Token });
                },
                DisposedAs = typeof(WebSocketException),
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
    public async Task Closes_what_the_last_attempt_of_a_reconnection_opened_as_it_was_ended_and_nothing_its_client_opened_since()
    {
        await ClientContract.ClosesWhatTheLastAttemptOpened(new Benches());

        // its server withholds its Close: the reconnection settles while the client still closes
        using var listener = new Listener(IPAddress.Loopback);
        using var source = new CancellationTokenSource();
        var clock = new HookedClock(TimeProvider.System);
        await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Clock = clock });
        var closes = ClosesOf(client);
        var target = new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, Timeout = ClientBench.Opening, CancellationToken = Cancelled };
        var peers = new List<IDisposable>();
        Task? closing = null;

        try
        {
            var connecting = client.Connect(target);

            await Answered();
            await connecting.WaitAsync(Patience, Cancelled);
            clock.LetGo = (due) =>
            {
                if (due == ClientBench.Opening && client.ReadyState == ReadyState.Open)
                {
                    clock.LetGo = null;
                    closing = client.CloseConnection();
                    source.Cancel();
                }
            };

            var reconnecting = client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 1, CancellationToken = source.Token });
            var withholding = await Answered();

            Assert.Equal("the reconnection was cancelled", (await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return reconnecting.WaitAsync(Patience, Cancelled);
            })).Message);
            Assert.NotNull(closing);
            Assert.Equal((ReadyState.Closing, false), (client.ReadyState, closing.IsCompleted));
            Assert.Equal("the transport client is already closing", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
            {
                return client.Connect(target);
            })).Message);

            Assert.Equal(WebSocketMessageType.Close, (await withholding.ReceiveAsync(new byte[16], Cancelled).WaitAsync(Patience, Cancelled)).MessageType);
            await withholding.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Cancelled);
            await closing.WaitAsync(Patience, Cancelled);
            Assert.Equal((true, false), await Next(closes));

            // opened since, and kept
            var again = client.Connect(target);

            await Answered();
            await again.WaitAsync(Patience, Cancelled);
            await Quiet();
            Assert.Equal((ReadyState.Open, 0), (client.ReadyState, closes.Reader.Count));
        }
        finally
        {
            // ! let go of before the client's dispose, which would wait on servers that answer nothing
            foreach (var peer in peers)
            {
                peer.Dispose();
            }
        }

        async Task<WebSocket> Answered()
        {
            var (peer, head) = await listener.Next();
            var server = await Listener.Answer(peer, head);

            peers.Add(server);
            peers.Add(peer);

            return server;
        }
    }

    // spec 15.15
    [Fact]
    public Task Fails_a_connect_whose_timeout_its_clock_cannot_arm_its_client_closed_its_server_never_reached()
    {
        return ClientContract.FailsAConnectItsClockCannotArm(new Benches());
    }

    // spec 15.15
    [Fact]
    public async Task Fails_a_connect_by_the_first_of_its_ends_to_come_cancelled_disposed_or_timed_out()
    {
        await ClientContract.FailsByTheFirstOfItsEnds(new Benches());

        // disposed by another thread over the first 200 µs of its connect. Which step of it a round
        // meets is a matter of chance, and none of them words the dispose otherwise.
        // ! an authority of its own: an empty TlsOptions counts as none, and its client then shares
        // the invoker every client has, which no dispose lets go of
        var tls = new TlsOptions { Authorities = Pki.Read("root.pem") };
        const int Rounds = 1_000;

        // ! a place for each round: a server that lets go of them late refuses the next 503, its
        // address's bound met, and that refusal then comes before the dispose
        await using var server = new WebSocketTransportServer(new WebSocketTransportServerOptions { MaximumConnectionsPerAddress = Rounds });
        var target = Target with { Port = (await server.Start(new TransportServerStartOptions { Address = Host, FindOpenPort = true, CancellationToken = Cancelled })).Port, CancellationToken = Cancelled };

        for (var round = 0; round < Rounds; round += 1)
        {
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Tls = tls });
            using var ready = new Barrier(2);
            var after = TimeSpan.FromMicroseconds(round % 200);
            var connecting = Task.Run(
                () =>
                {
                    ready.SignalAndWait(Cancelled);

                    return client.Connect(target);
                },
                Cancelled);
            var disposing = Task.Run(
                async () =>
                {
                    ready.SignalAndWait(Cancelled);

                    var since = Stopwatch.GetTimestamp();

                    while (Stopwatch.GetElapsedTime(since) < after)
                    {
                        Thread.SpinWait(1);
                    }

                    await client.DisposeAsync();
                },
                Cancelled);

            await disposing.WaitAsync(Patience, Cancelled);

            var failure = await Record.ExceptionAsync(() =>
            {
                return connecting.WaitAsync(Patience, Cancelled);
            });

            if (failure is ObjectDisposedException)
            {
                // the dispose came before it: refused, nothing moved
                Assert.Equal("the transport client is disposed", failure.Message);
            }
            else if (failure is not null)
            {
                Assert.Equal((typeof(WebSocketException), "the transport client was disposed as it connected"), (failure.GetType(), failure.Message));
                Assert.Null(failure.InnerException);
            }

            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
    }

    // spec 15.15
    [Fact]
    public async Task Keeps_the_refusal_a_connect_already_read_when_its_client_is_disposed_after_it()
    {
        // the invoker every client shares, then one of its own, which its dispose lets go of
        foreach (var tls in new[] { null, new TlsOptions { Authorities = Pki.Read("root.pem") } })
        {
            using var listener = new Listener(IPAddress.Loopback);
            await using var client = new WebSocketTransportClient(new WebSocketTransportClientOptions { Tls = tls });
            var continuations = new HeldContinuations((Patience, Cancelled));
            var connecting = continuations.Begin(() =>
            {
                return client.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = listener.Port, CancellationToken = Cancelled });
            });
            var (peer, _) = await listener.Next();

            await Listener.Refuse(peer, 403);

            // the turn that reads the refusal, held while its client is disposed
            var reads = await continuations.Next();
            var disposing = client.DisposeAsync().AsTask();

            reads();
            await continuations.Until(connecting);

            Assert.StartsWith("the server refused the upgrade: 403", (await Assert.ThrowsAsync<WebSocketException>(() =>
            {
                return connecting;
            })).Message, StringComparison.Ordinal);
            await disposing.WaitAsync(Patience, Cancelled);
            Assert.Equal(ReadyState.Closed, client.ReadyState);
        }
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

    [Fact]
    public async Task Refuses_a_text_message_before_it_goes_its_connection_kept_spec_15_2()
    {
        var heard = Channel.CreateUnbounded<TransportMessage>();
        var text = new TransportMessage("text"u8.ToArray(), true);

        _server.Message += (message, _) =>
        {
            heard.Writer.TryWrite(message);
        };
        await _client.Connect(Target with { CancellationToken = Cancelled });

        Assert.Equal("a WebSocket connection carries envelopes, as bytes (Parameter 'message')", (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return _client.Send(text).WaitAsync(Patience, Cancelled);
        })).Message);

        // the bytes sent next come first and alone
        await _client.Send(new TransportMessage("bytes"u8.ToArray(), false)).WaitAsync(Patience, Cancelled);

        var first = await Next(heard);

        Assert.Equal(("bytes", false), (Encoding.ASCII.GetString(first.Bytes.Span), first.IsText));
        Assert.Equal((ReadyState.Open, 0), (_client.ReadyState, heard.Reader.Count));

        // its state judged first
        await _client.CloseConnection().WaitAsync(Patience, Cancelled);
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return _client.Send(text).WaitAsync(Patience, Cancelled);
        });
    }

    [Fact]
    public Task A_dispose_settles_though_a_callback_on_its_connect_s_token_throws()
    {
        return ClientContract.DisposedWhateverItsHandlerRegistered(Benches.Over);
    }
}
