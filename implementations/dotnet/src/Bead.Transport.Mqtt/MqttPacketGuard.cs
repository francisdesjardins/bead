using System.Buffers;
using System.Globalization;
using System.Net;
using System.Security.Cryptography.X509Certificates;
using MQTTnet;
using MQTTnet.Adapter;
using MQTTnet.Channel;
using MQTTnet.Diagnostics.Logger;
using MQTTnet.Formatter;
using MQTTnet.Implementations;
using MQTTnet.Packets;

namespace Bead.Transport.Mqtt;

/// <summary>What a guard judges each received packet against, and what it tells once one passes it.</summary>
internal sealed record MqttPacketGuardOptions
{
    /// <summary>Its participant's own Maximum Packet Size, its CONNECT's, never its CONNACK's.</summary>
    public required long MaximumPacketSize { get; init; }

    /// <summary>Told once, with the packet's size, as the first packet past it is judged.</summary>
    public required Action<long> PastMaximum { get; init; }

    /// <summary>
    /// Told as its reads end, before MQTTnet hears it: a packet it could not decode, its network
    /// connection's end or its failure; none tells nothing.
    /// </summary>
    public Action? ReadsEnded { get; init; }

    /// <summary>Awaited before a DISCONNECT is written; none awaits nothing.</summary>
    public Func<CancellationToken, Task>? Disconnecting { get; init; }

    /// <summary>Told once a DISCONNECT is written; none tells nothing.</summary>
    public Action? Disconnected { get; init; }

    /// <summary>
    /// Settled once its client's connect returned a CONNACK that put its link up: a read after its
    /// CONNACK waits for it, and one that fails its start leaves it unsettled, its reads ended by its
    /// client's dispose; none waits for nothing.
    /// </summary>
    public Task? Connected { get; init; }
}

/// <summary>
/// The adapters of a client of MQTTnet, each over its channel under a <see cref="MqttPacketGuard"/>:
/// what MQTTnet's own factory builds, the guard between its channel and its reader, a WebSocket's
/// channel made with <paramref name="webSocket"/>.
/// </summary>
internal sealed class GuardedAdapterFactory(MqttPacketGuardOptions guarded, WebSocketChannelOptions webSocket) : IMqttClientAdapterFactory
{
    /// <summary>The channel over a WebSocket it made last, which its link's stop marks; none over TCP.</summary>
    public RacingWebSocketChannel? WebSocket { get; private set; }

    /// <summary>
    /// A channel over TCP or a WebSocket, as its options say, guarded, under MQTTnet's own reader: a
    /// WebSocket's a channel of Bead's, which connects through a handler of its own.
    /// </summary>
    public IMqttChannelAdapter CreateClientAdapter(MqttClientOptions options, MqttPacketInspector packetInspector, IMqttNetLogger logger)
    {
        ArgumentNullException.ThrowIfNull(options);

        // ! it mirrors MQTTnet's own MqttClientAdapterFactory, which a bump of MQTTnet re-reads
        IMqttChannel channel = options.ChannelOptions switch
        {
            MqttClientTcpOptions => new MqttTcpChannel(options),
            MqttClientWebSocketOptions upgraded => WebSocket = new RacingWebSocketChannel(upgraded, webSocket),
            _ => throw new NotSupportedException(string.Create(CultureInfo.InvariantCulture, $"MQTTnet carries no channel of {options.ChannelOptions?.GetType().Name}")),
        };
        var formatter = new MqttPacketFormatterAdapter(options.ProtocolVersion, new MqttBufferWriter(options.WriterBufferSize, options.WriterBufferSizeMax));

        var adapter = new MqttChannelAdapter(new MqttPacketGuard(channel, guarded), formatter, logger)
        {
            AllowPacketFragmentation = options.AllowPacketFragmentation,
            PacketInspector = packetInspector,
        };

        return guarded is { ReadsEnded: null, Connected: null, Disconnecting: null, Disconnected: null } ? adapter : new ReceivingAdapter(adapter, guarded);
    }
}

