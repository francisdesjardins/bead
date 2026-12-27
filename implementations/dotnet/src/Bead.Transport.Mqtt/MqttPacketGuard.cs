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

/// <summary>
/// A packet that ends its link by what it is, once it came whole: a DISCONNECT's Reason Code, 0x00
/// where it holds none, and none for any other packet; and whether it is its connection's first
/// packet, where a CONNACK comes.
/// </summary>
internal readonly record struct MqttPacketEnd(int? Code, bool IsFirst);

/// <summary>What a guard judges each received packet against, and what it tells once one passes it.</summary>
internal sealed record MqttPacketGuardOptions
{
    /// <summary>Its participant's own Maximum Packet Size, its CONNECT's, never its CONNACK's.</summary>
    public required long MaximumPacketSize { get; init; }

    /// <summary>Told once, with the packet's size, as the first packet past it is judged.</summary>
    public required Action<long> PastMaximum { get; init; }

    /// <summary>
    /// Told once, with what its broker sent: a packet of a first byte its client does not read, a
    /// CONNACK whose reserved flags are set, a PUBREL of a Packet Identifier of 0, or a WebSocket
    /// message of text; none judges none.
    /// </summary>
    public Action<string>? Refused { get; init; }

    /// <summary>
    /// Awaited once, on a DISCONNECT or on a first packet that is no CONNACK, whatever its body holds
    /// past its Reason Code, before its reads end; none judges none.
    /// </summary>
    public Func<MqttPacketEnd, Task>? Ended { get; init; }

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
    /// Given each PUBCOMP's write as it is asked, which its client is told done; none leaves its
    /// failure untold.
    /// </summary>
    public Action<Task>? Completing { get; init; }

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

    /// <summary>What its link's TLS presents and trusts under <c>wss</c>, set before it connects; none without it.</summary>
    public TlsCredentials? Tls { get; set; }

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
            MqttClientWebSocketOptions upgraded => WebSocket = new RacingWebSocketChannel(upgraded, webSocket with { Tls = Tls }) { Refused = guarded.Refused },
            _ => throw new NotSupportedException(string.Create(CultureInfo.InvariantCulture, $"MQTTnet carries no channel of {options.ChannelOptions?.GetType().Name}")),
        };
        var formatter = new MqttPacketFormatterAdapter(options.ProtocolVersion, new MqttBufferWriter(options.WriterBufferSize, options.WriterBufferSizeMax));

        var adapter = new MqttChannelAdapter(new MqttPacketGuard(channel, guarded), formatter, logger)
        {
            AllowPacketFragmentation = options.AllowPacketFragmentation,
            PacketInspector = packetInspector,
        };

        return guarded is { ReadsEnded: null, Connected: null, Disconnecting: null, Disconnected: null, Completing: null } ? adapter : new ReceivingAdapter(adapter, guarded);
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

    // the last PUBCOMP asked, each written in its turn, which a DISCONNECT goes behind, and whether
    // that DISCONNECT was asked
    private readonly Lock _gate = new();
    private Task _completing = Task.CompletedTask;
    private bool _isDisconnecting;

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
    public async Task<MqttPacket?> ReceivePacketAsync(CancellationToken cancellationToken)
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

        return packet;
    }

    /// <inheritdoc/>
    public void ResetStatistics()
    {
        inner.ResetStatistics();
    }

    /// <inheritdoc/>
    public Task SendPacketAsync(MqttPacket packet, CancellationToken cancellationToken)
    {
        return packet switch
        {
            MqttDisconnectPacket => Disconnect(packet, cancellationToken),
            MqttPubCompPacket answer => Complete(answer, cancellationToken),
            _ => inner.SendPacketAsync(packet, cancellationToken),
        };
    }

    /// <inheritdoc/>
    public void Dispose()
    {
        inner.Dispose();
    }

    // ! MQTTnet answers a PUBREL by itself, as it reads it: nothing goes once a DISCONNECT was asked
    // ([MQTT-3.14.4-1], spec 15.26). What goes is told done as it is asked: MQTTnet would await it and
    // read nothing meanwhile, its broker's DISCONNECT among it, for as long as that broker leaves the
    // PUBCOMP unread. A write that fails is told its link, since MQTTnet no longer hears of it
    private Task Complete(MqttPubCompPacket packet, CancellationToken cancellationToken)
    {
        Task completing;

        // ! MQTTnet refuses a PUBREL of a Packet Identifier of 0 only as it writes this answer, which
        // it is told done and which may wait behind a write its broker leaves unread: judged here, as
        // it is read (MQTT 5.0 §2.2.1, spec 15.29)
        if (packet.PacketIdentifier == 0)
        {
            guarded.Refused?.Invoke("a malformed packet: a Packet Identifier of 0");

            return Task.CompletedTask;
        }

        lock (_gate)
        {
            if (_isDisconnecting)
            {
                return Task.CompletedTask;
            }

            completing = _completing = inner.SendPacketAsync(packet, cancellationToken);
        }

        LateFailures.Observe(completing);
        guarded.Completing?.Invoke(completing);

        return Task.CompletedTask;
    }

    // ! what goes before a DISCONNECT is awaited here, ahead of MQTTnet's send lock, which an
    // acknowledgement under way still takes; and MQTTnet, its disconnect asked, pings no more
    private async Task Disconnect(MqttPacket packet, CancellationToken cancellationToken)
    {
        Task completing;

        lock (_gate)
        {
            _isDisconnecting = true;
            completing = _completing;
        }

        if (guarded.Disconnecting is { } disconnecting)
        {
            await disconnecting(cancellationToken).ConfigureAwait(false);
        }

        await completing.WaitAsync(cancellationToken).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        await inner.SendPacketAsync(packet, cancellationToken).ConfigureAwait(false);
        guarded.Disconnected?.Invoke();
    }
}

