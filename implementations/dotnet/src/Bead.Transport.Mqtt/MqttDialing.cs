using System.Buffers;
using System.Buffers.Binary;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using MQTTnet;
using MQTTnet.Channel;

namespace Bead.Transport.Mqtt;

/// <summary>
/// The connect of a link over TCP, <c>mqtt</c> or <c>mqtts</c>: its broker's name raced (RFC 8305), a
/// localhost name connected to the loopback itself, asking no resolver (spec 13.4). MQTTnet layers
/// its TLS on the stream, its broker's name the server name.
/// </summary>
internal sealed class RacingStreamProvider : IMqttClientStreamProvider
{
    // the socket's settings, MQTTnet's own TCP channel's defaults
    private static readonly MqttClientTcpOptions Defaults = new();

    // the platform's clock its adapter holds, which its race runs on
    private readonly TimeProvider _platform;

    /// <summary>The one every link of an adapter shares, its race on <paramref name="platform"/>, the adapter's platform clock.</summary>
    public RacingStreamProvider(TimeProvider platform)
    {
        _platform = platform;
    }

    // one attempt at an address, its socket set before it connects, as MQTTnet's own channel sets it
    private static async Task<Socket> Attempt(IPEndPoint endPoint, CancellationToken cancellationToken)
    {
        // ! its buffers sized before it connects: shrunk on a connected socket, they stalled a
        // transfer of 3 MiB on Linux for good
        var socket = new Socket(endPoint.AddressFamily, SocketType.Stream, ProtocolType.Tcp)
        {
            // ! its close a reset, as MQTTnet's own channel closes it
            LingerState = Defaults.LingerState,
            NoDelay = Defaults.NoDelay,
            ReceiveBufferSize = Defaults.BufferSize,
            SendBufferSize = Defaults.BufferSize,
        };

        try
        {
            await socket.ConnectAsync(endPoint, cancellationToken).ConfigureAwait(false);

            return socket;
        }
        catch
        {
            socket.Dispose();

            throw;
        }
    }

    /// <summary>A stream that owns the socket of the first attempt that connects to <paramref name="brokerEndPoint"/>.</summary>
    public async Task<Stream> ConnectAsync(EndPoint brokerEndPoint, CancellationToken cancellationToken)
    {
        var target = brokerEndPoint switch
        {
            DnsEndPoint named => named,
            IPEndPoint address => new DnsEndPoint(address.Address.ToString(), address.Port),
            _ => throw new NotSupportedException($"a link connects to a name or an address, not {brokerEndPoint?.GetType().Name}"),
        };
        var socket = await HappyEyeballs.ConnectAsync(target, new HappyEyeballsOptions
        {
            Connect = Attempt,
            Clock = _platform,
            CancellationToken = cancellationToken,
        }).ConfigureAwait(false);

        return new NetworkStream(socket, ownsSocket: true);
    }
}

/// <summary>
/// What every channel over a WebSocket of an adapter is made with: its race's clock, its TLS and
/// what keeps its closing handshake.
/// </summary>
internal sealed record WebSocketChannelOptions
{
    /// <summary>The adapter's platform clock, which its race and its close bound run on.</summary>
    public required TimeProvider Platform { get; init; }

    /// <summary>The closing handshakes the adapter's dispose ends and awaits, and their bound.</summary>
    public required WebSocketClosings Closings { get; init; }

    /// <summary>The adapter's TLS under <c>wss</c>, its options made anew for each channel's handler; none without it.</summary>
    public TlsCredentials? Tls { get; init; }
}

/// <summary>
/// The closing handshakes of an adapter's WebSockets still running, each on its own once its link
/// ended: the adapter's dispose ends them and awaits them, and one that starts after it starts
/// ended.
/// </summary>
internal sealed class WebSocketClosings(TimeSpan closeTimeout) : IDisposable
{
    private readonly Lock _gate = new();
    private readonly CancellationTokenSource _ending = new();
    private readonly List<Task> _running = [];
    private bool _isEnded;

