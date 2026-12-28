using System.Reflection;

namespace Bead.Tests;

/// <summary>The benches of one transport: a server that draws each connection, and one that answers none.</summary>
internal interface IClientBenches
{
    /// <summary>A client on the clock given, its server drawing each connection.</summary>
    Task<ClientBench> Live(TimeProvider clock);

    /// <summary>A client on the clock given, its connect left pending by a server that answers nothing.</summary>
    Task<ClientBench> Silent(TimeProvider clock);
}

/// <summary>
/// What every transport's client does alike (spec 15.15, decision 0063), each held once here and
/// played by the test of its title in each transport's file.
/// </summary>
internal static class ClientContract
{
    private const string DisposedWords = "the transport client was disposed as it connected";

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    /// <summary>A client is reconnecting as its reconnect event is told, from open and from closed.</summary>
    public static async Task TellsReconnectOnceReconnecting(IClientBenches benches)
    {
        foreach (var isOpen in new[] { true, false })
        {
            await using var bench = await benches.Live(TimeProvider.System);

            await bench.Connect(Cancelled);

            if (!isOpen)
            {
                await bench.Client.CloseConnection();
            }

            var closes = bench.Closes.Count;
            var states = new List<ReadyState>();
            var isAnswered = false;
            Task<string>? sending = null;
            Task[] asked = [];

            ((IRouterClientTransport)bench.Client).Reconnect += () =>
            {
                states.Add(bench.State);
                sending = SendRefusals.Of(bench.Client);
                asked = [bench.Client.CloseConnection(), bench.Connect(Cancelled), bench.Client.Reconnect()];
                isAnswered = sending.IsCompleted && asked.All((asking) =>
                {
                    return asking.IsCompleted;
                });
                states.Add(bench.State);
            };

            await bench.Client.Reconnect().WaitAsync(ClientBench.Patience, Cancelled);

            Assert.NotNull(sending);
            Assert.True(isAnswered, "each is refused as it is asked");
            Assert.Equal([ReadyState.Reconnecting, ReadyState.Reconnecting], states);
            Assert.Equal("DisconnectException: the transport client is reconnecting, not open", await sending);
            Assert.Equal(ReadyState.Reconnecting, (await Assert.ThrowsAsync<ReadyStateException>(() =>
            {
                return asked[0];
            })).Got);

            foreach (var refused in asked[1..])
            {
                Assert.Equal("the transport client is already reconnecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
                {
                    return refused;
                })).Message);
            }