/// <summary>
/// A channel that reads each received packet's fixed header as it passes and counts its size,
/// <c>1 + v(R) + R</c>, as soon as its Remaining Length is whole, before any byte of its body
/// (spec 15.29, 15.30). Past its bound, it hands on what came before that packet's first byte, tells
/// it once, and reads nothing more: every later read is 0, the end MQTTnet reads as its connection
/// closed. So does a packet whose first byte its client does not read, at that byte, and a CONNACK
/// whose reserved flags are set, at those flags; and so does a DISCONNECT, or a first packet that is
/// no CONNACK, withheld, then told once whole by its Reason Code alone (spec 15.26, 15.29). Every
/// other packet passes untouched, in the reads it came in; a Remaining Length whose fourth byte
/// still has its continuation bit, malformed, passes on to MQTTnet, which refuses it, and nothing
/// more is judged. It writes nothing. The TypeScript side's <c>mqtt-packet-guard</c> reads alike.
/// </summary>
internal sealed class MqttPacketGuard(IMqttChannel inner, MqttPacketGuardOptions options) : IMqttChannel
{
    // the fixed header read so far: its bytes, its first among them, that first byte's packet type,
    // and its Remaining Length so far
    private int _width;
    private int _type;
    private long _length;

    // the body bytes of the packet passing that are still to come
    private long _rest;

    // whether its CONNACK came, and whether the packet read is one that ends its link, with the first
    // byte of its body, 0x00 where it has none
    private bool _isOpened;
    private bool _isEnding;
    private byte _opening;

    // whether it still judges: no more once a Remaining Length is malformed
    private bool _isJudging = true;

    // what ends its reads, told at the next read where bytes came before it
    private Func<Task>? _trip;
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
    /// What its channel read, up to the first byte of a packet past its bound, one its client does
    /// not read or one that ends its link; that packet told and 0 from then on, nothing more read.
    /// </summary>
    public async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
    {
        if (_isTripped)
        {
            return 0;
        }

        while (_trip is null)
        {
            var read = await inner.ReadAsync(buffer, offset, count, cancellationToken).ConfigureAwait(false);

            if (!_isJudging || read <= 0)
            {
                return read;
            }

            // ! nothing left to hand on of a packet that ends its link: read on, since 0 is a
            // connection's end to MQTTnet
            if (Judged(buffer.AsSpan(offset, read)) is > 0 and var passed)
            {
                return passed;
            }
        }

        _isTripped = true;
        await _trip().ConfigureAwait(false);

        return 0;
    }

