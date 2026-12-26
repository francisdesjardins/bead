using System.Buffers;
using System.Buffers.Binary;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using MQTTnet;
using MQTTnet.Channel;

namespace Bead.Transport.Mqtt;

/// <summary>
/// The connect of a link over TCP, <c>mqtt</c> or <c>mqtts</c>: its broker's name raced (RFC 8305), a
/// localhost name connected to the loopback itself, asking no resolver (spec 13.4). MQTTnet layers
/// its TLS on the stream, its broker's name the server name. One link's: its race runs on the
/// adapter's platform clock, and its stream closes within the close bound given.
/// </summary>
internal sealed class RacingStreamProvider(TimeProvider platform, TimeSpan closeTimeout) : IMqttClientStreamProvider
{
    /// <summary>The stream its link connected, which its stop marks; none before.</summary>
    public LinkStream? Connected { get; private set; }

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
            Clock = platform,
            CancellationToken = cancellationToken,
        }).ConfigureAwait(false);

        return Connected = new LinkStream(socket, new LinkStreamOptions { Platform = platform, CloseTimeout = closeTimeout });
    }
}

/// <summary>What a link's stream closes by.</summary>
internal sealed record LinkStreamOptions
{
    /// <summary>The platform clock its close bound runs on.</summary>
    public required TimeProvider Platform { get; init; }

    /// <summary>The longest its close in stages lasts, once its stop's DISCONNECT is written.</summary>
    public required TimeSpan CloseTimeout { get; init; }
}

/// <summary>
/// The stream of a link over TCP, which owns its socket. Its dispose ends its writing, then closes
/// it at once; but once its stop's DISCONNECT is written, it first reads and drops what comes to its
/// broker's end, within its close bound and that stop's (RFC 9293 §3.6.1). A read under way ends
/// with it, giving 0 bytes. Sealed, once its link is lost, it begins no write.
/// </summary>
internal sealed class LinkStream(Socket socket, LinkStreamOptions options) : Stream
{
    // what it reads into as it drops what comes
    private const int DroppedBytes = 4_096;

    private readonly NetworkStream _inner = new(socket, ownsSocket: false);
    private readonly TaskCompletionSource _closed = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly Lock _gate = new();

    // what ends its reads, linked to the token MQTTnet asks them with
    private (CancellationToken Asked, CancellationTokenSource Linked)? _reading;

    // its stop's bound, and whether its stop's DISCONNECT is written
    private CancellationToken _bound;
    private bool _isDisconnectWritten;
    private bool _isDisposed;
    private volatile bool _isSealed;

    /// <summary>Settles once its socket is closed, however it ends.</summary>
    public Task Closed
    {
        get
        {
            return _closed.Task;
        }
    }