    /// <summary>How long a closing handshake lasts at most from its close, or from its broker's that it answered.</summary>
    public TimeSpan CloseTimeout
    {
        get
        {
            return closeTimeout;
        }
    }

    /// <summary>
    /// Runs <paramref name="closing"/> under the token that ends it, kept until it ends; once these
    /// ended, under a token cancelled already.
    /// </summary>
    public Task Run(Func<CancellationToken, Task> closing)
    {
        lock (_gate)
        {
            if (_isEnded)
            {
                return closing(new CancellationToken(canceled: true));
            }

            _running.RemoveAll((running) =>
            {
                return running.IsCompleted;
            });

            var started = closing(_ending.Token);

            _running.Add(started);

            return started;
        }
    }

    /// <summary>Ends every closing handshake still running, and awaits them.</summary>
    public async Task EndAsync()
    {
        Task[] running;

        lock (_gate)
        {
            _isEnded = true;
            running = [.. _running];
            _running.Clear();
        }

        await _ending.CancelAsync().ConfigureAwait(false);
        await Task.WhenAll(running).ConfigureAwait(false);
    }

    /// <inheritdoc/>
    public void Dispose()
    {
        _ending.Dispose();
    }
}

/// <summary>
/// The channel of a link over a WebSocket, <c>ws</c> or <c>wss</c>: its upgrade sent through a
/// handler of its own, which races its broker's name and connects a host on the loopback to the
/// loopback itself, through no proxy (spec 13.4), under the adapter's TLS. Once its 101 was read it
/// sends one close (RFC 6455 §7.4.1): its broker's answered at once with its code and reason
/// (§5.5.1), 1000 otherwise. Its closing handshake then reads on to its broker's close and the end
/// of its connection, handing nothing on (§7.1.1), within the close bound.
/// </summary>
internal sealed class RacingWebSocketChannel(MqttClientWebSocketOptions options, WebSocketChannelOptions settings) : IMqttChannel
{
    // what its broker's frames are read into once MQTTnet reads no more
    private const int DrainBytes = 4_096;

    // a DISCONNECT's first byte, its packet type and its reserved flags (MQTT 5.0 §3.14.1)
    private const int DisconnectHeader = MqttPackets.Disconnect << MqttPackets.PacketTypeShift;

    // the close it sends of its own (RFC 6455 §7.4.1)
    private static readonly (WebSocketCloseStatus Code, string Reason) NormalClose = (WebSocketCloseStatus.NormalClosure, "");

    private readonly Lock _gate = new();

    private ClientWebSocket? _socket;
    private WebSocketWire? _wire;

    // the handler of its upgrade, its own, and the socket under it, which its closing handshake
    // half-closes
    private HttpMessageInvoker? _upgrading;
    private Socket? _tcp;

    // its last read of its socket, which a cancelled read leaves to run
    private Task<ValueWebSocketReceiveResult>? _receiving;

    // the close bound, armed once, as its close goes or answers its broker's
    private CancellationTokenSource? _bound;

    // its end, once: its closing handshake, or its socket ended at once where it owes no close
    private Task? _closing;

    // the first byte of the packet it is writing, none between two packets
    private int _packetHeader = -1;

    // whether its stop asked for its DISCONNECT, whether that DISCONNECT went whole, and its stop's
    // bound
    private bool _isDisconnecting;
    private bool _isDisconnectWent;
    private CancellationToken _stop;

    /// <inheritdoc/>
    public X509Certificate2 ClientCertificate
    {
        get
        {
            return null!;
        }
    }

    /// <inheritdoc/>
    public EndPoint RemoteEndPoint
    {
        get
        {
            return null!;
        }
    }

    /// <inheritdoc/>
    public EndPoint LocalEndPoint
    {
        get
        {
            return null!;
        }
    }

    /// <inheritdoc/>
    public bool IsSecureConnection
    {
        get
        {
            return options.Uri.StartsWith("wss://", StringComparison.OrdinalIgnoreCase);
        }
    }