/// <summary>
/// MQTTnet's adapter of a channel, which holds its receive loop until its connect returned, and
/// tells its reads' end before MQTTnet hears it: MQTTnet fails what awaits its link on that end, and
/// says that link disconnected only after (spec 15.29), so what reads its end then knows its link
/// lost, its client still saying it connected. It holds each DISCONNECT until what goes before it
/// went, and tells it written.
/// </summary>
internal sealed class ReceivingAdapter(IMqttChannelAdapter inner, MqttPacketGuardOptions guarded) : IMqttChannelAdapter
{
    // whether its connect read its CONNACK: every read after it is its receive loop's
    private bool _isConnAckRead;

    /// <inheritdoc/>
    public long BytesReceived
    {
        get
        {
            return inner.BytesReceived;
        }
    }

    /// <inheritdoc/>
    public long BytesSent
    {
        get
        {
            return inner.BytesSent;
        }
    }

    /// <inheritdoc/>
    public X509Certificate2 ClientCertificate
    {
        get
        {
            return inner.ClientCertificate;
        }
    }

    /// <inheritdoc/>
    public EndPoint RemoteEndPoint
    {
        get
        {
            return inner.RemoteEndPoint;
        }
    }

    /// <inheritdoc/>
    public EndPoint LocalEndPoint
    {
        get
        {
            return inner.LocalEndPoint;
        }
    }

    /// <inheritdoc/>
    public bool IsSecureConnection
    {
        get
        {
            return inner.IsSecureConnection;
        }
    }

    /// <inheritdoc/>
    public MqttPacketFormatterAdapter PacketFormatterAdapter
    {
        get
        {
            return inner.PacketFormatterAdapter;
        }
    }

    /// <inheritdoc/>
    public Task ConnectAsync(CancellationToken cancellationToken)
    {
        return inner.ConnectAsync(cancellationToken);
    }

    /// <inheritdoc/>
    public Task DisconnectAsync(CancellationToken cancellationToken)
    {
        return inner.DisconnectAsync(cancellationToken);
    }

    /// <summary>
    /// The next packet, or none at its connection's end, its end told first; one after its CONNACK
    /// read once that CONNACK put its link up.
    /// </summary>
    public async Task<MqttPacket> ReceivePacketAsync(CancellationToken cancellationToken)
    {
        MqttPacket? packet;

        try
        {
            // ! MQTTnet 5.2 starts its receive loop before it stores that loop's task: a loop whose
            // first packet ends its link hands its disconnect no task to skip, so that disconnect
            // awaits the loop itself and never says the link disconnected
            if (_isConnAckRead && guarded.Connected is { IsCompleted: false } connected)
            {
                await connected.WaitAsync(cancellationToken).ConfigureAwait(false);
            }

            packet = await inner.ReceivePacketAsync(cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            guarded.ReadsEnded?.Invoke();

            throw;
        }

        if (packet is null)
        {
            guarded.ReadsEnded?.Invoke();
        }
        else if (packet is MqttConnAckPacket)
        {
            _isConnAckRead = true;
        }

        // ! MQTTnet's own none at its connection's end, which its interface does not say
        return packet!;
    }

    /// <inheritdoc/>
    public void ResetStatistics()
    {
        inner.ResetStatistics();
    }

    /// <inheritdoc/>
    public Task SendPacketAsync(MqttPacket packet, CancellationToken cancellationToken)
    {
        return packet is MqttDisconnectPacket ? Disconnect(packet, cancellationToken) : inner.SendPacketAsync(packet, cancellationToken);
    }

    /// <inheritdoc/>
    public void Dispose()
    {
        inner.Dispose();
    }

    // ! what goes before a DISCONNECT is awaited here, ahead of MQTTnet's send lock, which an
    // acknowledgement under way still takes; and MQTTnet, its disconnect asked, pings no more
    private async Task Disconnect(MqttPacket packet, CancellationToken cancellationToken)
    {
        if (guarded.Disconnecting is { } disconnecting)
        {
            await disconnecting(cancellationToken).ConfigureAwait(false);
        }

        await inner.SendPacketAsync(packet, cancellationToken).ConfigureAwait(false);
        guarded.Disconnected?.Invoke();
    }
}

/// <summary>
/// A channel that reads each received packet's fixed header as it passes and counts its size,
/// <c>1 + v(R) + R</c>, as soon as its Remaining Length is whole, before any byte of its body
/// (spec 15.29, 15.30). Past its bound, it hands on what came before that packet's first byte, tells
/// it once, and reads nothing more: every later read is 0, the end MQTTnet reads as its connection
/// closed. A packet within its bound passes untouched, in the reads it came in; a Remaining Length
/// whose fourth byte still has its continuation bit, malformed, passes on to MQTTnet, which refuses
/// it, and nothing more is judged. It writes nothing. The TypeScript side's
/// <c>mqtt-packet-guard</c> reads alike.
/// </summary>
internal sealed class MqttPacketGuard(IMqttChannel inner, MqttPacketGuardOptions options) : IMqttChannel
{
    // the fixed header read so far: its bytes, its first among them, and its Remaining Length so far
    private int _width;
    private long _length;