    /// <inheritdoc/>
    public override bool CanRead
    {
        get
        {
            return !IsDisposed;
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
            return !IsDisposed;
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

    private bool IsDisposed
    {
        get
        {
            lock (_gate)
            {
                return _isDisposed;
            }
        }
    }

    /// <summary>Seals it: no write that has not begun goes from then on.</summary>
    public void Seal()
    {
        _isSealed = true;
    }

    /// <summary>Its stop's DISCONNECT asked, under <paramref name="bound"/>, which ends its close too.</summary>
    public void Disconnecting(CancellationToken bound)
    {
        lock (_gate)
        {
            _bound = bound;
        }
    }

    /// <summary>Its stop's DISCONNECT written: its dispose closes it in stages from then on.</summary>
    public void Disconnected()
    {
        lock (_gate)
        {
            _isDisconnectWritten = true;
        }
    }

    /// <inheritdoc/>
    public override int Read(byte[] buffer, int offset, int count)
    {
        return _inner.Read(buffer, offset, count);
    }

    /// <inheritdoc/>
    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
    {
        return ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
    }

    /// <inheritdoc/>
    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
    {
        CancellationToken reading;

        lock (_gate)
        {
            if (_isDisposed)
            {
                return 0;
            }

            reading = Reading(cancellationToken);
        }

        try
        {
            return await _inner.ReadAsync(buffer, reading).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return 0;
        }
    }

    /// <inheritdoc/>
    public override void Write(byte[] buffer, int offset, int count)
    {
        RefuseSealed();
        _inner.Write(buffer, offset, count);
    }

    /// <inheritdoc/>
    public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
    {
        return WriteAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
    }

    /// <inheritdoc/>
    public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
    {
        RefuseSealed();

        return _inner.WriteAsync(buffer, cancellationToken);
    }

    /// <inheritdoc/>
    public override void Flush()
    {
        _inner.Flush();
    }

    /// <inheritdoc/>
    public override Task FlushAsync(CancellationToken cancellationToken)
    {
        return _inner.FlushAsync(cancellationToken);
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
    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            End();
        }

        base.Dispose(disposing);
    }

    // its end, once: its read under way first, then its close, in stages or at once
    private void End()
    {
        CancellationTokenSource? reading;
        CancellationToken bound;
        bool isStaged;

        lock (_gate)
        {
            if (_isDisposed)
            {
                return;
            }

            _isDisposed = true;
            reading = _reading?.Linked;
            bound = _bound;
            isStaged = _isDisconnectWritten && !bound.IsCancellationRequested;
        }

        reading?.Cancel();
        reading?.Dispose();

        if (isStaged)
        {
            _ = Closing(bound);

            return;
        }

        EndWriting();
        CloseSocket();
    }

    // ! a close that leaves its broker's bytes unread resets the connection, and what it wrote is
    // lost where its broker has not read it (RFC 9293 §3.6.1): it reads on to its broker's end, so
    // that its DISCONNECT is read
    private async Task Closing(CancellationToken bound)
    {
        // on its own, never under what disposed it
        await Task.Yield();

        try
        {
            EndWriting();

            using var timeout = new CancellationTokenSource(options.CloseTimeout, options.Platform);
            using var bounded = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, bound);
            var dropped = new byte[DroppedBytes];

            while (await socket.ReceiveAsync(dropped, bounded.Token).ConfigureAwait(false) > 0)
            {
                // dropped
            }
        }
        catch (Exception reason) when (reason is OperationCanceledException or SocketException or ObjectDisposedException)
        {
            // a bound spent, or its connection ended by a reset
        }
        finally
        {
            CloseSocket();
        }
    }

    // ! before every close, at once or in stages: .NET resets a connection whose close cancels an
    // operation unless its writing ended first (SafeSocketHandle), and its broker then loses what it
    // was sent and has not read
    private void EndWriting()
    {
        try
        {
            socket.Shutdown(SocketShutdown.Send);
        }
        catch (Exception reason) when (reason is SocketException or ObjectDisposedException)
        {
            // its connection ended already
        }
    }

    // ! its loss cuts the PUBLISH being written, and what MQTTnet still holds of its own, PUBCOMPs,
    // a PINGREQ or a stop's DISCONNECT, waits on another token than its link's: written behind that
    // cut, it would be read as the rest of the PUBLISH
    private void RefuseSealed()
    {
        if (_isSealed)
        {
            throw new IOException("the link is lost: no packet begins on its connection");
        }
    }

    private void CloseSocket()
    {
        try
        {
            socket.Close();
        }
        finally
        {
            _closed.TrySetResult();
        }
    }

    // under its gate: one source kept from one read to the next while their token is the same, as
    // MQTTnet's receive loop reads, where one a read would cost each message its own
    private CancellationToken Reading(CancellationToken cancellationToken)
    {
        if (_reading is { } kept && kept.Asked == cancellationToken)
        {
            return kept.Linked.Token;
        }

        _reading?.Linked.Dispose();

        var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);

        _reading = (cancellationToken, linked);

        return linked.Token;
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
    /// <summary>Told, once, a message of text, which ends its reads; none reads it as binary.</summary>
    public Action<string>? Refused { get; init; }

    // the subprotocol of MQTT over a WebSocket ([MQTT-6.0.0-3])
    private const string Subprotocol = "mqtt";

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
    public X509Certificate2? ClientCertificate
    {
        get
        {
            return null;
        }
    }

    /// <inheritdoc/>
    public EndPoint? RemoteEndPoint
    {
        get
        {
            return null;
        }
    }

