using System.Collections.Concurrent;

namespace Bead.Tests;

/// <summary>
/// <see cref="Client{TTransport}"/>: its layers built on the transport given, what it hands that
/// transport, and how it takes them apart. The TypeScript side's <c>client.test.ts</c> holds the
/// same sentences for <c>createClient</c>.
/// </summary>
public sealed class ClientTests
{
    // constants

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    private static readonly Procedure Echo = new() { ServiceId = 2, ProcedureId = 1, ProcedureName = "echo", ServiceRevision = 3 };

    private static readonly RequestDependencies<string, string> Text = new() { Serializer = new TextPayloads() };

    // helpers

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    // definition

    [Fact]
    public async Task Connects_disconnects_and_reconnects_through_its_transport_with_the_options_given()
    {
        var transport = new EchoTransport();
        await using var client = new Client<EchoTransport>(transport);
        var connect = new EchoConnectOptions { Host = "h" };
        var disconnect = new TransportClientDisconnectOptions { IsClean = false };

        // * its connect is its transport's own, with that transport's options
        await client.Transport.Connect(connect);
        await client.Disconnect(disconnect);
        Assert.Equal("given up", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 2 });
        })).Message);

        var calls = transport.Calls;

        Assert.Equal(3, calls.Count);
        Assert.Equal(("Connect", (object?)connect), calls[0]);
        Assert.Equal(("CloseConnection", (object?)disconnect), calls[1]);
        Assert.Equal("Reconnect", calls[2].Name);

        // the options given, with a token its dispose cancels
        var reconnect = Assert.IsType<TransportClientReconnectOptions>(calls[2].Options);

        Assert.Equal(2, reconnect.MaximumAttempts);
        Assert.True(reconnect.CancellationToken.CanBeCanceled);
        Assert.Same(transport, client.Transport);
        Assert.Same(transport, client.Router.Transport);
    }

    [Fact]
    public async Task Builds_its_router_on_its_transport_and_its_services_on_its_router()
    {
        await using var client = new Client<EchoTransport>(new EchoTransport());

        Assert.Equal("hello", await client.Services.GetRequest(Echo, Text)("hello")().WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task A_dispose_cancels_a_reconnection_under_way_and_a_token_given_still_cancels_it_too()
    {
        var client = new Client<EchoTransport>(new EchoTransport());
        await using var other = new Client<EchoTransport>(new EchoTransport());
        using var source = new CancellationTokenSource();

        var byDispose = client.Reconnect();
        var byToken = other.Reconnect(new TransportClientReconnectOptions { CancellationToken = source.Token });

        await client.DisposeAsync();
        await source.CancelAsync();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return byDispose.WaitAsync(Patience, Cancelled);
        });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return byToken.WaitAsync(Patience, Cancelled);
        });
    }

    [Fact]
    public async Task Await_using_takes_the_layers_apart_in_reverse_the_router_lets_go_then_the_transport_closes()
    {
        var transport = new EchoTransport();
        var errors = new ConcurrentQueue<Exception>();

        await using (var client = new Client<EchoTransport>(transport))
        {
            client.Router.Error += errors.Enqueue;
            Assert.True(transport.IsHeard);
        }

        // * the transport closed once its router no longer heard it
        Assert.Equal([("DisposeAsync", (object?)false)], transport.Calls);
        Assert.Empty(errors);
    }

    // stand-ins

    private sealed record EchoConnectOptions
    {
        public required string Host { get; init; }
    }

    private sealed class TextPayloads : IRequestSerializerClient<string, string>
    {
        public ReadOnlyMemory<byte> Encode(string request)
        {
            return Payloads.WriteText(request);
        }

        public string Decode(ReadOnlyMemory<byte> response)
        {
            return Payloads.ReadText(response);
        }
    }

    // a transport that records its calls, and answers each request with its own payload, in a
    // later turn
    private sealed class EchoTransport : IClientTransport
    {
        private readonly ConcurrentQueue<(string Name, object? Options)> _calls = new();

        public TimeProvider Clock
        {
            get
            {
                return TimeProvider.System;
            }
        }

        public event Action<TransportMessage>? Message;

        public event Action<bool, bool>? Close
        {
            add
            {
            }

            remove
            {
            }
        }

        // each call, by its name, with the options it was given
        public List<(string Name, object? Options)> Calls
        {
            get
            {
                return [.. _calls];
            }
        }

        // whether a router hears it
        public bool IsHeard
        {
            get
            {
                return Message is not null;
            }
        }

        // its router paused and resumed it, which hands what it hands all the same: no test of
        // this one's reaches a bound
        public void Pause()
        {
        }

        public void Resume()
        {
        }

        public Task Connect(EchoConnectOptions options)
        {
            _calls.Enqueue(("Connect", options));

            return Task.CompletedTask;
        }

        public Task CloseConnection(TransportClientDisconnectOptions? options = null)
        {
            _calls.Enqueue(("CloseConnection", options));

            return Task.CompletedTask;
        }

        // a reconnection that only its token ends, as one still attempting, or one given up at
        // once when told its attempts
        public Task Reconnect(TransportClientReconnectOptions? options = null)
        {
            _calls.Enqueue(("Reconnect", options));

            if (options?.MaximumAttempts is not null)
            {
                return Task.FromException(new InvalidOperationException("given up"));
            }

            var attempting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var token = options?.CancellationToken ?? CancellationToken.None;

            token.Register(() =>
            {
                attempting.TrySetCanceled(token);
            });

            return attempting.Task;
        }

        public Task Send(TransportMessage message)
        {
            var request = EnvelopeCodec.ReadEnvelope(message.Bytes.Span, new EnvelopeReadOptions { Side = RouterSide.Server });

            // a result on the request's own call id, with its own payload
            if (request?.Kind == EnvelopeKind.Request)
            {
                var result = EnvelopeCodec.WriteEnvelope(new Envelope { Header = new ResultHeader { CallId = request.Header.CallId }, Payload = request.Payload });

                ThreadPool.QueueUserWorkItem((_) =>
                {
                    Message?.Invoke(new TransportMessage(result, false));
                });
            }

            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            _calls.Enqueue(("DisposeAsync", IsHeard));

            // a message nobody may hear any more
            Message?.Invoke(new TransportMessage(Array.Empty<byte>(), false));

            return ValueTask.CompletedTask;
        }
    }
}