    // the body bytes of the packet passing that are still to come
    private long _rest;

    // whether it still judges: no more once a Remaining Length is malformed
    private bool _isJudging = true;

    // the size of a packet past its bound, told at the next read where bytes came before it
    private long _pastMaximum;
    private bool _isTripped;

    /// <inheritdoc/>
    public X509Certificate2 ClientCertificate
    {
        get
        {
            return inner.ClientCertificate;
        }
    }

    /// <inheritdoc/>
    public EndPoint RemoteEndPoint
    {
        get
        {
            return inner.RemoteEndPoint;
        }
    }

    /// <inheritdoc/>
    public EndPoint LocalEndPoint
    {
        get
        {
            return inner.LocalEndPoint;
        }
    }

    /// <inheritdoc/>
    public bool IsSecureConnection
    {
        get
        {
            return inner.IsSecureConnection;
        }
    }

    /// <inheritdoc/>
    public Task ConnectAsync(CancellationToken cancellationToken)
    {
        return inner.ConnectAsync(cancellationToken);
    }

    /// <inheritdoc/>
    public Task DisconnectAsync(CancellationToken cancellationToken)
    {
        return inner.DisconnectAsync(cancellationToken);
    }

    /// <inheritdoc/>
    public Task WriteAsync(ReadOnlySequence<byte> buffer, bool isEndOfPacket, CancellationToken cancellationToken)
    {
        return inner.WriteAsync(buffer, isEndOfPacket, cancellationToken);
    }

    /// <summary>
    /// What its channel read, up to the first byte of a packet past its bound; that packet told and
    /// 0 from then on, nothing more read.
    /// </summary>
    public async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
    {
        if (_isTripped)
        {
            return 0;
        }

        if (_pastMaximum > 0)
        {
            return Trip();
        }

        var read = await inner.ReadAsync(buffer, offset, count, cancellationToken).ConfigureAwait(false);

        if (!_isJudging || read <= 0)
        {
            return read;
        }

        var end = offset + read;

        // * a fixed header's first byte, then its Remaining Length, a Variable Byte Integer of one to
        // four bytes, seven bits each, least significant first (MQTT 5.0 §2.1.4, §1.5.5); its body
        // passed over, never held
        for (var at = offset; at < end; at++)
        {
            if (_rest > 0)
            {
                var passed = (int)Math.Min(_rest, end - at);

                _rest -= passed;
                at += passed - 1;

                continue;
            }

            if (_width == 0)
            {
                _width = 1;
                _length = 0;

                continue;
            }

            var digit = buffer[at];

            _length += (long)(digit & MqttPackets.DigitMask) << (7 * (_width - 1));
            _width += 1;

            if ((digit & MqttPackets.ContinuationBit) != 0)
            {
                // ! malformed: MQTTnet refuses it and ends the link; nothing more is judged
                if (_width - 1 == MqttPackets.LongestVariableByteInteger)
                {
                    _isJudging = false;

                    return read;
                }

                continue;
            }

            var size = _width + _length;
            var first = at + 1 - _width;

            _width = 0;

            if (size > options.MaximumPacketSize)
            {
                _pastMaximum = size;

                // header bytes of it that came in an earlier read were handed on already
                return first > offset ? first - offset : Trip();
            }

            _rest = _length;
        }

        return read;
    }

    /// <inheritdoc/>
    public void Dispose()
    {
        inner.Dispose();
    }

    // the packet past its bound told, once, and nothing read from then on
    private int Trip()
    {
        _isTripped = true;
        options.PastMaximum(_pastMaximum);

        return 0;
    }
}