    /// <inheritdoc/>
    public EndPoint? LocalEndPoint
    {
        get
        {
            return null;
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

        // * a handler of Bead's own: no connection of its pooled for another link, no cookie, no
        // redirect followed, a host on the loopback connected to the loopback itself through no
        // proxy, and under wss the adapter's TLS, which judges its broker's name and its authorities
        // as over TCP, a domain's final dot left out of its server name (spec 13.4, 15.39)
        var upgrading = new HttpMessageInvoker(OwnHandler.Of(async (context, token) =>
        {
            var stream = await dialing(context, token).ConfigureAwait(false);

            _tcp = (stream as NetworkStream)?.Socket;

            return stream;
        }, new OwnHandlerOptions
        {
            PooledConnectionLifetime = TimeSpan.Zero,
            UseCookies = false,
            SslOptions = settings.Tls?.SslOptions() ?? new SslClientAuthenticationOptions(),
        }));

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

            try
            {
                await socket.ConnectAsync(new Uri(options.Uri), invoker, cancellationToken).ConfigureAwait(false);
            }
            // * its platform's own refusal of an answer that names another, in every side's words
            catch (WebSocketException reason) when (upgrade.Subprotocols is { } answered && !IsNamed(answered))
            {
                throw UnnamedSubprotocol(reason);
            }

            // ! ClientWebSocket opens on a 101 that names no subprotocol, matches one in any case and
            // reads one of two lines: the 101's own lines are read, as the rule's other copy reads
            // them, WebSocketTransportClient.TakesItsSubprotocol (RFC 6455 §4.1, spec 15.25)
            if (upgrade.Subprotocols is { } named && !IsNamed(named))
            {
                throw UnnamedSubprotocol(null);
            }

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

    /// <summary>Seals its wire: no data frame whose write has not begun goes from then on.</summary>
    public void Seal()
    {
        lock (_gate)
        {
            _wire?.Seal();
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

    /// <summary>
    /// What its broker's binary messages hold, one of no byte passed over; 0 at its close, and at a
    /// message of text, told as its first fragment comes, which MQTT never sends ([MQTT-6.0.0-1]).
    /// </summary>
    public async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
    {
        while (true)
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

            if (received.MessageType == WebSocketMessageType.Text && Refused is { } refused)
            {
                refused("a text WebSocket message, which MQTT never sends");

                return 0;
            }

            // ! 0 is a connection's end to MQTTnet, and a message of no byte ends nothing
            if (received.Count > 0 || received.MessageType == WebSocketMessageType.Close)
            {
                return received.Count;
            }
        }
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

                // ! never the caller's token: ClientWebSocket aborts a socket whose send is
                // cancelled, which then sends no close. The send goes on without its caller, whose
                // wait alone the token ends, or a stop would outlast its bound
                var sending = Connected.SendAsync(KeptOf(segment), WebSocketMessageType.Binary, isEndOfPacket && left == 0, CancellationToken.None).AsTask();

                LateFailures.Observe(sending);
                await sending.WaitAsync(cancellationToken).ConfigureAwait(false);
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

    // whether a 101's Sec-WebSocket-Protocol lines name its subprotocol, in one line, byte for byte
    private static bool IsNamed(IReadOnlyList<string> lines)
    {
        return lines is [Subprotocol];
    }

    private static WebSocketException UnnamedSubprotocol(Exception? reason)
    {
        return new WebSocketException(WebSocketError.UnsupportedProtocol, $"its broker's upgrade answered no subprotocol {Subprotocol}", reason);
    }

    // ! a segment a send may read once its caller gave up on it. MQTTnet writes a packet without a
    // payload from the buffer it encodes its next packet in, after a headspace, a PUBLISH of an
    // empty payload among them; a packet joined to its payload fills an array of its own
    private static ReadOnlyMemory<byte> KeptOf(ReadOnlyMemory<byte> segment)
    {
        var isWhole = MemoryMarshal.TryGetArray(segment, out var held) && held.Array?.Length == held.Count;

        return isWhole ? segment : segment.ToArray();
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
            // DISCONNECT is still unwritten at its bound: a close would wait behind the frame that
            // holds it. A link lost before that bound closes as any other, its stop asked or not
            if (wire.IsBroken || socket.State is not (WebSocketState.Open or WebSocketState.CloseReceived) || (_isDisconnecting && !_isDisconnectWent && _stop.IsCancellationRequested))
            {
                End();

                return _closing = Task.CompletedTask;
            }

            // ! for an end that its adapter's own did not pass by: no data frame goes ahead of the
            // close once its link is lost
            wire.Seal();

            var stop = _isDisconnectWent ? _stop : CancellationToken.None;

            return _closing = settings.Closings.Run((ending) =>
            {
                return Closing(wire, (ending, stop));
            });
        }
    }

    // its closing handshake (RFC 6455 §7.1.1): its close of 1000 where none went, its broker's frames
    // read and dropped to its broker's close, its writing then ended over ws, and its connection read
    // to its end; within the close bound, the adapter's dispose and, once its DISCONNECT went, its
    // stop's bound
    private async Task Closing(WebSocketWire wire, (CancellationToken Ending, CancellationToken Stop) bounds)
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
                await Close((wire, NormalClose), bounded.Token).ConfigureAwait(false);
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
            await Close((wire, answer), bounded.Token).ConfigureAwait(false);

            // * both closes passed: its writing ended where it holds its TCP socket, as RFC 6455
            // §7.1.1's shutdown(SHUT_WR) does
            if (!IsSecureConnection)
            {
                _tcp?.Shutdown(SocketShutdown.Send);
            }

            // ! a WebSocket reads nothing once it read a close: the rest of its connection is read
            // off its stream
            while (await wire.ReadAsync(drained, bounded.Token).ConfigureAwait(false) > 0)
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
    private async Task Close((WebSocketWire Wire, (WebSocketCloseStatus Code, string Reason) Frame) close, CancellationToken cancellationToken)
    {
        try
        {
            using var bounded = CancellationTokenSource.CreateLinkedTokenSource(Bound().Token, cancellationToken);

            await close.Wire.WriteCloseAsync(close.Frame, bounded.Token).ConfigureAwait(false);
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

        LateFailures.Observe(receiving);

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

    /// <summary>Its 101's Sec-WebSocket-Protocol lines, empty where it has none; none before a 101.</summary>
    public IReadOnlyList<string>? Subprotocols { get; private set; }

    /// <inheritdoc/>
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var response = await invoker.SendAsync(request, cancellationToken).ConfigureAwait(false);

        if (response.StatusCode != HttpStatusCode.SwitchingProtocols)
        {
            return response;
        }

        Subprotocols = response.Headers.TryGetValues("Sec-WebSocket-Protocol", out var lines) ? [.. lines] : [];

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
/// ClientWebSocket sends as it fails a frame it reads. Sealed, once its link is lost, it begins no
/// data frame: the one it is writing goes whole, then its close, a pong its broker is still owed
/// between them (RFC 6455 §5.5.2). ClientWebSocket writes each frame in one write. It tells whether
/// its connection failed or ended under it.
/// </summary>
internal sealed class WebSocketWire(Stream inner) : Stream
{
    // a frame's opcode, in the low bits of its first byte (RFC 6455 §5.2)
    private const int ContinuationOpcode = 0x0;
    private const int TextOpcode = 0x1;
    private const int BinaryOpcode = 0x2;
    private const int CloseOpcode = 0x8;
    private const int PongOpcode = 0xA;

    // the longest body of a control frame (RFC 6455 §5.5)
    private const int MostControlBytes = 125;

    // ! never disposed: a write still waiting as its socket ends would wait for good, and one
    // in flight would throw as it releases it
    private readonly SemaphoreSlim _writing = new(1, 1);
    private bool _isClosed;
    private volatile bool _isSealed;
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

    /// <summary>Seals it: no data frame whose write has not begun goes from then on.</summary>
    public void Seal()
    {
        _isSealed = true;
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

            RefuseSealed(buffer.AsSpan(offset, count));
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

            RefuseSealed(buffer.Span);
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

    // ! refused before its write, so never a write that breaks it: a broken wire sends no close
    private void RefuseSealed(ReadOnlySpan<byte> frame)
    {
        if (_isSealed && frame is [var first, ..] && (first & 0x0F) is ContinuationOpcode or TextOpcode or BinaryOpcode)
        {
            throw new IOException("the link's WebSocket is closing: no frame begins once its link is lost");
        }
    }

    private void RefuseClosed()
    {
        if (_isClosed)
        {
            throw new IOException("the link's WebSocket sent its close: no frame goes after it (RFC 6455 §5.5.1)");
        }
    }
}