    // the socket it reads and writes through, once connected
    private ClientWebSocket Connected
    {
        get
        {
            return _socket ?? throw new InvalidOperationException("the WebSocket of the link is not connected");
        }
    }

    /// <summary>
    /// Connects its WebSocket through a handler of its own, offering its subprotocols with its
    /// request headers and its keep-alive, as MQTTnet's own channel sets them.
    /// </summary>
    public async Task ConnectAsync(CancellationToken cancellationToken)
    {
        // ! beside an invoker, a ClientWebSocket's proxy, credentials, cookies, certificates and
        // validation callback each throw: the handler holds them
        var socket = new ClientWebSocket();
        var dialing = HappyEyeballs.ConnectCallbackOn(settings.Platform);

        // * a handler of its own: no connection of its pooled for another link, no cookie, no
        // redirect followed, a host on the loopback connected to the loopback itself through no
        // proxy, and under wss the adapter's TLS, which judges its broker's name and its authorities
        // as over TCP (spec 13.4, 15.39)
        var upgrading = new HttpMessageInvoker(new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            ConnectCallback = async (context, token) =>
            {
                var stream = await dialing(context, token).ConfigureAwait(false);

                _tcp = (stream as NetworkStream)?.Socket;

                return stream;
            },
            PooledConnectionLifetime = TimeSpan.Zero,
            Proxy = LoopbackBypassProxy.Instance,
            UseCookies = false,
            SslOptions = settings.Tls?.SslOptions() ?? new SslClientAuthenticationOptions(),
        });

