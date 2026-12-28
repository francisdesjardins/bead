using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography.X509Certificates;
using MQTTnet.Adapter;
using MQTTnet.Formatter;
using MQTTnet.Formatter.V5;
using MQTTnet.Packets;
using MQTTnet.Protocol;

namespace Bead.Transport.Mqtt.Tests;

/// <summary>How a script plays its broker.</summary>
internal sealed record MqttScriptOptions
{
    /// <summary>
    /// Whether each link's side stays open past the adapter's end, the test ending it itself; it
    /// ends as the adapter's end is read unless told.
    /// </summary>
    public bool IsHalfOpen { get; init; }
}

/// <summary>
/// A scripted MQTT 5 peer on the loopback, which the adapter's tests play a broker with: each
/// link's packets read as they come, decoded by MQTTnet's own decoder, each answer written by the
/// test through its own encoder, so that a CONNACK, a PUBACK withheld or a DISCONNECT is the test's
/// own and nothing a real broker does hides what the adapter sends; each UNSUBSCRIBE answered of
/// 0x00 for each filter it names, as a broker that held them answers it, unless the test holds
/// them; and each QoS 1 PUBLISH acknowledged of 0x00 at once where the test asks it. The TypeScript side's <c>mqtt-script</c> plays its tests alike.
/// </summary>
internal sealed class MqttScript : IAsyncDisposable
{
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(5);

    private readonly TcpListener _listener;
    private readonly X509Certificate2? _certificate;
    private readonly List<ScriptedLink> _links = [];
    private readonly List<ScriptedLink> _every = [];
    private readonly SemaphoreSlim _arrived = new(0);
    private readonly CancellationTokenSource _closing = new();
    private Task? _accepting;

    private MqttScript((X509Certificate2? Certificate, bool IsHalfOpen) made, int port)
    {
        (_certificate, IsHalfOpen) = made;
        _listener = new TcpListener(IPAddress.Loopback, port);
    }

    /// <summary>Where it listens: <c>mqtt://127.0.0.1:…</c>, or <c>mqtts://127.0.0.1:…</c> under a certificate.</summary>
    public Uri Uri { get; private set; } = new("mqtt://127.0.0.1");

    /// <summary>Whether each link's side stays open past the adapter's end: false unless told.</summary>
    public bool IsHalfOpen { get; }

    /// <summary>Whether the script answers no UNSUBSCRIBE, the test answering each itself: false unless told.</summary>
    public bool IsHoldingUnsubscribes { get; set; }

    /// <summary>Whether the script answers each QoS 1 PUBLISH with a PUBACK of 0x00 as it reads it: false unless told.</summary>
    public bool IsAnsweringPublishes { get; set; }

    /// <summary>Whether its TLS takes a link that presents no client certificate: false unless told.</summary>
    public bool IsTakingNoCertificate { get; set; }

    /// <summary>A script on a port of its own, over TCP, or over TLS under <paramref name="certificate"/>.</summary>
    public static MqttScript Start(X509Certificate2? certificate = null, int port = 0, MqttScriptOptions? options = null)
    {
        var script = new MqttScript((certificate, options?.IsHalfOpen ?? false), port);

        script._listener.Start();
        script.Uri = new Uri($"{(certificate is null ? "mqtt" : "mqtts")}://127.0.0.1:{((IPEndPoint)script._listener.LocalEndpoint).Port}");
        script._accepting = script.Accepting();

        return script;
    }

    /// <summary>The next link that came, its CONNECT read, within its wait; it fails when none came.</summary>
    public async Task<ScriptedLink> Link(TimeSpan? within = null)
    {
        if (!await _arrived.WaitAsync(within ?? Patience, TestContext.Current.CancellationToken))
        {
            throw new TimeoutException("no link came within its time");
        }

        lock (_links)
        {
            var link = _links[0];

            _links.RemoveAt(0);

            return link;
        }
    }

    public async ValueTask DisposeAsync()
    {
        await _closing.CancelAsync();

        // ! its accept loop first: a listener stopped between two accepts fails the next with a
        // NullReferenceException
        if (_accepting is not null)
        {
            try
            {
                await _accepting;
            }
            catch (Exception reason) when (reason is OperationCanceledException or SocketException or ObjectDisposedException)
            {
                // asked to stop
            }
        }

        _listener.Stop();

        List<ScriptedLink> every;

        lock (_links)
        {
            every = [.. _every];
        }

        foreach (var link in every)
        {
            link.Cut();
        }

        _arrived.Dispose();
        _closing.Dispose();
    }

