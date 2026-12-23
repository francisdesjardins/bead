using System.Net;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;

namespace Bead.Transport.WebSockets.Tests;

/// <summary>The ASP.NET Core and .NET HTTP stream adapters of a WebSocket's read gate.</summary>
public sealed class ReadGateTests
{
    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    [Fact]
    public async Task A_client_upgrade_content_can_be_copied_or_opened_as_a_gated_stream()
    {
        byte[] payload = [1, 2, 3];
        using var request = new HttpRequestMessage(HttpMethod.Get, "http://localhost");
        using var handler = new UpgradeAnswer(payload);
        using var invoker = new HttpMessageInvoker(handler, disposeHandler: false);
        var gate = new ReadGate();
        using var upgrade = gate.Upgrading(invoker);
        using var copied = await upgrade.SendAsync(request, Cancelled);
        using var destination = new MemoryStream();

        Assert.Null(copied.Content.Headers.ContentLength);
        await copied.Content.CopyToAsync(destination, Cancelled);
        Assert.Equal(payload, destination.ToArray());

#pragma warning disable VSTHRD103, CA1835, xUnit1051 // Exercise the synchronous and legacy overloads over an in-memory response.
        using var synchronous = await upgrade.SendAsync(request, Cancelled);
        using var stream = synchronous.Content.ReadAsStream(Cancelled);
        var bytes = new byte[payload.Length];
        Assert.Equal(payload.Length, stream.Read(bytes, 0, bytes.Length));
        Assert.Equal(payload, bytes);

        using var asynchronous = await upgrade.SendAsync(request, Cancelled);
        using var asyncStream = await asynchronous.Content.ReadAsStreamAsync();
        Assert.Equal(payload.Length, await asyncStream.ReadAsync(bytes, 0, bytes.Length, Cancelled));
        Assert.Equal(payload, bytes);
#pragma warning restore VSTHRD103, CA1835, xUnit1051
    }

    [Fact]
    public async Task An_ASP_NET_Core_extended_connect_keeps_its_protocol_and_gates_its_stream()
    {
        using var inner = new MemoryStream();
        var context = new DefaultHttpContext();
        context.Features.Set<IHttpExtendedConnectFeature>(new ExtendedConnect(inner));
        using var ending = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        context.RequestAborted = ending.Token;

        await ReadGate.Gating(context, (async current =>
        {
            var feature = Assert.IsAssignableFrom<IHttpExtendedConnectFeature>(current.Features.Get<IHttpExtendedConnectFeature>());
            Assert.True(feature.IsExtendedConnect);
            Assert.Equal("websocket", feature.Protocol);
            var gate = Assert.IsType<ReadGate>(current.Features.Get<ReadGate>());
            using var stream = await feature.AcceptAsync();

            Assert.True(stream.CanRead);
            Assert.True(stream.CanWrite);
            Assert.False(stream.CanSeek);
            Assert.Throws<NotSupportedException>(() =>
            {
                return stream.Length;
            });
            Assert.Throws<NotSupportedException>(() =>
            {
                return stream.Position;
            });
            Assert.Throws<NotSupportedException>(() =>
            {
                stream.Position = 0;
            });
            Assert.Throws<NotSupportedException>(() =>
            {
                stream.Seek(0, SeekOrigin.Begin);
            });
            Assert.Throws<NotSupportedException>(() =>
            {
                stream.SetLength(0);
            });

            gate.Pause();
            byte[] frame = [0x89, 0];
#pragma warning disable VSTHRD103, CA1835 // Exercise the synchronous and array overloads over an in-memory stream.
            stream.Write(frame, 0, 1);
            stream.Write(frame.AsSpan(1, 1));
            await stream.WriteAsync(frame, 0, frame.Length, Cancelled);
            await stream.WriteAsync(frame.AsMemory(), Cancelled);
            stream.Flush();
#pragma warning restore VSTHRD103, CA1835
            await stream.FlushAsync(Cancelled);
            Assert.Equal(new byte[] { 0x89, 0, 0x89, 0, 0x89, 0 }, inner.ToArray());

            inner.Position = 0;
            var read = new byte[1];
            var pending = stream.ReadAsync(read.AsMemory(), Cancelled).AsTask();
            Assert.False(pending.IsCompleted);
            var resumed = gate.Resumed();

            gate.Partway(true);
            Assert.Equal(1, await pending.WaitAsync(Cancelled));
            Assert.Equal(0x89, read[0]);
            Assert.False(resumed.IsCompleted);
            gate.Partway(false);

            await ending.CancelAsync();
            await resumed.WaitAsync(Cancelled);
            Assert.True(gate.IsDropping);
            await stream.CopyToAsync(Stream.Null, Cancelled);
        }, () =>
        {
            return new FrameMeter(new FrameMeter.MeterOptions { MaximumMessageBytes = 16, IsServer = false });
        }
        ));
    }