        try
        {
            foreach (var protocol in options.SubProtocols ?? [])
            {
                socket.Options.AddSubProtocol(protocol);
            }

            foreach (var header in options.RequestHeaders ?? new Dictionary<string, string>())
            {
                socket.Options.SetRequestHeader(header.Key, header.Value);
            }

            if (options.KeepAliveInterval != WebSocket.DefaultKeepAliveInterval)
            {
                socket.Options.KeepAliveInterval = options.KeepAliveInterval;
            }

            using var upgrade = new WireUpgrade(upgrading);
            using var invoker = new HttpMessageInvoker(upgrade, disposeHandler: false);

            await socket.ConnectAsync(new Uri(options.Uri), invoker, cancellationToken).ConfigureAwait(false);

            var wire = upgrade.Wire ?? throw new WebSocketException(WebSocketError.NotAWebSocket, "the upgrade of the link's WebSocket was not answered with a 101");

            lock (_gate)
            {
                // ! let go of as it connected: its link ended meanwhile
                ObjectDisposedException.ThrowIf(_closing is not null, this);

                _socket = socket;
                _wire = wire;
                _upgrading = upgrading;
            }
        }
        catch
        {
            socket.Dispose();
            upgrading.Dispose();

            throw;
        }
    }

    /// <summary>
    /// Marks its stop's DISCONNECT asked, before it goes: nothing it reads is answered then but with
    /// 1000, and once that DISCONNECT went its closing handshake runs under <paramref name="stop"/>,
    /// its stop's bound, as well.
    /// </summary>
    public void Disconnecting(CancellationToken stop)
    {
        lock (_gate)
        {
            _isDisconnecting = true;
            _stop = stop;
        }
    }

    /// <summary>
    /// Ends it, as its dispose does: its stop's, once its DISCONNECT went, settles at the end of its
    /// closing handshake; every other returns at once, its closing handshake left to run. MQTTnet's
    /// own bound, <paramref name="cancellationToken"/>, runs on the system's clock and bounds
    /// nothing here.
    /// </summary>
    public async Task DisconnectAsync(CancellationToken cancellationToken)
    {
        bool isStopped;

        lock (_gate)
        {
            isStopped = _isDisconnectWent;
        }

        var closing = HandOff();

        if (isStopped)
        {
            await closing.ConfigureAwait(false);
        }
    }

    /// <inheritdoc/>
    public async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        Task<ValueWebSocketReceiveResult> receiving;

        lock (_gate)
        {
            // ! its closing handshake reads alone once it started: a second read would throw
            if (_closing is not null)
            {
                return 0;
            }

            receiving = Receive(buffer.AsMemory(offset, count));
        }

        var received = await receiving.WaitAsync(cancellationToken).ConfigureAwait(false);

        return received.Count;
    }

    /// <inheritdoc/>
    public async Task WriteAsync(ReadOnlySequence<byte> buffer, bool isEndOfPacket, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        if (_packetHeader < 0 && !buffer.IsEmpty)
        {
            _packetHeader = buffer.FirstSpan[0];
        }

        var left = buffer.Length;

        try
        {
            foreach (var segment in buffer)
            {
                left -= segment.Length;

                await Connected.SendAsync(segment, WebSocketMessageType.Binary, isEndOfPacket && left == 0, cancellationToken).ConfigureAwait(false);
            }
        }
        catch
        {
            _packetHeader = -1;

            throw;
        }

        if (isEndOfPacket)
        {
            lock (_gate)
            {
                // * its stop's DISCONNECT, whole on its connection: its close follows it
                _isDisconnectWent |= _isDisconnecting && _packetHeader == DisconnectHeader;
            }

            _packetHeader = -1;
        }
    }

    /// <summary>Ends it as <see cref="DisconnectAsync"/> does, at once: a closing handshake started runs on.</summary>
    public void Dispose()
    {
        _ = HandOff();
    }

    // its end, once, whether MQTTnet's disconnect or its dispose comes first: its closing handshake
    // started where it owes a close or awaits its broker's, its socket ended at once where it owes
    // none
    private Task HandOff()
    {
        lock (_gate)
        {
            if (_closing is { } closing)
            {
                return closing;
            }

            if (_socket is not { } socket || _wire is not { } wire)
            {
                return _closing = Task.CompletedTask;
            }

            // ! no close where its connection or its WebSocket failed, nor where its stop's
            // DISCONNECT is still unwritten: a close would end a packet cut short
            if (wire.IsBroken || socket.State is not (WebSocketState.Open or WebSocketState.CloseReceived) || (_isDisconnecting && !_isDisconnectWent))
            {
                End();

                return _closing = Task.CompletedTask;
            }

            var stop = _isDisconnectWent ? _stop : CancellationToken.None;

            return _closing = settings.Closings.Run((ending) =>
            {
                return Closing((ending, stop));
            });
        }
    }

    // its closing handshake (RFC 6455 §7.1.1): its close of 1000 where none went, its broker's frames
    // read and dropped to its broker's close, its writing then ended over ws, and its connection read
    // to its end; within the close bound, the adapter's dispose and, once its DISCONNECT went, its
    // stop's bound
    private async Task Closing((CancellationToken Ending, CancellationToken Stop) bounds)
    {
        // ! on its own, never under the gate of what handed it its socket
        await Task.Yield();

        var socket = Connected;
        var drained = new byte[DrainBytes];

        try
        {
            // ! its close under every bound too: a write that blocks would hold the adapter's dispose
            using var bounded = CancellationTokenSource.CreateLinkedTokenSource(Bound().Token, bounds.Ending, bounds.Stop);

            if (socket.State == WebSocketState.Open)
            {
                await Close(NormalClose, bounded.Token).ConfigureAwait(false);
            }

            // * its broker's close read through its WebSocket, by the read under way where one runs,
            // never beside it
            while (NextRead(drained) is { } receiving)
            {
                await receiving.WaitAsync(bounded.Token).ConfigureAwait(false);
            }

            if (socket.State != WebSocketState.CloseReceived)
            {
                return;
            }

            bool isDisconnecting;
            lock (_gate)
            {
                isDisconnecting = _isDisconnecting;
            }

            // * its broker's close is answered here, apart from the read that tells MQTTnet its
            // link ended. Its stop, or a close with no status, is answered with 1000 (§5.5.1).
            var code = socket.CloseStatus;
            var answer = isDisconnecting || code is null or WebSocketCloseStatus.Empty
                ? NormalClose
                : (code.Value, socket.CloseStatusDescription ?? "");
            await Close(answer, bounded.Token).ConfigureAwait(false);

            // * both closes passed: its writing ended where it holds its TCP socket, as RFC 6455
            // §7.1.1's shutdown(SHUT_WR) does
            if (!IsSecureConnection)
            {
                _tcp?.Shutdown(SocketShutdown.Send);
            }

            // ! a WebSocket reads nothing once it read a close: the rest of its connection is read
            // off its stream
            while (await _wire!.ReadAsync(drained, bounded.Token).ConfigureAwait(false) > 0)
            {
                // dropped
            }
        }
        catch (Exception reason) when (reason is OperationCanceledException or IOException or WebSocketException or SocketException or ObjectDisposedException)
        {
            // its bound spent, the adapter disposed, its stop's bound spent, or its connection ended
        }
        finally
        {
            Task? receiving;

            lock (_gate)
            {
                End();
                receiving = _receiving;
            }

            // * a read under way ends with its socket, and touches nothing once this ends
            if (receiving is not null)
            {
                await receiving.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            }
        }
    }

    // the read its closing handshake awaits: the one under way, or a new one while its WebSocket is
    // open; none once its broker's close was read and answered
    private Task<ValueWebSocketReceiveResult>? NextRead(Memory<byte> buffer)
    {
        lock (_gate)
        {
            if (_receiving is { IsCompleted: false } pending)
            {
                return pending;
            }

            return Connected.State == WebSocketState.Open ? Receive(buffer) : null;
        }
    }

    // the close bound, armed once, on the adapter's platform clock, as its first close goes or
    // answers its broker's
    private CancellationTokenSource Bound()
    {
        lock (_gate)
        {
            return _bound ??= new CancellationTokenSource(settings.Closings.CloseTimeout, settings.Platform);
        }
    }

    // a close of its, at most one, within the close bound and the bound given: one that finds its
    // connection ended goes nowhere
    private async Task Close((WebSocketCloseStatus Code, string Reason) close, CancellationToken cancellationToken)
    {
        try
        {
            using var bounded = CancellationTokenSource.CreateLinkedTokenSource(Bound().Token, cancellationToken);

            await _wire!.WriteCloseAsync(close, bounded.Token).ConfigureAwait(false);
        }
        catch (Exception reason) when (reason is OperationCanceledException or IOException or SocketException or ObjectDisposedException)
        {
            // its connection ended, or its bound spent before the close could go
        }
    }

    // its socket, its handler and its bound let go of, under its gate
    private void End()
    {
        _socket?.Dispose();
        _upgrading?.Dispose();
        _bound?.Dispose();
    }

    // a read of its socket, its failure observed whoever awaits it
    private Task<ValueWebSocketReceiveResult> Receive(Memory<byte> buffer)
    {
        // ! never MQTTnet's token: ClientWebSocket aborts a socket whose read is cancelled, and
        // MQTTnet cancels its reads before its disconnect, which would then send no close
        var receiving = _receiving = Connected.ReceiveAsync(buffer, CancellationToken.None).AsTask();

        _ = receiving.ContinueWith(
            (failed) =>
            {
                _ = failed.Exception;
            },
            CancellationToken.None,
            TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        return receiving;
    }
}