            // it opened, once, and the connection before it, replaced or closed, ended at its server
            await ClientBench.Until(
                () =>
                {
                    return bench.Drawn == 2 && bench.Ended.Count == 1;
                },
                "its server draws one more, and hears the first end");
            await bench.Quiet();
            Assert.Equal((ReadyState.Open, 2, 1, closes), (bench.State, bench.Drawn, bench.Ended.Count, bench.Closes.Count));
        }
    }

    /// <summary>A dispose made as the reconnect event is told ends the reconnection, and tells no close.</summary>
    public static async Task DisposedByAListenerOfReconnect(IClientBenches benches)
    {
        foreach (var isOpen in new[] { true, false })
        {
            await using var bench = await benches.Live(TimeProvider.System);

            await bench.Connect(Cancelled);

            if (!isOpen)
            {
                await bench.Client.CloseConnection();
            }

            var closes = bench.Closes.Count;
            Task? disposing = null;

            ((IRouterClientTransport)bench.Client).Reconnect += () =>
            {
                disposing = bench.Client.DisposeAsync().AsTask();
            };

            var reconnecting = bench.Client.Reconnect();

            Assert.NotNull(disposing);
            await disposing.WaitAsync(ClientBench.Patience, Cancelled);
            Assert.Equal(ReadyState.Closed, bench.State);
            Assert.Equal("the reconnection was cancelled", (await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return reconnecting.WaitAsync(ClientBench.Patience, Cancelled);
            })).Message);

            // ! no close, even from open: the connection replaced is taken out as the state turns to
            // reconnecting, and goes without one. No attempt goes after the dispose
            await bench.AllEnded(1);
            await bench.Quiet();
            Assert.Equal((ReadyState.Closed, 1, closes), (bench.State, bench.Drawn, bench.Closes.Count));
        }
    }

    /// <summary>
    /// A reconnection ended in the step its attempt opened in, by its token, by a dispose, or by a
    /// disconnect then its token, settles cancelled, one close told in all.
    /// </summary>
    public static async Task ClosesWhatTheLastAttemptOpened(IClientBenches benches)
    {
        foreach (var ending in new[] { "token", "dispose", "disconnect" })
        {
            var clock = new HookedClock(TimeProvider.System);
            await using var bench = await benches.Live(clock);
            using var source = new CancellationTokenSource();
            Task ended = Task.CompletedTask;

            await bench.Connect(Cancelled);

            // the timer of the attempt's connect is let go of once it opened, before it settles
            clock.LetGo = (due) =>
            {
                if (due != ClientBench.Opening || bench.State != ReadyState.Open)
                {
                    return;
                }

                clock.LetGo = null;

                if (ending == "dispose")
                {
                    ended = bench.Client.DisposeAsync().AsTask();

                    return;
                }

                if (ending == "disconnect")
                {
                    ended = bench.Client.CloseConnection();
                }

                source.Cancel();
            };

            var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return bench.Client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 1, CancellationToken = source.Token }).WaitAsync(ClientBench.Patience, Cancelled);
            });

            Assert.Null(clock.LetGo);
            Assert.Equal((ending, "the reconnection was cancelled"), (ending, cancelled.Message));

            if (ending == "token")
            {
                // told before the reconnection settled
                Assert.Equal([(true, false)], bench.Closes);
            }

            if (ending != "dispose")
            {
                Assert.Equal(source.Token, cancelled.CancellationToken);
            }

            await ended.WaitAsync(ClientBench.Patience, Cancelled);
            await bench.AllEnded(2);
            await bench.Quiet();
            Assert.Equal((ending, ReadyState.Closed), (ending, bench.State));
            Assert.Equal([(true, false)], bench.Closes);
        }
    }

    /// <summary>A connect whose timeout its clock refuses fails with what the clock threw, nothing sent.</summary>
    public static async Task FailsAConnectItsClockCannotArm(IClientBenches benches)
    {
        var clock = new RefusingClock(TimeProvider.System) { Refused = ClientBench.Opening };
        await using var bench = await benches.Silent(clock);
        var refused = await Assert.ThrowsAnyAsync<InvalidOperationException>(() =>
        {
            return bench.Connect(Cancelled).WaitAsync(ClientBench.Patience, Cancelled);
        });

        Assert.Equal(clock.Refusal.Message, refused.Message);
        Assert.Same(clock.Refusal, refused.InnerException);
        Assert.Equal(ReadyState.Closed, bench.State);
        await bench.Quiet();
        Assert.Equal((0, ReadyState.Closed), (bench.Reached, bench.State));
        Assert.Empty(bench.Closes);
    }

    /// <summary>
    /// A connect fails by the first of its ends, whichever comes after it, in the words and the type
    /// of that end, its client closed.
    /// </summary>
    public static async Task FailsByTheFirstOfItsEnds(IClientBenches benches)
    {
        string[] ends = ["cancel", "dispose", "timeout"];

        foreach (var first in ends)
        {
            foreach (var second in ends.Where((end) =>
            {
                return end != first;
            }))
            {
                var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
                await using var bench = await benches.Silent(clock);
                using var source = new CancellationTokenSource();
                var connecting = bench.Connect(source.Token);

                Assert.Contains(ClientBench.Opening, await clock.UntilArmed(ClientBench.Opening, ClientBench.Patience));
                await ClientBench.Until(
                    () =>
                    {
                        return bench.Reached == 1;
                    },
                    "its connect reaches its server");

                Task[] made = [End(first), End(second)];

                AssertEnd(await Failed(connecting), (first, source.Token, bench));
                await Task.WhenAll(made).WaitAsync(ClientBench.Patience, Cancelled);
                Assert.Equal(ReadyState.Closed, bench.State);
                Assert.Empty(bench.Closes);

                Task End(string end)
                {
                    if (end == "dispose")
                    {
                        return bench.Client.DisposeAsync().AsTask();
                    }

                    if (end == "timeout")
                    {
                        return clock.Advance(ClientBench.Opening);
                    }

                    // * its callbacks run apart: what comes after it finds the token cancelled all the same
                    return source.CancelAsync();
                }
            }
        }

        // its token cancelled before it: refused, nothing moved
        await using (var bench = await benches.Silent(TimeProvider.System))
        {
            using var source = new CancellationTokenSource();

            await source.CancelAsync();
            AssertEnd(await Failed(bench.Connect(source.Token)), ("cancel", source.Token, bench));
            Assert.Equal((ReadyState.Uninitialized, 0), (bench.State, bench.Reached));
        }

        // a dispose made by a callback of its token, registered before the connect: second to the cancel
        await using (var bench = await benches.Silent(TimeProvider.System))
        {
            using var source = new CancellationTokenSource();
            Task? disposing = null;

            await using var registered = source.Token.Register(() =>
            {
                disposing = bench.Client.DisposeAsync().AsTask();
            });
            var connecting = bench.Connect(source.Token);

            await source.CancelAsync();
            AssertEnd(await Failed(connecting), ("cancel", source.Token, bench));
            Assert.NotNull(disposing);
            await disposing.WaitAsync(ClientBench.Patience, Cancelled);
            Assert.Equal(ReadyState.Closed, bench.State);
        }

        // disposed by its clock, as that clock is asked for the connect's timer
        var disposer = new HookedClock(TimeProvider.System);

        await using (var bench = await benches.Silent(disposer))
        {
            Task? disposing = null;

            disposer.Asked = (due) =>
            {
                if (due == ClientBench.Opening)
                {
                    disposing = bench.Client.DisposeAsync().AsTask();
                }
            };

            AssertEnd(await Failed(bench.Connect(Cancelled)), ("dispose", Cancelled, bench));
            Assert.NotNull(disposing);
            await disposing.WaitAsync(ClientBench.Patience, Cancelled);
            Assert.Equal(ReadyState.Closed, bench.State);
        }
    }

    /// <summary>
    /// A dispose that waits for the client's gate as the turn that opens it runs, which comes
    /// <paramref name="before"/> turns after the first: the connect opened, so the dispose closes it
    /// cleanly, told at both ends.
    /// </summary>
    public static async Task DisposedAsItOpens(IClientBenches benches, int before)
    {
        await using var bench = await benches.Live(TimeProvider.System);
        var gate = Assert.IsType<Lock>(bench.Client.GetType().GetField("_gate", BindingFlags.Instance | BindingFlags.NonPublic)?.GetValue(bench.Client));
        var continuations = new HeldContinuations((ClientBench.Patience, Cancelled));
        Task connecting;

        // ! answered once the call returned: a connect answered within it opens with no turn to hold
        using (bench.Hold())
        {
            connecting = continuations.Begin(() =>
            {
                return bench.Connect(Cancelled);
            });
        }

        for (var turn = 0; turn < before; turn += 1)
        {
            await continuations.RunOne();
        }

        var opens = await continuations.Next();
        var disposing = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);
        var disposer = new Thread(() =>
        {
            disposing.SetResult(bench.Client.DisposeAsync().AsTask());
        })
        {
            IsBackground = true,
        };
        var opened = ReadyState.Uninitialized;

        Assert.Equal(ReadyState.Connecting, bench.State);
        await Task.Run(
            () =>
            {
                // ! the turn that opens runs once the dispose's own thread waits, for the gate held here
                lock (gate)
                {
                    disposer.Start();
                    Assert.True(SpinWait.SpinUntil(() => { return disposer.ThreadState.HasFlag(ThreadState.WaitSleepJoin); }, ClientBench.Patience));
                    opens();
                    opened = bench.State;
                }
            },
            Cancelled);

        Assert.Equal(ReadyState.Open, opened);
        await continuations.Until(connecting);
        await connecting;
        await (await disposing.Task.WaitAsync(ClientBench.Patience, Cancelled)).WaitAsync(ClientBench.Patience, Cancelled);
        await bench.AllEnded(1);
        await bench.Quiet();
        Assert.Equal(ReadyState.Closed, bench.State);
        Assert.Equal([(true, false)], bench.Closes);
        Assert.Equal([true], bench.Ended);
    }

    /// <summary>A cancel heard as the opening turn runs fails the connect before its callback.</summary>
    public static async Task CancelledAsItOpens(IClientBenches benches, int before)
    {
        await using var bench = await benches.Live(TimeProvider.System);
        using var source = new CancellationTokenSource();
        using var released = new ManualResetEventSlim();
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var continuations = new HeldContinuations((ClientBench.Patience, Cancelled));
        CancellationTokenRegistration registered = default;
        Task connecting;

        // ! answered once the call returned: a connect answered within it opens with no turn to hold
        using (bench.Hold())
        {
            connecting = continuations.Begin(() =>
            {
                var begun = bench.Connect(source.Token);

                // ! registered last on the connect's thread, so cancellation runs this callback first
                registered = source.Token.UnsafeRegister((_) =>
                {
                    held.TrySetResult();
                    released.Wait(ClientBench.Patience);
                }, null);

                return begun;
            });
        }

        for (var turn = 0; turn < before; turn += 1)
        {
            await continuations.RunOne();
        }

        var opens = await continuations.Next();
        Assert.Equal(ReadyState.Connecting, bench.State);
        var cancelling = source.CancelAsync();

        try
        {
            await held.Task.WaitAsync(ClientBench.Patience, Cancelled);
            opens();
        }
        finally
        {
            released.Set();
            await cancelling;
            await registered.DisposeAsync();
        }

        var failed = await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
        {
            await continuations.Until(connecting);
            await connecting;
        });

        Assert.Equal(source.Token, failed.CancellationToken);
        Assert.Equal("the connect was cancelled", failed.Message);
        await bench.Quiet();
        Assert.Equal(ReadyState.Closed, bench.State);
        Assert.Empty(bench.Closes);
        Assert.Single(bench.Ended);
    }

    /// <summary>
    /// A dispose waits for no callback a handler registered on its connect's token, one that throws or
    /// one that blocks: it settles, and the connect says it was disposed.
    /// </summary>
    public static async Task DisposedWhateverItsHandlerRegistered(Func<HttpMessageHandler, ClientBench> given)
    {
        using var released = new ManualResetEventSlim();

        Action throwing = () =>
        {
            throw new InvalidOperationException("the callback failed");
        };
        Action blocking = () =>
        {
            // well past what the dispose is given, so one that waits for it fails
            released.Wait(ClientBench.Patience * 3);
        };

        // the callback runs apart from the dispose, which could meet it in one round and not in
        // another
        foreach (var cancelled in Enumerable.Repeat(throwing, 100).Append(blocking))
        {
            using var handler = new RegisteringHandler(cancelled);
            await using var bench = given(handler);
            var connecting = bench.Connect(Cancelled);

            await handler.Asked.Task.WaitAsync(ClientBench.Patience, Cancelled);
            await bench.Client.DisposeAsync().AsTask().WaitAsync(ClientBench.Patience, Cancelled);
            AssertEnd(await Failed(connecting), ("dispose", Cancelled, bench));
            Assert.Equal(ReadyState.Closed, bench.State);
        }

        released.Set();
    }

    // what a connect failed with, awaited within a patience; none when it opened
    private static async Task<Exception?> Failed(Task connecting)
    {
        return await Record.ExceptionAsync(() =>
        {
            return connecting.WaitAsync(ClientBench.Patience, Cancelled);
        });
    }

    // the exception of one end, whole: its type, its words, its token, nothing inside
    private static void AssertEnd(Exception? failure, (string End, CancellationToken Token, ClientBench Bench) expected)
    {
        var (end, token, bench) = expected;

        Assert.NotNull(failure);

        if (end == "cancel")
        {
            Assert.Equal((typeof(OperationCanceledException), "the connect was cancelled"), (failure.GetType(), failure.Message));
            Assert.Equal(token, Assert.IsType<OperationCanceledException>(failure).CancellationToken);
        }
        else if (end == "timeout")
        {
            Assert.Equal((typeof(TimeoutException), "timed out after 9731ms"), (failure.GetType(), failure.Message));
        }
        else
        {
            Assert.Equal((bench.DisposedAs, DisposedWords), (failure.GetType(), failure.Message));
        }

        Assert.Null(failure.InnerException);
    }

    // registers its callback on the token of an exchange, which it never answers
    private sealed class RegisteringHandler(Action cancelled) : HttpMessageHandler
    {
        public TaskCompletionSource Asked { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            cancellationToken.Register(cancelled);
            Asked.TrySetResult();

            return new TaskCompletionSource<HttpResponseMessage>().Task;
        }
    }
}