    /// <inheritdoc/>
    public void Dispose()
    {
        inner.Dispose();
    }

    // how many of the bytes read pass, those of the packet that ends its reads left out
    private int Judged(ReadOnlySpan<byte> read)
    {
        // where the packet that ends its link began, 0 where it began in an earlier read
        var withheld = 0;

        // * a fixed header's first byte, then its Remaining Length, a Variable Byte Integer of one to
        // four bytes, seven bits each, least significant first (MQTT 5.0 §2.1.4, §1.5.5); its body
        // passed over, never held
        for (var at = 0; at < read.Length; at++)
        {
            if (_rest > 0)
            {
                if (_rest == _length)
                {
                    _opening = read[at];

                    if (_type == MqttPackets.ConnAck && (_opening & MqttPackets.ConnAckReservedMask) != 0 && options.Refused is { } malformed)
                    {
                        return Trips(at, () =>
                        {
                            malformed("a malformed packet: a CONNACK's reserved flags set");
                        });
                    }
                }

                var passed = (int)Math.Min(_rest, read.Length - at);

                _rest -= passed;
                at += passed - 1;

                if (_rest == 0 && IsWhole())
                {
                    return withheld;
                }

                continue;
            }

            var digit = read[at];

            if (_width == 0)
            {
                // * at its first byte, its Remaining Length unread (spec 15.29)
                if (options.Refused is { } refused && MqttPackets.FirstByteRefusalOf(digit) is { } words)
                {
                    return Trips(at, () =>
                    {
                        refused(words);
                    });
                }

                _type = digit >> MqttPackets.PacketTypeShift;
                _isEnding = options.Ended is not null && (_type == MqttPackets.Disconnect || (!_isOpened && _type != MqttPackets.ConnAck));
                _opening = 0;
                _width = 1;
                _length = 0;
                withheld = at;

                continue;
            }

            _length += (long)(digit & MqttPackets.DigitMask) << (7 * (_width - 1));
            _width += 1;

            if ((digit & MqttPackets.ContinuationBit) != 0)
            {
                if (_width - 1 == MqttPackets.LongestVariableByteInteger)
                {
                    if (_isEnding && options.Refused is { } endless)
                    {
                        return Trips(withheld, () =>
                        {
                            endless("a malformed packet: a Remaining Length past four bytes");
                        });
                    }

                    // ! malformed: MQTTnet refuses it and ends the link; nothing more is judged
                    _isJudging = false;

                    return read.Length;
                }

                continue;
            }

            var size = _width + _length;

            // header bytes of it that came in an earlier read were handed on already
            var first = Math.Max(0, at + 1 - _width);

            _width = 0;

            if (size > options.MaximumPacketSize)
            {
                return Trips(first, () =>
                {
                    options.PastMaximum(size);
                });
            }

            _rest = _length;

            if (_rest == 0 && IsWhole())
            {
                return withheld;
            }
        }

        return _isEnding ? withheld : read.Length;
    }

    // the packet read came whole: whether it ends its link, told once what came before it passed
    private bool IsWhole()
    {
        var isFirst = !_isOpened;

        _isOpened = true;

        if (!_isEnding || options.Ended is not { } ended)
        {
            return false;
        }

        var end = new MqttPacketEnd(_type == MqttPackets.Disconnect ? _opening : null, isFirst);

        _trip = () =>
        {
            return ended(end);
        };

        return true;
    }

    // what ends its reads, kept to be told once the bytes before it passed: how many those are
    private int Trips(int before, Action told)
    {
        _trip = () =>
        {
            told();

            return Task.CompletedTask;
        };

        return before;
    }
}