/// <summary>
/// What sends a link's opening handshake through the adapter's invoker, never disposed here, and
/// hands the WebSocket the stream of its 101 as a <see cref="WebSocketWire"/>.
/// </summary>
internal sealed class WireUpgrade(HttpMessageInvoker invoker) : HttpMessageHandler
{
    /// <summary>The stream its 101 handed the WebSocket, none before it.</summary>
    public WebSocketWire? Wire { get; private set; }

    /// <inheritdoc/>
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var response = await invoker.SendAsync(request, cancellationToken).ConfigureAwait(false);

        if (response.StatusCode != HttpStatusCode.SwitchingProtocols)
        {
            return response;
        }

        try
        {
            Wire = new WebSocketWire(await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false));
            response.Content = new WireContent(Wire);

            return response;
        }
        catch
        {
            response.Dispose();

            throw;
        }
    }

    // the content of a 101, read by ClientWebSocket as the stream it frames
    private sealed class WireContent(WebSocketWire wire) : HttpContent
    {
        protected override Stream CreateContentReadStream(CancellationToken cancellationToken)
        {
            return wire;
        }

        protected override Task<Stream> CreateContentReadStreamAsync()
        {
            return Task.FromResult<Stream>(wire);
        }

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            return wire.CopyToAsync(stream);
        }

        protected override bool TryComputeLength(out long length)
        {
            length = 0;

            return false;
        }

        // ! ClientWebSocket disposes the answer to an upgrade it refuses, which ends its connection
        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                wire.Dispose();
            }

            base.Dispose(disposing);
        }
    }
}