    private async Task Accepting()
    {
        while (!_closing.IsCancellationRequested)
        {
            var socket = await _listener.AcceptSocketAsync(_closing.Token);

            _ = Accepted(socket);
        }
    }

    // a link that came: over TLS where the script has a certificate, its CONNECT read before it is handed on
    private async Task Accepted(Socket socket)
    {
        try
        {
            Stream stream = new NetworkStream(socket, ownsSocket: false);

            if (_certificate is not null)
            {
                var secured = new SslStream(stream, false, (_, certificate, _, _) =>
                {
                    // a client certificate is taken whatever its chain: the test reads what came
                    return certificate is not null || IsTakingNoCertificate;
                });

                await secured.AuthenticateAsServerAsync(new SslServerAuthenticationOptions { ServerCertificate = _certificate, ClientCertificateRequired = true }, _closing.Token);
                stream = secured;
            }

            var link = new ScriptedLink(this, (socket, stream));

            lock (_links)
            {
                _every.Add(link);
            }

            link.Read();
            await link.Next<MqttConnectPacket>();

            lock (_links)
            {
                _links.Add(link);
            }

            _arrived.Release();
        }
        catch (Exception reason) when (reason is IOException or SocketException or TimeoutException or OperationCanceledException or System.Security.Authentication.AuthenticationException or ObjectDisposedException)
        {
            socket.Dispose();
        }
    }
}

/// <summary>One network connection to the script: what came on it, and what the test writes back.</summary>
internal sealed class ScriptedLink
{
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(5);

    private readonly MqttScript _script;
    private readonly Socket _socket;
    private readonly Stream _stream;
    private readonly List<MqttPacket> _packets = [];
    private readonly List<MqttPacket> _unread = [];
    private byte[] _connectBody = [];
    private byte[] _connectFixedHeader = [];
    private readonly Lock _gate = new();
    private readonly TaskCompletionSource _closed = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private TaskCompletionSource _heard = new(TaskCreationOptions.RunContinuationsAsynchronously);

    // the last write, which the next goes after
    private Task _written = Task.CompletedTask;

    // open while it reads, shut while the test holds its reads
    private TaskCompletionSource _reading = Opened();

    internal ScriptedLink(MqttScript script, (Socket Socket, Stream Stream) carried)
    {
        _script = script;
        (_socket, _stream) = carried;
    }

    /// <summary>Its CONNECT, the first packet that came.</summary>
    public MqttConnectPacket Connect
    {
        get
        {
            lock (_packets)
            {
                return (MqttConnectPacket)_packets[0];
            }
        }
    }

    /// <summary>The CONNECT's fixed header as received, including its Remaining Length.</summary>
    public byte[] ConnectFixedHeader
    {
        get
        {
            lock (_packets)
            {
                return [.. _connectFixedHeader];
            }
        }
    }

    /// <summary>The CONNECT's bytes after its fixed header, before its decoder supplies defaults.</summary>
    public byte[] ConnectBody
    {
        get
        {
            lock (_packets)
            {
                return [.. _connectBody];
            }
        }
    }

    /// <summary>Every packet that came, in its order, as it stands.</summary>
    public IReadOnlyList<MqttPacket> Packets
    {
        get
        {
            lock (_packets)
            {
                return [.. _packets];
            }
        }
    }

    /// <summary>Settles once the adapter's end closed.</summary>
    public Task Closed
    {
        get
        {
            return _closed.Task;
        }
    }

    /// <summary>Whether the adapter's end came as a reset, once <see cref="Closed"/> settled.</summary>
    public bool IsReset { get; private set; }

    /// <summary>A CONNACK of 0x00 as a broker that limits nothing writes it, every property its default.</summary>
    public static MqttConnAckPacket ConnAck()
    {
        return new MqttConnAckPacket
        {
            ReasonCode = MqttConnectReasonCode.Success,
            MaximumQoS = MqttQualityOfServiceLevel.ExactlyOnce,
            RetainAvailable = true,
            SharedSubscriptionAvailable = true,
            SubscriptionIdentifiersAvailable = true,
            WildcardSubscriptionAvailable = true,
        };
    }