    [Fact]
    public async Task A_gated_read_reports_an_IO_failure_and_can_read_again()
    {
        using var inner = new ReadOnceFailed();
        var context = new DefaultHttpContext();
        context.Features.Set<IHttpExtendedConnectFeature>(new ExtendedConnect(inner));

        await ReadGate.Gating(context, (async current =>
        {
            var feature = Assert.IsAssignableFrom<IHttpExtendedConnectFeature>(current.Features.Get<IHttpExtendedConnectFeature>());
            using var stream = await feature.AcceptAsync();
            var frame = new byte[2];

            Assert.Equal(0, await stream.ReadAsync(Memory<byte>.Empty, Cancelled));
            Assert.Same(inner.Failure, await Assert.ThrowsAsync<IOException>(async () =>
            {
                await stream.ReadExactlyAsync(frame.AsMemory(), Cancelled);
            }));
            Assert.Equal(2, await stream.ReadAsync(frame.AsMemory(), Cancelled));
            Assert.Equal(new byte[] { 0x89, 0 }, frame);
            Assert.Equal(0, await stream.ReadAsync(frame.AsMemory(), Cancelled));
        }, () =>
        {
            return new FrameMeter(new FrameMeter.MeterOptions { MaximumMessageBytes = 16, IsServer = false });
        }
        ));
    }

    [Fact]
    public void Pausing_after_the_socket_ends_marks_its_reads_for_dropping()
    {
        var gate = new ReadGate
        {
            Meter = new FrameMeter(new FrameMeter.MeterOptions { MaximumMessageBytes = 16, IsServer = false }),
        };

        gate.End();
        Assert.False(gate.IsDropping);
        gate.Pause();
        Assert.True(gate.IsDropping);
        Assert.True(gate.Readable().IsCompletedSuccessfully);
        Assert.True(gate.Resumed().IsCompletedSuccessfully);

        gate.Open(isForGood: true);
        gate.Pause();
        Assert.True(gate.IsReadingOn);
        Assert.True(gate.Readable().IsCompletedSuccessfully);
    }

    private sealed class ReadOnceFailed() : MemoryStream(new byte[] { 0x89, 0 })
    {
        private bool _failed;

        public IOException Failure { get; } = new("one read failed");

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (!_failed && !buffer.IsEmpty)
            {
                _failed = true;
                return ValueTask.FromException<int>(Failure);
            }

            return base.ReadAsync(buffer, cancellationToken);
        }
    }

    private sealed class UpgradeAnswer(byte[] payload) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.SwitchingProtocols)
            {
                Content = new StreamContent(new MemoryStream(payload)),
            });
        }
    }

    private sealed class ExtendedConnect(Stream stream) : IHttpExtendedConnectFeature
    {
        public bool IsExtendedConnect
        {
            get
            {
                return true;
            }
        }

        public string Protocol
        {
            get
            {
                return "websocket";
            }
        }

        public ValueTask<Stream> AcceptAsync()
        {
            return ValueTask.FromResult(stream);
        }
    }
}