/// <summary>
/// The stream under a link's WebSocket: its writes go one at a time, so that its close goes
/// between two of its socket's frames, and nothing after a close (RFC 6455 §5.5.1), its own or one
/// ClientWebSocket sends as it fails a frame it reads. ClientWebSocket writes each frame in one
/// write. It tells whether its connection failed or ended under it.
/// </summary>
internal sealed class WebSocketWire(Stream inner) : Stream
{
    // the opcode of a close, in the low bits of a frame's first byte (RFC 6455 §5.2)
    private const int CloseOpcode = 0x8;
    private const int PongOpcode = 0xA;

    // the longest body of a control frame (RFC 6455 §5.5)
    private const int MostControlBytes = 125;

    // ! never disposed: a write still waiting as its socket ends would wait for good, and one
    // in flight would throw as it releases it
    private readonly SemaphoreSlim _writing = new(1, 1);
    private bool _isClosed;
    private volatile bool _isBroken;

    /// <summary>Whether a read or a write of its connection failed, or a read found its end.</summary>
    public bool IsBroken
    {
        get
        {
            return _isBroken;
        }
    }

    /// <inheritdoc/>
    public override bool CanRead
    {
        get
        {
            return inner.CanRead;
        }
    }

    /// <inheritdoc/>
    public override bool CanSeek
    {
        get
        {
            return false;
        }
    }

    /// <inheritdoc/>
    public override bool CanWrite
    {
        get
        {
            return inner.CanWrite;
        }
    }

    /// <inheritdoc/>
    public override long Length
    {
        get
        {
            throw new NotSupportedException();
        }
    }

    /// <inheritdoc/>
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

    /// <summary>
    /// Writes a close of <paramref name="close"/>'s code and reason, once: masked as a client's frame
    /// is, by a key no one can predict (RFC 6455 §5.3); nothing once a close went or failed.
    /// </summary>
    public async Task WriteCloseAsync((WebSocketCloseStatus Code, string Reason) close, CancellationToken cancellationToken)
    {
        await _writing.WaitAsync(cancellationToken).ConfigureAwait(false);

        try
        {
            if (_isClosed)
            {
                return;
            }

            _isClosed = true;

            // * its body a status code in network byte order, then its reason in UTF-8 (§5.5.1), a
            // control frame's 125 bytes at most (§5.5)
            var reason = Encoding.UTF8.GetBytes(close.Reason);
            var length = Math.Min(2 + reason.Length, MostControlBytes);
            var frame = new byte[6 + length];

            frame[0] = 0x80 | CloseOpcode;
            frame[1] = (byte)(0x80 | length);
            RandomNumberGenerator.Fill(frame.AsSpan(2, 4));
            BinaryPrimitives.WriteUInt16BigEndian(frame.AsSpan(6), (ushort)close.Code);
            reason.AsSpan(0, length - 2).CopyTo(frame.AsSpan(8));

            for (var at = 6; at < frame.Length; at += 1)
            {
                frame[at] ^= frame[2 + ((at - 6) % 4)];
            }

            await Broken(inner.WriteAsync(frame, cancellationToken).AsTask()).ConfigureAwait(false);
            await Broken(inner.FlushAsync(cancellationToken)).ConfigureAwait(false);
        }
        finally
        {
            _writing.Release();
        }
    }