    /// <summary>The packets of a kind that came, as they stand.</summary>
    public List<T> PacketsOf<T>()
        where T : MqttPacket
    {
        return [.. Packets.OfType<T>()];
    }

    /// <summary>Ends it at once, as a broker that drops a link does, its socket reset.</summary>
    public void Cut()
    {
        try
        {
            _socket.LingerState = new LingerOption(true, 0);
            _socket.Close();
        }
        catch (Exception reason) when (reason is SocketException or ObjectDisposedException)
        {
            // closed already
        }
    }

    /// <summary>
    /// Holds its reads, as a broker that reads nothing does, until <see cref="Resume"/>: what the
    /// adapter writes meanwhile waits in its buffers, a read under way ending first.
    /// </summary>
    public void Pause()
    {
        lock (_gate)
        {
            if (_reading.Task.IsCompleted)
            {
                _reading = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            }
        }
    }

    /// <summary>Reads again what <see cref="Pause"/> held.</summary>
    public void Resume()
    {
        lock (_gate)
        {
            _reading.TrySetResult();
        }
    }

    /// <summary>Ends it once what was written went, as a broker that closes a link does.</summary>
    public void End()
    {
        try
        {
            _socket.Shutdown(SocketShutdown.Both);
            _socket.Close();
        }
        catch (Exception reason) when (reason is SocketException or ObjectDisposedException)
        {
            // closed already
        }
    }

    /// <summary>Ends its own side alone, and reads on: the adapter reads its broker's end.</summary>
    public void EndWriting()
    {
        try
        {
            _socket.Shutdown(SocketShutdown.Send);
        }
        catch (Exception reason) when (reason is SocketException or ObjectDisposedException)
        {
            // closed already, the adapter's end read first
        }
    }

    /// <summary>
    /// Whether the adapter's socket is closed whole, within <paramref name="within"/>: what is written
    /// to it then meets a reset (RFC 9293 §3.6.1), where one that only ended its writing reads on.
    /// </summary>
    public async Task<bool> IsClosedWithin(TimeSpan within)
    {
        var deadline = DateTimeOffset.UtcNow + within;

        while (DateTimeOffset.UtcNow < deadline)
        {
            try
            {
                // a PINGRESP, which a client that still reads takes for nothing
                await _socket.SendAsync((byte[])[0xD0, 0x00], TestContext.Current.CancellationToken);
            }
            catch (SocketException)
            {
                return true;
            }

            await Task.Delay(TimeSpan.FromMilliseconds(250), TestContext.Current.CancellationToken);
        }

        return false;
    }

    /// <summary>The next packet of <typeparamref name="T"/> that comes, skipping others, within its wait.</summary>
    public async Task<T> Next<T>(TimeSpan? within = null)
        where T : MqttPacket
    {
        var deadline = DateTimeOffset.UtcNow + (within ?? Patience);

        while (true)
        {
            Task heard;
            bool isClosed;

            lock (_packets)
            {
                // ! closed is read before the search, under the lock: the reader adds each packet
                // before it closes, so an end seen here has every packet it read in _unread, and a
                // packet that came between the search and a later look at the end is never missed
                isClosed = _closed.Task.IsCompleted;

                var at = _unread.FindIndex((packet) =>
                {
                    return packet is T;
                });

                if (at >= 0)
                {
                    var packet = (T)_unread[at];

                    _unread.RemoveRange(0, at + 1);

                    return packet;
                }

                heard = _heard.Task;
            }

            var left = deadline - DateTimeOffset.UtcNow;

            if (left <= TimeSpan.Zero || isClosed)
            {
                throw new TimeoutException($"no {typeof(T).Name} came within its time");
            }

            await Task.WhenAny(heard, _closed.Task, Task.Delay(left, TestContext.Current.CancellationToken));
        }
    }

    /// <summary>Writes <paramref name="packet"/>, as MQTTnet's encoder writes MQTT 5.</summary>
    public Task Send(MqttPacket packet)
    {
        var encoded = new MqttV5PacketEncoder(new MqttBufferWriter(4_096, 65_536)).Encode(packet).Join();

        return Write(encoded.ToArray());
    }

