using System.Collections.Concurrent;

namespace Bead.Tests;

/// <summary>
/// <see cref="TransportServerLife"/>: the ready state and the guards around a start and a stop, as
/// the TypeScript side's <c>createTransportServer</c> keeps them, before any transport fills them.
/// </summary>
public sealed class TransportServerLifeTests
{
    // constants

    private static readonly TransportServerAddress Bound = new("127.0.0.1", 50_000);

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    // helpers

    private static Task<TransportServerAddress> Start(TransportServerLife life, Func<CancellationToken, Task<TransportServerAddress>> starting)
    {
        return life.Start(starting, TestContext.Current.CancellationToken);
    }

    // a start that listens at once, counting each time it is reached
    private static Func<CancellationToken, Task<TransportServerAddress>> Starting(List<string> calls)
    {
        return (_) =>
        {
            calls.Add("start");

            return Task.FromResult(Bound);
        };
    }

    // a stop that ends at once, counting each time it is reached
    private static Func<Task> Stopping(List<string> calls)
    {
        return () =>
        {
            calls.Add("stop");

            return Task.CompletedTask;
        };
    }

    // settles once a start's token is cancelled
    private static async Task Ended(CancellationToken ending)
    {
        await Task.Delay(Patience, ending).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        Assert.True(ending.IsCancellationRequested, "its start's token cancelled");
    }

    // definition

    [Fact]
    public async Task Reports_a_stop_failure_from_dispose_and_shares_that_failure()
    {
        var life = new TransportServerLife();
        await Start(life, Starting([]));
        var reason = new IOException("the transport could not finish its stop");
        var disposing = life.Dispose(() =>
        {
            return Task.FromException(reason);
        });
        var again = life.Dispose(Stopping([]));

        Assert.Same(disposing, again);
        Assert.Same(reason, await Assert.ThrowsAsync<IOException>(() =>
        {
            return disposing;
        }));
        Assert.Equal(ReadyState.Closed, life.ReadyState);
        Assert.True(life.IsDisposed);
    }

    [Fact]
    public async Task Starts_reporting_where_it_listens()
    {
        var life = new TransportServerLife();

        Assert.Equal(ReadyState.Uninitialized, life.ReadyState);
        var bound = await Start(life, Starting([]));

        Assert.Equal(Bound, bound);
        Assert.Equal(("127.0.0.1", 50_000), (bound.Address, bound.Port));
        Assert.Equal(ReadyState.Open, life.ReadyState);
        Assert.True(life.IsOpen);
    }