    /// <inheritdoc/>
    public override long Seek(long offset, SeekOrigin origin)
    {
        throw new NotSupportedException();
    }

    /// <inheritdoc/>
    public override void SetLength(long value)
    {
        throw new NotSupportedException();
    }

    /// <inheritdoc/>
    public override int Read(byte[] buffer, int offset, int count)
    {
        try
        {
            return Ended(inner.Read(buffer, offset, count), count);
        }
        catch (Exception reason) when (reason is not OperationCanceledException)
        {
            _isBroken = true;

            throw;
        }
    }

    /// <inheritdoc/>
    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
    {
        return ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
    }

    /// <inheritdoc/>
    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
    {
        try
        {
            return Ended(await inner.ReadAsync(buffer, cancellationToken).ConfigureAwait(false), buffer.Length);
        }
        catch (Exception reason) when (reason is not OperationCanceledException)
        {
            _isBroken = true;

            throw;
        }
    }

    /// <inheritdoc/>
    public override void Write(byte[] buffer, int offset, int count)
    {
        _writing.Wait();

        try
        {
            if (DropsPong(buffer.AsSpan(offset, count)))
            {
                return;
            }

            RefuseClosed();
            Broken(() =>
            {
                inner.Write(buffer, offset, count);
            });
            Closed(buffer.AsSpan(offset, count));
        }
        finally
        {
            _writing.Release();
        }
    }

    /// <inheritdoc/>
    public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
    {
        return WriteAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
    }

    /// <inheritdoc/>
    public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
    {
        await _writing.WaitAsync(cancellationToken).ConfigureAwait(false);

        try
        {
            if (DropsPong(buffer.Span))
            {
                return;
            }

            RefuseClosed();
            await Broken(inner.WriteAsync(buffer, cancellationToken).AsTask()).ConfigureAwait(false);
            Closed(buffer.Span);
        }
        finally
        {
            _writing.Release();
        }
    }

    /// <inheritdoc/>
    public override void Flush()
    {
        inner.Flush();
    }

    /// <inheritdoc/>
    public override Task FlushAsync(CancellationToken cancellationToken)
    {
        return inner.FlushAsync(cancellationToken);
    }

    /// <inheritdoc/>
    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            inner.Dispose();
        }

        base.Dispose(disposing);
    }

    // ! each write one whole frame, as ClientWebSocket writes it
    private void Closed(ReadOnlySpan<byte> frame)
    {
        if (frame is [var first, ..] && (first & 0x0F) == CloseOpcode)
        {
            _isClosed = true;
        }
    }

    // a write of its connection, which marks it broken as it fails
    private async Task Broken(Task writing)
    {
        try
        {
            await writing.ConfigureAwait(false);
        }
        catch (Exception reason) when (reason is not OperationCanceledException)
        {
            _isBroken = true;

            throw;
        }
    }

    private void Broken(Action writing)
    {
        try
        {
            writing();
        }
        catch (Exception reason) when (reason is not OperationCanceledException)
        {
            _isBroken = true;

            throw;
        }
    }

    // what a read gave, its connection's end marked where it gave nothing of a buffer that wanted some
    private int Ended(int read, int wanted)
    {
        if (read == 0 && wanted > 0)
        {
            _isBroken = true;
        }

        return read;
    }

    // ClientWebSocket answers pings while the drain reads. Drop its Pong after our close so
    // the drain can reach the broker's close without sending anything.
    private bool DropsPong(ReadOnlySpan<byte> frame)
    {
        return _isClosed && frame is [var first, ..] && (first & 0x0F) == PongOpcode;
    }

    private void RefuseClosed()
    {
        if (_isClosed)
        {
            throw new IOException("the link's WebSocket sent its close: no frame goes after it (RFC 6455 §5.5.1)");
        }
    }
}