    /// <summary>Writes <paramref name="bytes"/> as they are, for what no encoder writes.</summary>
    public Task Write(byte[] bytes)
    {
        lock (_gate)
        {
            _written = Writing((_written, bytes));

            return _written;
        }
    }

    /// <summary>Reads its packets as they come, until its end.</summary>
    internal void Read()
    {
        _ = Task.Run(async () =>
        {
            try
            {
                while (await NextPacket() is { } packet)
                {
                    bool isAnswered;
                    bool isHeld;

                    lock (_packets)
                    {
                        _packets.Add(packet);
                        _unread.Add(packet);

                        // ! read before the test can see it: what the test sets next is for the
                        // packets after it
                        isAnswered = _script.IsAnsweringPublishes;
                        isHeld = _script.IsHoldingUnsubscribes;
                        _heard.TrySetResult();
                        _heard = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    }

                    // * taken at once, where the test asks it
                    if (packet is MqttPublishPacket { QualityOfServiceLevel: MqttQualityOfServiceLevel.AtLeastOnce } publish && isAnswered)
                    {
                        _ = Send(new MqttPubAckPacket { PacketIdentifier = publish.PacketIdentifier, ReasonCode = MqttPubAckReasonCode.Success });
                    }

                    // * let go as a broker that held each of its filters answers, unless the test
                    // holds it
                    if (packet is MqttUnsubscribePacket unsubscribe && !isHeld)
                    {
                        _ = Send(new MqttUnsubAckPacket
                        {
                            PacketIdentifier = unsubscribe.PacketIdentifier,
                            ReasonCodes = [.. unsubscribe.TopicFilters.Select((_) =>
                            {
                                return MqttUnsubscribeReasonCode.Success;
                            })],
                        });
                    }
                }
            }
            catch (Exception reason) when (reason is IOException or SocketException or ObjectDisposedException)
            {
                // the adapter's end cut it
                IsReset = reason is not ObjectDisposedException;
            }
            finally
            {
                _closed.TrySetResult();

                // * its side ended too once it read the adapter's end, as Mosquitto ends its own
                if (!_script.IsHalfOpen)
                {
                    End();
                }
            }
        });
    }

    // a write after the one before it
    private async Task Writing((Task Before, byte[] Bytes) write)
    {
        await write.Before;

        try
        {
            await _stream.WriteAsync(write.Bytes, TestContext.Current.CancellationToken);
            await _stream.FlushAsync(TestContext.Current.CancellationToken);
        }
        catch (Exception reason) when (reason is IOException or SocketException or ObjectDisposedException or NotSupportedException)
        {
            // the adapter's end closed it
        }
    }

    // one packet: its fixed header, its Remaining Length, its body, decoded; none at its end
    private async Task<MqttPacket?> NextPacket()
    {
        var header = new byte[1];

        if (!await Filled(header))
        {
            return null;
        }

        var fixedHeader = new List<byte> { header[0] };
        var remaining = 0;
        var multiplier = 1;
        var length = 1;
        var one = new byte[1];

        do
        {
            if (!await Filled(one))
            {
                return null;
            }

            fixedHeader.Add(one[0]);
            remaining += (one[0] & 0x7F) * multiplier;
            multiplier *= 128;
            length += 1;
        }
        while ((one[0] & 0x80) != 0);

        var body = new byte[remaining];

        if (remaining > 0 && !await Filled(body))
        {
            return null;
        }

        if (header[0] == 0x10)
        {
            lock (_packets)
            {
                _connectBody = body;
                _connectFixedHeader = [.. fixedHeader];
            }
        }

        return new MqttV5PacketDecoder().Decode(new ReceivedMqttPacket(header[0], new ArraySegment<byte>(body), length + remaining));
    }

    // a gate already open
    private static TaskCompletionSource Opened()
    {
        var opened = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        opened.SetResult();

        return opened;
    }

    private async Task<bool> Filled(byte[] buffer)
    {
        var read = 0;

        while (read < buffer.Length)
        {
            Task reading;

            lock (_gate)
            {
                reading = _reading.Task;
            }

            await reading;

            var count = await _stream.ReadAsync(buffer.AsMemory(read));

            if (count == 0)
            {
                return false;
            }

            read += count;
        }

        return true;
    }
}
