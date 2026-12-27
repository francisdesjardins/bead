using System.Buffers;
using System.Net;
using System.Security.Cryptography.X509Certificates;
using Bead.Tests;
using MQTTnet.Channel;

namespace Bead.Transport.Mqtt.Tests;

/// <summary>
/// The guard on its own (spec 15.29, 15.30), over a channel that gives scripted reads: each packet
/// judged at its Remaining Length, before its body; what came before one past its bound handed on,
/// that packet told once and nothing more read; a packet within its bound passed as it came. The
/// TypeScript side's <c>mqtt-packet-guard</c> plays the same sentences.
/// </summary>
public sealed class MqttPacketGuardTests
{
    // a CONNACK of 0x00, Session Present 0 and no property
    private static readonly byte[] ConnAck = [0x20, 0x03, 0x00, 0x00, 0x00];

    // helpers

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    // a guard of the bound given over the reads given, what it tells recorded
    private static (MqttPacketGuard Guard, ScriptedChannel Channel, List<long> Told) GuardOf((long Maximum, byte[][] Reads) guarded)
    {
        var channel = new ScriptedChannel(guarded.Reads);
        var told = new List<long>();

        return (new MqttPacketGuard(channel, new MqttPacketGuardOptions { MaximumPacketSize = guarded.Maximum, PastMaximum = told.Add }), channel, told);
    }

    // a guard of 1,100 bytes over the reads given that judges as an adapter's does, its CONNACK read
    // already unless told, and what it told
    private static async Task<Judging> JudgingOf(byte[][] reads, bool isOpened = true)
    {
        var refused = new List<string>();
        var ended = new List<MqttPacketEnd>();
        var guard = new MqttPacketGuard(new ScriptedChannel([.. isOpened ? new[] { ConnAck } : [], .. reads]), new MqttPacketGuardOptions
        {
            MaximumPacketSize = 1_100,
            PastMaximum = (size) =>
            {
                throw new Xunit.Sdk.XunitException($"a packet of {size} bytes, past its bound");
            },
            Refused = refused.Add,
            Ended = (end) =>
            {
                ended.Add(end);

                return Task.CompletedTask;
            },
        });
        var handed = await HandedOn(guard);

        // * its reads ended for good, told once
        Assert.Empty(await HandedOn(guard));

        return new Judging { Refused = refused, Ended = ended, Handed = [.. handed.SelectMany((read) => { return read; }).Skip(isOpened ? ConnAck.Length : 0)] };
    }

    // what a guard handed on past its CONNACK, and what it told
    private sealed record Judging
    {
        public required List<string> Refused { get; init; }

        public required List<MqttPacketEnd> Ended { get; init; }

        public required byte[] Handed { get; init; }
    }

    // what each read hands on, as MQTTnet asks it, into a buffer of its own, until one hands on nothing
    private static async Task<List<byte[]>> HandedOn(MqttPacketGuard guard)
    {
        var handed = new List<byte[]>();

        while (true)
        {
            var buffer = new byte[4_096];
            var read = await guard.ReadAsync(buffer, 0, buffer.Length, Cancelled);

            if (read == 0)
            {
                return handed;
            }

            handed.Add(buffer[..read]);
        }
    }

    // definition

    [Fact]
    public async Task Refuses_a_packet_past_its_bound_as_its_Remaining_Length_is_read()
    {
        // * 32 E5 07: a PUBLISH of 997 bytes after its header, 1,000 in all
        byte[] header = [0x32, 0xE5, 0x07];

        var (past, _, pastTold) = GuardOf((999, [header, [0x00]]));

        Assert.Empty(await HandedOn(past));
        Assert.Equal([1_000L], pastTold);

        var (within, withinChannel, withinTold) = GuardOf((1_000, [header, [0x00, 0x01]]));

        Assert.Equal([header, [0x00, 0x01]], await HandedOn(within));
        Assert.Empty(withinTold);
        Assert.Equal(3, withinChannel.Reads);

        // the same header one byte a read: 32 and E5 handed on as they came, 07 and every byte after it withheld
        var (split, splitChannel, splitTold) = GuardOf((999, [[0x32], [0xE5], [0x07], [0x00]]));

        Assert.Equal([[0x32], [0xE5]], await HandedOn(split));
        Assert.Equal([1_000L], splitTold);
        Assert.Equal(3, splitChannel.Reads);

        // a packet within its bound, then that header, in one read: the first handed on whole, the
        // second told at the next read, which reads nothing
        var (after, afterChannel, afterTold) = GuardOf((999, [[0xD0, 0x00, .. header], [0x00]]));
        var buffer = new byte[16];

        Assert.Equal(2, await after.ReadAsync(buffer, 0, buffer.Length, Cancelled));
        Assert.Equal([0xD0, 0x00], buffer[..2]);
        Assert.Empty(afterTold);
        Assert.Equal(0, await after.ReadAsync(buffer, 0, buffer.Length, Cancelled));
        Assert.Equal([1_000L], afterTold);
        Assert.Equal(0, await after.ReadAsync(buffer, 0, buffer.Length, Cancelled));
        Assert.Equal([1_000L], afterTold);
        Assert.Equal(1, afterChannel.Reads);
    }