    // decision 0003
    [Fact]
    public async Task Refuses_a_start_once_disposed_its_state_kept_and_disposes_once_stopping_it_first()
    {
        var calls = new List<string>();
        var life = new TransportServerLife();

        await Start(life, Starting(calls));

        // * two disposes: one stop, shared
        await Task.WhenAll(life.Dispose(Stopping(calls)), life.Dispose(Stopping(calls)));
        Assert.Equal(["start", "stop"], calls);
        Assert.Equal(ReadyState.Closed, life.ReadyState);
        Assert.True(life.IsDisposed);

        // * a start after it: its application's misuse, refused before the transport is reached
        Assert.Equal("the transport server is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return Start(life, Starting(calls));
        })).Message);
        Assert.Equal(["start", "stop"], calls);
        Assert.Equal(ReadyState.Closed, life.ReadyState);
    }

    [Fact]
    public async Task Rejects_a_second_start_with_an_InvalidOperationException_without_reaching_the_transport()
    {
        var calls = new List<string>();
        var life = new TransportServerLife();

        await Start(life, Starting(calls));

        var refused = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return Start(life, Starting(calls));
        });

        Assert.Equal("the transport server is already open", refused.Message);
        Assert.Equal(["start"], calls);
    }

    [Fact]
    public async Task Ends_CLOSED_when_the_transport_cannot_start_and_can_start_again()
    {
        var life = new TransportServerLife();

        var failed = await Assert.ThrowsAsync<IOException>(() =>
        {
            return Start(life, (_) =>
            {
                return Task.FromException<TransportServerAddress>(new IOException("taken"));
            });
        });

        Assert.Equal("taken", failed.Message);
        Assert.Equal(ReadyState.Closed, life.ReadyState);

        await Start(life, Starting([]));
        Assert.Equal(ReadyState.Open, life.ReadyState);

        await life.Stop(Stopping([]));
        await Start(life, Starting([]));
        Assert.Equal(ReadyState.Open, life.ReadyState);
    }

    [Fact]
    public async Task Rejects_a_second_start_while_the_first_is_still_starting()
    {
        var calls = new List<string>();
        var gate = new TaskCompletionSource<TransportServerAddress>(TaskCreationOptions.RunContinuationsAsynchronously);
        var life = new TransportServerLife();

        var starting = Start(life, (_) =>
        {
            calls.Add("start");

            return gate.Task;
        });

        var refused = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return Start(life, Starting(calls));
        });

        Assert.Equal("the transport server is already connecting", refused.Message);

        gate.SetResult(Bound);
        await starting;
        Assert.Equal(["start"], calls);
    }

    [Fact]
    public async Task Stops_at_once_when_never_started_or_already_stopped()
    {
        var calls = new List<string>();
        var life = new TransportServerLife();

        await life.Stop(Stopping(calls));
        await Start(life, Starting(calls));
        await life.Stop(Stopping(calls));
        await life.Stop(Stopping(calls));

        Assert.Equal(["start", "stop"], calls);
        Assert.Equal(ReadyState.Closed, life.ReadyState);
        Assert.False(life.IsOpen);
    }

    [Fact]
    public async Task Shares_a_stop_already_in_progress()
    {
        var calls = new List<string>();
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var life = new TransportServerLife();

        await Start(life, Starting(calls));

        var first = life.Stop(() =>
        {
            calls.Add("stop");

            return gate.Task;
        });
        var second = life.Stop(Stopping(calls));

        Assert.Same(first, second);
        Assert.Equal(ReadyState.Closing, life.ReadyState);
        Assert.False(life.IsOpen);

        gate.SetResult();
        await first;
        Assert.Equal(["start", "stop"], calls);
        Assert.Equal(ReadyState.Closed, life.ReadyState);
    }

    // decision 0003
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Ends_a_start_its_stop_or_its_dispose_meets_and_settles_once_it_let_go_of_what_that_start_bound(bool isDisposed)
    {
        var steps = new ConcurrentQueue<string>();
        var life = new TransportServerLife();
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task? stopping = null;
        (ReadyState State, bool IsStopped)? found = null;

        // * its body binds all the same, as a bind begun does, and ends by its token alone
        var starting = Failing(Start(life, async (ending) =>
        {
            await Ended(ending);
            await held.Task;
            steps.Enqueue("its body ended");

            return Bound;
        }));

        Assert.Equal(ReadyState.Connecting, life.ReadyState);
        Assert.False(life.IsOpen);

        var ending = isDisposed ? life.Dispose(Letting) : life.Stop(Letting);

        Assert.Equal(ReadyState.Closing, life.ReadyState);

        // * a later stop shares it
        stopping = life.Stop(Letting);
        Assert.Same(stopping, life.Stop(Letting));
        held.SetResult();
        await ending;

        var failed = await starting;

        Assert.Equal(["its body ended", "its stop ran", "its start failed"], steps);
        Assert.Equal((ReadyState.Closed, true), found);
        Assert.Equal("the transport server stopped as it started", failed.Message);
        Assert.Null(failed.InnerException);

        if (isDisposed)
        {
            await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            {
                return Start(life, Starting([]));
            });
            Assert.Equal(ReadyState.Closed, life.ReadyState);
        }
        else
        {
            Assert.Equal(Bound, await Start(life, Starting([])));
            Assert.Equal(ReadyState.Open, life.ReadyState);
        }

        Task Letting()
        {
            steps.Enqueue("its stop ran");

            return Task.CompletedTask;
        }

        async Task<IOException> Failing(Task start)
        {
            var reason = await Assert.ThrowsAsync<IOException>(() =>
            {
                return start;
            });

            found = (life.ReadyState, stopping is { IsCompleted: true });
            steps.Enqueue("its start failed");

            return reason;
        }
    }

    // decision 0003
    [Fact]
    public async Task Runs_its_stop_over_a_start_that_failed_as_its_stop_met_it()
    {
        var calls = new List<string>();
        var life = new TransportServerLife();
        var failure = new IOException("its bind failed");
        var starting = Start(life, async (ending) =>
        {
            await Ended(ending);

            throw failure;
        });

        await life.Stop(Stopping(calls)).WaitAsync(Patience, TestContext.Current.CancellationToken);

        var failed = await Assert.ThrowsAsync<IOException>(() =>
        {
            return starting;
        });

        // * its own failure told inside
        Assert.Equal("the transport server stopped as it started", failed.Message);
        Assert.Same(failure, failed.InnerException);
        Assert.Equal(["stop"], calls);
        Assert.Equal(ReadyState.Closed, life.ReadyState);
    }

    [Fact]
    public async Task A_transport_stop_that_throws_still_ends_CLOSED_as_a_rejection()
    {
        var life = new TransportServerLife();

        await Start(life, Starting([]));

        var failed = await Assert.ThrowsAsync<IOException>(() =>
        {
            return life.Stop(() =>
            {
                throw new IOException("stop failed");
            });
        });

        Assert.Equal("stop failed", failed.Message);
        Assert.Equal(ReadyState.Closed, life.ReadyState);
    }

    [Fact]
    public async Task A_stop_re_entered_from_a_close_listener_shares_the_stop_in_progress()
    {
        var calls = new List<string>();
        var stops = new List<Task>();
        var life = new TransportServerLife();

        await Start(life, Starting(calls));

        var stopping = life.Stop(() =>
        {
            calls.Add("stop");

            // what the stop causes, a close, stops it again
            stops.Add(life.Stop(Stopping(calls)));

            return Task.CompletedTask;
        });
        await stopping;

        Assert.Equal([stopping], stops);
        Assert.Equal(["start", "stop"], calls);
    }
}
