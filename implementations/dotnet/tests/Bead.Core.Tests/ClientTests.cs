using System.Collections.Concurrent;
using Microsoft.Extensions.Time.Testing;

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

    // a memory server, and a client connected to it over a memory transport, both telling on one
    // scheduler, the client on `clock`: what the server heard of it, in order, each envelope's kind,
    // then its close
    private static async Task<Served> Serve(TimeProvider? clock = null)
    {
        var scheduler = new SerialScheduler();
        var server = new MemoryTransportServer(new MemoryTransportServerOptions { Scheduler = scheduler });
        var served = new Served
        {
            Scheduler = scheduler,
            Server = server,
            Client = new Client<MemoryTransportClient>(new MemoryTransportClient(new MemoryTransportClientOptions { Clock = clock, Scheduler = scheduler })),
        };
        var connections = new List<string>();

        server.Connection += connections.Add;
        server.Message += (message, _) =>
        {
            var envelope = EnvelopeCodec.ReadEnvelope(message.Bytes.Span, new EnvelopeReadOptions { Side = RouterSide.Server });

            served.Hear(envelope?.Kind == EnvelopeKind.Request ? "request" : $"kind {envelope?.Kind}");
        };
        server.Close += (_, _) =>
        {
            served.Hear("close");
        };
        await server.Start();
        await served.Client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = server, CancellationToken = Cancelled });
        served.ConnectionHandle = Assert.Single(connections);

        return served;
    }

    // how a call settled: "resolved", or the message of what it failed with
    private static async Task<string> OutcomeOf(Task settling)
    {
        try
        {
            await settling.WaitAsync(Patience, Cancelled);

            return "resolved";
        }
        catch (Exception reason) when (reason is not TimeoutException)
        {
            return $"{reason.GetType().Name}: {reason.Message}";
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
        await client.Connect(connect);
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

    // spec 15.15: its application's misuse, refused by the client itself whatever its transport holds
    [Theory]
    [InlineData(ReadyState.Closed)]
    [InlineData(ReadyState.Open)]
    public async Task Refuses_a_connect_or_a_reconnect_made_once_its_dispose_was_called_its_transport_never_asked(ReadyState ready)
    {
        var transport = new EchoTransport { ReadyState = ready };
        var client = new Client<EchoTransport>(transport);

        async Task Refused()
        {
            var connect = await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            {
                return client.Connect(new EchoConnectOptions { Host = "h" });
            });
            var reconnect = await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            {
                return client.Reconnect();
            });

            Assert.Equal("the client is disposed", connect.Message);
            Assert.Equal("the client is disposed", reconnect.Message);
        }

        var disposing = client.DisposeAsync();

        await Refused();
        await disposing;
        await Refused();
        Assert.Equal(["DisposeAsync"], transport.Calls.Select((call) =>
        {
            return call.Name;
        }));
    }

    // spec 15.15: nothing opens once its dispose was called
    [Fact]
    public async Task A_dispose_ends_a_transport_that_holds_no_connection_within_its_call_a_connect_under_way_with_it()
    {
        foreach (var ready in new[] { ReadyState.Uninitialized, ReadyState.Connecting, ReadyState.Reconnecting, ReadyState.Closed })
        {
            var transport = new EchoTransport { ReadyState = ready };
            var disposing = new Client<EchoTransport>(transport).DisposeAsync();

            Assert.Equal("DisposeAsync", Assert.Single(transport.Calls).Name);
            await disposing;
            Assert.Single(transport.Calls);
        }

        await using var server = new MemoryTransportServer();

        await server.Start();

        var client = new Client<MemoryTransportClient>(new MemoryTransportClient());
        var connecting = OutcomeOf(client.Connect(new MemoryTransportClientConnectOptions { Server = server }));
        var disposed = client.DisposeAsync();

        Assert.NotEqual(ReadyState.Connecting, client.Transport.ReadyState);
        await disposed;

        // * it opened before the call, or never does
        Assert.Contains(await connecting, (string[])["resolved", "ConnectException: the transport client was disposed as it connected"]);
        Assert.Equal(ReadyState.Closed, client.Transport.ReadyState);
    }

    [Fact]
    public async Task A_connect_dropped_as_it_is_made_goes_on_over_a_transport_its_application_writes()
    {
        var transport = new EchoTransport();
        await using var client = new Client<EchoTransport>(transport);

        _ = client.Connect(new EchoConnectOptions { Host = "h" });
        Assert.Equal("Connect", Assert.Single(transport.Calls).Name);
    }

    [Fact]
    public async Task Builds_its_router_on_its_transport_and_its_services_on_its_router()
    {
        await using var client = new Client<EchoTransport>(new EchoTransport());

        Assert.Equal("hello", await client.Services.GetRequest(Echo, Text)("hello").WaitAsync(Patience, Cancelled));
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

    // spec 15.15, decision 0059
    [Fact]
    public async Task A_dispose_ends_a_reconnection_under_way_as_it_is_made()
    {
        var transport = new EchoTransport();
        var client = new Client<EchoTransport>(transport);
        var reconnecting = client.Reconnect();
        var handed = Assert.IsType<TransportClientReconnectOptions>(Assert.Single(transport.Calls).Options).CancellationToken;

        var disposing = client.DisposeAsync();

        // * its token cancelled before the dispose returns, so its transport starts no attempt after it
        Assert.True(handed.IsCancellationRequested);
        await disposing;
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(Patience, Cancelled);
        });
    }

    [Fact]
    public async Task A_dispose_takes_the_layers_apart_in_reverse_the_router_lets_go_then_the_transport_closes()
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

    // spec 9.1
    [Fact]
    public async Task A_call_made_just_before_a_client_s_dispose_goes_then_its_transport_closes()
    {
        await using var served = await Serve();
        var calling = OutcomeOf(served.Client.Services.GetRequest(Echo, Text)("made"));

        await served.Client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);
        await served.Closed.Task.WaitAsync(Patience, Cancelled);
        await served.Scheduler.WhenIdle().WaitAsync(Patience, Cancelled);

        Assert.Equal(["request", "close"], served.Heard);
        Assert.Equal("DisconnectException: the router was disposed before the answer", await calling);
    }

    // spec 9.0, 9.1: what its router's error listener makes is taken in a later turn, the call
    // before the dispose, whose transport closes once the call went
    [Fact]
    public async Task A_call_made_just_before_a_client_s_dispose_within_a_telling_goes_then_its_transport_closes()
    {
        foreach (var isDisposed in new[] { false, true })
        {
            await using var served = await Serve();
            var made = new TaskCompletionSource<(Task<string> Calling, Task Disposing)>(TaskCreationOptions.RunContinuationsAsynchronously);
            var tellings = 0;

            served.Client.Router.Error += (_) =>
            {
                if (Interlocked.Increment(ref tellings) == 1)
                {
                    made.SetResult((
                        OutcomeOf(served.Client.Services.GetRequest(Echo, Text)("made")),
                        isDisposed ? served.Client.DisposeAsync().AsTask() : Task.CompletedTask));
                }
            };

            // * bytes that are no envelope, which its router reports within a telling
            await served.Server.Send(new TransportMessage(new byte[] { 0xff, 0xff, 0xff }, false), served.ConnectionHandle);

            var (calling, disposing) = await made.Task.WaitAsync(Patience, Cancelled);

            await disposing.WaitAsync(Patience, Cancelled);
            await served.Client.Router.Core.Loop.WhenIdle().WaitAsync(Patience, Cancelled);
            await served.Scheduler.WhenIdle().WaitAsync(Patience, Cancelled);
            Assert.Equal(1, tellings);

            if (!isDisposed)
            {
                // * the control: the trigger tells within a telling, the call goes, and the
                // connection stays open
                Assert.Equal(["request"], served.Heard);
                Assert.Equal(ReadyState.Open, served.Client.Transport.ReadyState);

                continue;
            }

            await served.Closed.Task.WaitAsync(Patience, Cancelled);
            await served.Scheduler.WhenIdle().WaitAsync(Patience, Cancelled);
            Assert.Equal(["request", "close"], served.Heard);
            Assert.Equal("DisconnectException: the router was disposed before the answer", await calling);
        }
    }

    // spec 15.15: the second in the turn of the first, before any await, its memory transport's
    // close waiting on nothing
    [Fact]
    public async Task A_client_s_second_dispose_settles_with_the_first_its_transport_closing_once()
    {
        var clock = new FakeTimeProvider();
        await using var served = await Serve(clock);
        var closes = new ConcurrentQueue<(bool, bool)>();

        served.Client.Transport.Close += (isClean, isQuick) =>
        {
            closes.Enqueue((isClean, isQuick));
        };

        var first = OutcomeOf(served.Client.DisposeAsync().AsTask());
        var second = OutcomeOf(served.Client.DisposeAsync().AsTask());

        Assert.Equal(["resolved", "resolved"], await Task.WhenAll(first, second));

        // past 1 s on the test's clock, then what the server is handed
        clock.Advance(TimeSpan.FromMilliseconds(1_001));
        await served.Closed.Task.WaitAsync(Patience, Cancelled);
        await served.Scheduler.WhenIdle().WaitAsync(Patience, Cancelled);

        Assert.Equal(["close"], served.Heard);
        Assert.Equal([(true, false)], closes);
    }

    [Fact]
    public async Task A_client_s_dispose_gives_what_its_transport_s_dispose_failed_with_its_router_disposed_all_the_same()
    {
        var failed = new InvalidOperationException("its transport failed to close");
        var transport = new EchoTransport { DisposeFailure = failed };
        var client = new Client<EchoTransport>(transport);
        var echo = client.Services.GetRequest(Echo, Text);

        Assert.Same(failed, await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);
        }));

        // * a later dispose settles with the first, its transport's not called again
        Assert.Same(failed, await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);
        }));
        Assert.Equal([("DisposeAsync", (object?)false)], transport.Calls);
        Assert.Equal("DisconnectException: the router was disposed", await OutcomeOf(echo("after")));
    }

    [Fact]
    public async Task A_client_disposes_of_all_it_holds_though_its_transport_throws_as_it_is_let_go_of_and_fails_with_it()
    {
        // * what its transport threw as it was let go of comes first, whatever its own dispose fails with
        foreach (var failure in new Exception?[] { null, new InvalidOperationException("the close") })
        {
            var transport = new ActingClientTransport { DisposeFailure = failure };
            var client = new Client<ActingClientTransport>(transport);
            var waiting = Acting.CallOf(client.Router, (TimeSpan.FromHours(1), []));

            await client.Router.Core.Loop.WhenIdle();
            transport.Removing = Acting.Refusing();
            Assert.Equal(Acting.ItsOwn, await Acting.OutcomeOf(client.DisposeAsync().AsTask()));
            Assert.Equal(Acting.ItsOwn, await Acting.OutcomeOf(client.DisposeAsync().AsTask()));
            Assert.Equal(Acting.Unanswered, await Acting.OutcomeOf(waiting));
            Assert.Equal(1, transport.Ended);
        }

        // * one removal that throws leaves its own listener on the transport, and no other
        var once = new ActingClientTransport();
        var other = new Client<ActingClientTransport>(once);

        once.Removing = Acting.Refusing(1);
        Assert.Equal(Acting.ItsOwn, await Acting.OutcomeOf(other.DisposeAsync().AsTask()));
        Assert.Equal((1, 1), (once.Listeners, once.Ended));
    }

    // stand-ins

    // a memory server, a client connected to it and what the server heard of it, in order
    private sealed class Served : IAsyncDisposable
    {
        private readonly ConcurrentQueue<string> _heard = new();

        public required SerialScheduler Scheduler { get; init; }

        public required MemoryTransportServer Server { get; init; }

        public required Client<MemoryTransportClient> Client { get; init; }

        public string ConnectionHandle { get; set; } = "";

        // settled once the server heard its client's close
        public TaskCompletionSource Closed { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public List<string> Heard
        {
            get
            {
                return [.. _heard];
            }
        }

        public void Hear(string what)
        {
            _heard.Enqueue(what);

            if (what == "close")
            {
                Closed.TrySetResult();
            }
        }

        public async ValueTask DisposeAsync()
        {
            await Client.DisposeAsync();
            await Server.DisposeAsync();
        }
    }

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
    private sealed class EchoTransport : IClientTransport<EchoConnectOptions>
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

        // where it stands: open, unless its test says otherwise
        public ReadyState ReadyState { get; set; } = ReadyState.Open;

        // each call, by its name, with the options it was given
        public List<(string Name, object? Options)> Calls
        {
            get
            {
                return [.. _calls];
            }
        }

        public Exception? DisposeFailure { get; init; }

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

            return DisposeFailure is null ? ValueTask.CompletedTask : ValueTask.FromException(DisposeFailure);
        }
    }
}