    [Fact]
    public async Task Refuses_a_packet_past_its_bound_whatever_its_kind()
    {
        // * a CONNACK, a PUBLISH, a PINGRESP or a DISCONNECT, the length alone judged
        foreach (byte first in new byte[] { 0x20, 0x34, 0xD0, 0xE0 })
        {
            var (guard, channel, told) = GuardOf((1_000, [[first, 0x80, 0x80, 0x80, 0x08], [0x00]]));

            Assert.Empty(await HandedOn(guard));
            Assert.Equal([16_777_221L], told);
            Assert.Equal(1, channel.Reads);
        }
    }

    [Fact]
    public async Task Reads_a_packet_at_its_bound_and_the_next_in_the_same_read_as_they_came()
    {
        // * a PUBLISH of 1,100 bytes in all, 1 + 2 + 1,097, then a PINGRESP
        var publish = new byte[1_100];

        publish[0] = 0x32;
        publish[1] = 0xC9;
        publish[2] = 0x08;

        byte[] read = [.. publish, 0xD0, 0x00];
        byte[] next = [0x30, 0x02, 0x00, 0x00];
        var (guard, _, told) = GuardOf((1_100, [read, next]));

        Assert.Equal([read, next], await HandedOn(guard));
        Assert.Empty(told);

        // a Remaining Length of five bytes, malformed: handed on, MQTTnet's to refuse, and nothing judged after it
        byte[] malformed = [0x30, 0x80, 0x80, 0x80, 0x80, 0x01];
        byte[] past = [0x32, 0x80, 0x80, 0x80, 0x08];
        var (lenient, _, lenientTold) = GuardOf((1_100, [malformed, past]));

        Assert.Equal([malformed, past], await HandedOn(lenient));
        Assert.Empty(lenientTold);
    }

    [Fact]
    public async Task Plays_mqttFirstBytes_each_first_byte_a_client_reads_or_refuses_by_its_packet_s_type_and_flags()
    {
        var names = Vectors.NamesOf("mqttFirstBytes").Select((row) =>
        {
            return row.Data;
        }).ToList();

        Assert.Equal(16, names.Count);

        foreach (var name in names)
        {
            var vector = Vectors.Of("mqttFirstBytes", name);
            var packet = vector.GetProperty("packet").GetString();
            var type = vector.GetProperty("type").GetInt32();
            var flags = vector.GetProperty("flags").EnumerateArray().Select((flag) =>
            {
                return flag.GetInt32();
            }).ToHashSet();

            for (var flag = 0; flag < 16; flag += 1)
            {
                var first = (byte)((type << 4) | flag);
                var judging = await JudgingOf([[0xD0, 0x00, first], [0x00]]);

                // * at that byte, its Remaining Length unread, what came before it handed on
                Assert.Equal(
                    $"0x{first:X2}: {(flags.Contains(flag) ? "" : $"{packet} (first byte 0x{first:X2}), which its client does not read")}",
                    $"0x{first:X2}: {string.Join(';', judging.Refused)}");
                Assert.Equal([0xD0, 0x00], judging.Handed[..2]);
                Assert.True(flags.Contains(flag) || judging.Handed.Length == 2);
            }
        }
    }

    [Fact]
    public async Task Refuses_a_CONNACK_of_a_reserved_flag_set_whatever_its_Session_Present_and_its_code_at_its_flags()
    {
        foreach (byte[] bytes in new byte[][] { [0x20, 0x03, 0x02, 0x00, 0x00], [0x20, 0x03, 0x81, 0x00, 0x00], [0x20, 0x03, 0x02, 0x87, 0x00] })
        {
            foreach (var reads in new[] { [bytes], bytes.Select((octet) => { return new[] { octet }; }).ToArray() })
            {
                var judging = await JudgingOf(reads, isOpened: false);

                Assert.Equal([0x20, 0x03], judging.Handed);
                Assert.Equal(["a malformed packet: a CONNACK's reserved flags set"], judging.Refused);
                Assert.Empty(judging.Ended);
            }
        }
    }

