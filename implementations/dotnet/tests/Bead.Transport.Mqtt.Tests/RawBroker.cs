using System.Buffers.Binary;
using System.Net.Sockets;

namespace Bead.Transport.Mqtt.Tests;

/// <summary>
/// A broker's end of a WebSocket, which reads the adapter's frames off its connection one at a time,
/// so that it stops reading where a test says, and tells a connection that ended from one reset.
/// </summary>
internal sealed class RawBroker(NetworkStream stream)
{
    /// <summary>What a publication the hold is made of carries: 1 MiB, its first byte its index.</summary>
    public const int HeldBytes = 1_048_576;

    // the longest payload a control frame carries, told whole in hex
    private const int MostControlBytes = 125;

    private const int CloseOpcode = 8;

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(5);

    // the head it stopped at, its payload unread
    private (int Opcode, long Length, byte[] Mask)? _head;

    /// <summary>Whether its connection ended by a reset.</summary>
    public bool IsReset { get; private set; }

    /// <summary>How many publications of 1 MiB it read whole.</summary>
    public int Whole { get; private set; }

    /// <summary>Reads whole frames to the head of one that carries 1 MiB at least, and stops there.</summary>
    public async Task Hold()
    {
        while (await Head() is { } head)
        {
            if (head.Length >= HeldBytes)
            {
                _head = head;

                return;
            }

            await Body(head);
        }

        throw new Xunit.Sdk.XunitException("its connection ended before a frame of 1 MiB");
    }

    /// <summary>
    /// Reads on, from where it stopped, every frame to its connection's end;
    /// <paramref name="closed"/> run as it reads the adapter's close.
    /// </summary>
    public async Task<List<ClientFrame>> ToEnd(Func<Task>? closed = null)
    {
        List<ClientFrame> frames = [];

        while ((_head ?? await Head()) is { } head)
        {
            _head = null;

            var frame = await Body(head);

            frames.Add(frame);

            if (!frame.IsWhole)
            {
                break;
            }

            if (frame.Opcode == CloseOpcode && closed is not null)
            {
                await closed();
            }
        }

        return frames;
    }

    // a frame's opcode, its payload's length and its mask; none at its connection's end
    private async Task<(int Opcode, long Length, byte[] Mask)?> Head()
    {
        var head = new byte[2];

        if (await Filled(head) < head.Length)
        {
            return null;
        }

        long length = head[1] & 0x7F;

        if (length == 126)
        {
            var wide = new byte[2];

            if (await Filled(wide) < wide.Length)
            {
                return null;
            }

            length = BinaryPrimitives.ReadUInt16BigEndian(wide);
        }
        else if (length == 127)
        {
            var wide = new byte[8];

            if (await Filled(wide) < wide.Length)
            {
                return null;
            }

            length = (long)BinaryPrimitives.ReadUInt64BigEndian(wide);
        }

        var mask = new byte[4];

        return await Filled(mask) < mask.Length ? null : (head[0] & 0x0F, length, mask);
    }

    // the frame of the head given, its payload read as far as its connection gives it
    private async Task<ClientFrame> Body((int Opcode, long Length, byte[] Mask) head)
    {
        var payload = new byte[head.Length];
        var read = await Filled(payload);

        for (var at = 0; at < read; at += 1)
        {
            payload[at] ^= head.Mask[at % 4];
        }

        var first = payload.Length - HeldBytes;

        Whole += first >= 0 && read == payload.Length ? 1 : 0;

        return new ClientFrame
        {
            Opcode = head.Opcode,
            IsWhole = read == payload.Length,
            Length = payload.Length,
            Text = payload.Length <= MostControlBytes ? Convert.ToHexString(payload) : null,
            Index = first >= 0 && read > first ? payload[first] : null,
        };
    }

    // how much of the buffer its connection filled before its end
    private async Task<int> Filled(Memory<byte> buffer)
    {
        var cancelled = TestContext.Current.CancellationToken;
        var read = 0;

        try
        {
            while (read < buffer.Length)
            {
                var count = await stream.ReadAsync(buffer[read..], cancelled).AsTask().WaitAsync(Patience, cancelled);

                if (count == 0)
                {
                    break;
                }

                read += count;
            }
        }
        catch (IOException)
        {
            IsReset = true;
        }

        return read;
    }
}

/// <summary>A frame its client sent, as far as its connection gave it.</summary>
internal sealed record ClientFrame
{
    /// <summary>Its opcode (RFC 6455 §5.2).</summary>
    public required int Opcode { get; init; }

    /// <summary>Whether its payload came whole.</summary>
    public required bool IsWhole { get; init; }

    /// <summary>Its payload's length, as its head says it.</summary>
    public required long Length { get; init; }

    /// <summary>Its payload in hex, of 125 bytes at most.</summary>
    public string? Text { get; init; }

    /// <summary>The first byte of the 1 MiB it ends with, where that byte came.</summary>
    public int? Index { get; init; }
}
