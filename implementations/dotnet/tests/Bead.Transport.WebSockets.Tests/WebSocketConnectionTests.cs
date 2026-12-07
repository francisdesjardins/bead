using System.Net.WebSockets;

namespace Bead.Transport.WebSockets.Tests;

/// <summary>The connection's queues, with a socket whose frames and first send the test controls.</summary>
public sealed class WebSocketConnectionTests
{
    [Fact]
    public void Takes_a_number_of_milliseconds_a_timer_holds_rounded_to_the_nearest_whole_one_or_infinity_for_none_and_refuses_infinity_which_the_durations_file_holds_no_input_of()
    {
        foreach (var (given, held) in new[]
        {
            (TimeSpan.FromMilliseconds(1), TimeSpan.FromMilliseconds(1)),
            (TimeSpan.FromMilliseconds(1.5), TimeSpan.FromMilliseconds(2)),
            (TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(30)),
            (Clocks.LongestTimer, Clocks.LongestTimer),
            (Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan),
        })
        {
            Assert.Equal(held, WebSocketConnection.AssertHeartbeat(given, nameof(WebSocketTransportClientOptions.Heartbeat)));
        }
        Assert.Equal(TimeSpan.FromSeconds(30), new WebSocketTransportClientOptions().Heartbeat);
        Assert.Throws<OverflowException>(() => { return TimeSpan.FromMilliseconds(double.NegativeInfinity); });
    }

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    private sealed class HeldWebSocket : WebSocket
    {
        private WebSocketState _state = WebSocketState.Open;

        public TaskCompletionSource Sending { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource Released { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public List<byte[]> Sent { get; } = [];

        public Queue<(byte[] Bytes, bool IsEnd)> Incoming { get; } = new();

        public Action? Receiving { get; init; }

        public int Aborts { get; private set; }

        public Exception? AbortFailure { get; init; }

        public bool IsCloseSent { get; init; }

        public override WebSocketCloseStatus? CloseStatus
        {
            get { return null; }
        }

        public override string? CloseStatusDescription
        {
            get { return null; }
        }

        public override WebSocketState State
        {
            get { return IsCloseSent && _state == WebSocketState.Open ? WebSocketState.CloseSent : _state; }
        }

        public override string? SubProtocol
        {
            get { return null; }
        }

        public void Break()
        {
            _state = WebSocketState.Aborted;
            Released.TrySetException(new IOException("the socket breaks during its send"));
        }

        public override void Abort()
        {
            Aborts += 1;
            _state = WebSocketState.Aborted;

            if (AbortFailure is { } reason)
            {
                throw reason;
            }
        }

        public override Task CloseAsync(WebSocketCloseStatus closeStatus, string? statusDescription, CancellationToken cancellationToken)
        {
            return CloseOutputAsync(closeStatus, statusDescription, cancellationToken);
        }

        public override Task CloseOutputAsync(WebSocketCloseStatus closeStatus, string? statusDescription, CancellationToken cancellationToken)
        {
            _state = WebSocketState.CloseSent;

            return Task.CompletedTask;
        }

        public override void Dispose()
        {
            _state = WebSocketState.Closed;
            Released.TrySetResult();
        }

        public override Task<WebSocketReceiveResult> ReceiveAsync(ArraySegment<byte> buffer, CancellationToken cancellationToken)
        {
            Receiving?.Invoke();

            if (Incoming.TryDequeue(out var frame))
            {
                frame.Bytes.AsSpan().CopyTo(buffer.AsSpan());

                return Task.FromResult(new WebSocketReceiveResult(frame.Bytes.Length, WebSocketMessageType.Binary, frame.IsEnd));
            }

            _state = WebSocketState.CloseReceived;

            return Task.FromResult(new WebSocketReceiveResult(0, WebSocketMessageType.Close, true));
        }

        public override Task SendAsync(ArraySegment<byte> buffer, WebSocketMessageType messageType, bool endOfMessage, CancellationToken cancellationToken)
        {
            Sent.Add(buffer.ToArray());
            Sending.TrySetResult();

            return Released.Task;
        }
    }

    private static WebSocketConnection ConnectionOf(HeldWebSocket socket, bool isPaced)
    {
        return new WebSocketConnection(socket, new WebSocketConnection.Bounds
        {
            MaximumMessageBytes = 64,
            CloseTimeout = Timeout.InfiniteTimeSpan,
            Platform = TimeProvider.System,
            Pace = isPaced ? new WebSocketConnection.Pacing
            {
                MaximumUnsentBytes = 64,
                MinimumSendBytesPerSecond = 0,
                SendGracePeriod = TimeSpan.Zero,
            } : null,
        });
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Settles_a_send_after_its_connection_ends_without_writing_or_holding_bytes(bool isPaced)
    {
        using var socket = new HeldWebSocket();
        var connection = ConnectionOf(socket, isPaced);

        connection.End();
        await connection.Send(new byte[] { 1, 2, 3 }).WaitAsync(Patience, TestContext.Current.CancellationToken);
        await connection.Close(WebSocketCloseStatus.NormalClosure).WaitAsync(Patience, TestContext.Current.CancellationToken);

        Assert.Empty(socket.Sent);
        Assert.Equal(0, socket.Aborts);
        Assert.Equal(0, connection.UnsentBytes);
        Assert.False(connection.IsEndedHere);
    }

    [Fact]
    public async Task Settles_queued_sends_and_releases_their_byte_count_when_its_socket_fails()
    {
        using var socket = new HeldWebSocket();
        var connection = ConnectionOf(socket, true);

        try
        {
            var first = connection.Send(new byte[] { 1, 2, 3 });
            await socket.Sending.Task.WaitAsync(Patience, TestContext.Current.CancellationToken);
            var second = connection.Send(new byte[] { 4, 5 });
            var third = connection.Send(new byte[] { 6 });

            Assert.Equal(6, connection.UnsentBytes);
            socket.Break();
            await Task.WhenAll(first, second, third).WaitAsync(Patience, TestContext.Current.CancellationToken);

            Assert.Equal(new byte[] { 1, 2, 3 }, Assert.Single(socket.Sent));
            Assert.Equal(0, connection.UnsentBytes);
            Assert.Equal(0, socket.Aborts);
            Assert.False(connection.IsEndedHere);
            Assert.Null(connection.Dropped);
        }
        finally
        {
            connection.End();
        }
    }

    [Fact]
    public async Task Delivers_a_fragmented_message_whole_then_the_next_message_separately()
    {
        using var socket = new HeldWebSocket();
        var connection = ConnectionOf(socket, false);
        var messages = new List<TransportMessage>();

        socket.Incoming.Enqueue(([1, 2], false));
        socket.Incoming.Enqueue(([3], true));
        socket.Incoming.Enqueue(([4], true));

        await connection.Read(messages.Add).WaitAsync(Patience, TestContext.Current.CancellationToken);

        Assert.Equal(2, messages.Count);
        Assert.Equal(new byte[] { 1, 2, 3 }, messages[0].Bytes.ToArray());
        Assert.Equal(new byte[] { 4 }, messages[1].Bytes.ToArray());
        Assert.All(messages, (message) => { Assert.False(message.IsText); });
        Assert.Equal(WebSocketState.CloseSent, socket.State);
        Assert.Equal(0, socket.Aborts);
        Assert.False(connection.IsEndedHere);
    }

    // decision 0056: what a message held is let go of with it
    [Theory]
    [InlineData(16 * 1024)]
    [InlineData(4093)]
    public async Task Gives_back_to_its_pool_the_buffer_of_a_message_of_several_reads_once_it_is_whole_renting_none_for_one_read(int readBytes)
    {
        WebSocketConnection? connection = null;
        var capacities = new List<int>();
        using var socket = new HeldWebSocket
        {
            Receiving = () => { capacities.Add(connection!.HeldCapacity); },
        };
        connection = new WebSocketConnection(socket, new WebSocketConnection.Bounds
        {
            MaximumMessageBytes = 1_048_576,
            CloseTimeout = Timeout.InfiniteTimeSpan,
            Platform = TimeProvider.System,
        });
        var messages = new List<TransportMessage>();
        // what its read held as each message was handed on
        var held = new List<int>();

        // * past 64 KiB, with full reads and short reads that cross a segment's end
        var bytes = Enumerable.Range(0, 80 * 1024 + 7).Select((index) =>
        {
            return (byte)(index % 251);
        }).ToArray();
        var expectedCapacities = new List<int>();

        for (var offset = 0; offset < bytes.Length; offset += readBytes)
        {
            var count = Math.Min(readBytes, bytes.Length - offset);
            socket.Incoming.Enqueue((bytes.AsSpan(offset, count).ToArray(), offset + count == bytes.Length));
            expectedCapacities.Add(((offset + 16 * 1024 - 1) / (16 * 1024)) * 16 * 1024);
        }

        socket.Incoming.Enqueue(([4], true));
        // the single read and the peer's close hold nothing from the message before them
        expectedCapacities.AddRange([0, 0]);

        await connection.Read((message) =>
        {
            messages.Add(message);
            held.Add(connection.HeldCapacity);
        }).WaitAsync(Patience, TestContext.Current.CancellationToken);

        Assert.Equal(2, messages.Count);
        Assert.Equal(bytes, messages[0].Bytes.ToArray());
        Assert.Equal(new byte[] { 4 }, messages[1].Bytes.ToArray());
        Assert.Equal(expectedCapacities, capacities);
        Assert.Equal([0, 0], held);
        Assert.Equal(0, connection.HeldCapacity);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Ends_a_read_without_delivering_data_once_the_socket_is_closed_or_closing(bool isClosing)
    {
        using var socket = new HeldWebSocket { IsCloseSent = isClosing };
        var connection = ConnectionOf(socket, false);
        var messages = new List<TransportMessage>();

        socket.Incoming.Enqueue(([1, 2], true));

        if (!isClosing)
        {
            socket.Dispose();
        }

        await connection.Read(messages.Add).WaitAsync(Patience, TestContext.Current.CancellationToken);
        await connection.Send(new byte[] { 3 }).WaitAsync(Patience, TestContext.Current.CancellationToken);

        Assert.Empty(messages);
        Assert.Empty(socket.Sent);
        Assert.Equal(0, socket.Aborts);
        Assert.Equal(0, connection.UnsentBytes);
        Assert.False(connection.IsEndedHere);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Discards_more_data_after_a_message_passes_its_bound_before_the_peer_answers_its_close(bool isPartway)
    {
        using var socket = new HeldWebSocket();
        var connection = ConnectionOf(socket, false);
        var messages = new List<TransportMessage>();

        if (isPartway)
        {
            socket.Incoming.Enqueue((new byte[32], false));
        }

        socket.Incoming.Enqueue((new byte[isPartway ? 33 : 65], true));
        socket.Incoming.Enqueue(([1], true));

        await connection.Read(messages.Add).WaitAsync(Patience, TestContext.Current.CancellationToken);

        Assert.Empty(messages);
        Assert.True(connection.IsTooBig);
        Assert.True(connection.IsEndedHere);
        Assert.Null(connection.Dropped);
        Assert.Equal(0, socket.Aborts);
        Assert.Equal(0, connection.UnsentBytes);
        Assert.Equal(0, connection.HeldCapacity);
    }

    [Fact]
    public async Task Settles_a_send_after_its_queue_bound_drops_the_socket_without_aborting_twice()
    {
        using var socket = new HeldWebSocket();
        // * a bound of 1, which its drop names as 1 byte
        var connection = new WebSocketConnection(socket, new WebSocketConnection.Bounds
        {
            MaximumMessageBytes = 64,
            CloseTimeout = Timeout.InfiniteTimeSpan,
            Platform = TimeProvider.System,
            Pace = new WebSocketConnection.Pacing
            {
                MaximumUnsentBytes = 1,
                MinimumSendBytesPerSecond = 0,
                SendGracePeriod = TimeSpan.Zero,
            },
        });

        try
        {
            await connection.Send(new byte[2]).WaitAsync(Patience, TestContext.Current.CancellationToken);
            await connection.Send(new byte[] { 1 }).WaitAsync(Patience, TestContext.Current.CancellationToken);

            Assert.Empty(socket.Sent);
            Assert.Equal(1, socket.Aborts);
            Assert.Equal(0, connection.UnsentBytes);
            Assert.True(connection.IsEndedHere);
            Assert.False(connection.IsTooBig);
            Assert.Equal("what waits for its socket would pass maximumUnsentBytes, 1 byte", connection.Dropped);
        }
        finally
        {
            connection.End();
        }
    }

    [Fact]
    public async Task Settles_a_close_when_its_socket_throws_during_abort_keeping_what_it_threw()
    {
        // what no socket of the platform's throws: whatever its abort throws, the close settles
        var failure = new NotSupportedException("the socket cannot abort");
        using var socket = new HeldWebSocket { AbortFailure = failure };
        var connection = new WebSocketConnection(socket, new WebSocketConnection.Bounds
        {
            MaximumMessageBytes = 64,
            CloseTimeout = TimeSpan.FromMilliseconds(1),
            Platform = TimeProvider.System,
        });

        try
        {
            // the peer never answers: the platform close timeout expires, without a competing end
            await connection.Close(WebSocketCloseStatus.NormalClosure).WaitAsync(Patience, TestContext.Current.CancellationToken);

            Assert.Equal(WebSocketState.Aborted, socket.State);
            Assert.Equal(1, socket.Aborts);
            Assert.Same(failure, connection.AbortFailure);
            Assert.True(connection.IsEndedHere);
            Assert.False(connection.IsTooBig);
            Assert.Null(connection.Dropped);
            Assert.Equal(0, connection.UnsentBytes);
        }
        finally
        {
            connection.End();
        }
    }
}