    [Fact]
    public async Task Tells_a_DISCONNECT_or_a_first_packet_that_is_no_CONNACK_once_whole_by_its_Reason_Code_alone_handing_on_what_came_before_it_and_nothing_after()
    {
        // * past its code, whatever it holds: a Property Length past its body, a property no DISCONNECT
        // has, one twice, a Reason String of no UTF-8; and a Remaining Length over two bytes
        (byte[] Bytes, int Code)[] cases =
        [
            ([0xE0, 0x00], 0x00),
            ([0xE0, 0x01, 0x8E], 0x8E),
            ([0xE0, 0x02, 0x8B, 0x00], 0x8B),
            ([0xE0, 0x02, 0x8E, 0x05], 0x8E),
            ([0xE0, 0x05, 0x8E, 0x03, 0x24, 0x01, 0x00], 0x8E),
            ([0xE0, 0x0C, 0x8E, 0x0A, 0x11, 0, 0, 0, 0, 0x11, 0, 0, 0, 0], 0x8E),
            ([0xE0, 0x07, 0x8E, 0x05, 0x1F, 0x00, 0x02, 0xC3, 0x28], 0x8E),
            ([0xE0, 0xC8, 0x01, .. new byte[200]], 0x00),
        ];

        foreach (var (bytes, code) in cases)
        {
            var whole = await JudgingOf([[0xD0, 0x00, .. bytes, 0xD0, 0x00], [0x36, 0x00]]);

            Assert.Equal([0xD0, 0x00], whole.Handed);
            Assert.Equal([new MqttPacketEnd(code, false)], whole.Ended);
            Assert.Empty(whole.Refused);

            // a byte a read, nothing of it handed on, and as its connection's first packet
            foreach (var isOpened in new[] { true, false })
            {
                var split = await JudgingOf([.. bytes.Select((octet) => { return new[] { octet }; })], isOpened);

                Assert.Empty(split.Handed);
                Assert.Equal([new MqttPacketEnd(code, !isOpened)], split.Ended);
            }
        }

        // another packet than a CONNACK, first: whatever it is, its body unread, once whole
        foreach (byte[] bytes in new byte[][] { [0xD0, 0x00], [0x40, 0x03, 0x00, 0x01, 0x01], [0x90, 0x04, 0x00, 0x01, 0x00, 0x01], [0x30, 0x02, 0x00, 0x00] })
        {
            var first = await JudgingOf([[.. bytes, .. ConnAck]], isOpened: false);

            Assert.Empty(first.Handed);
            Assert.Equal([new MqttPacketEnd(null, true)], first.Ended);
            Assert.Empty(first.Refused);
        }
    }

    // a channel whose reads are the ones given, each whole, then its end
    private sealed class ScriptedChannel(byte[][] scripted) : IMqttChannel
    {
        private readonly Queue<byte[]> _reads = new(scripted);

        public int Reads { get; private set; }

        public X509Certificate2 ClientCertificate
        {
            get
            {
                throw new NotSupportedException();
            }
        }

        public EndPoint RemoteEndPoint
        {
            get
            {
                throw new NotSupportedException();
            }
        }

        public EndPoint LocalEndPoint
        {
            get
            {
                throw new NotSupportedException();
            }
        }

        public bool IsSecureConnection
        {
            get
            {
                return false;
            }
        }

        public Task ConnectAsync(CancellationToken cancellationToken)
        {
            return Task.CompletedTask;
        }

        public Task DisconnectAsync(CancellationToken cancellationToken)
        {
            return Task.CompletedTask;
        }

        public Task WriteAsync(ReadOnlySequence<byte> buffer, bool isEndOfPacket, CancellationToken cancellationToken)
        {
            throw new NotSupportedException();
        }

        public Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
        {
            Reads += 1;

            if (!_reads.TryDequeue(out var read))
            {
                return Task.FromResult(0);
            }

            Assert.True(read.Length <= count, "a scripted read fits what is asked");
            read.CopyTo(buffer, offset);

            return Task.FromResult(read.Length);
        }

        public void Dispose()
        {
            // nothing held
        }
    }
}
