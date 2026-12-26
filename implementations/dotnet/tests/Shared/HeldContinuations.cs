using System.Threading.Channels;

namespace Bead.Tests;

/// <summary>
/// A context that holds each continuation posted to it for the test to run, one at a time, on the
/// thread the test runs it from; each wait for one within the patience given, until the token given.
/// </summary>
internal sealed class HeldContinuations((TimeSpan Patience, CancellationToken Cancelled) within) : SynchronizationContext
{
    private readonly Channel<(SendOrPostCallback Callback, object? State)> _posted = Channel.CreateUnbounded<(SendOrPostCallback, object?)>();

    /// <summary>How many it holds.</summary>
    public int Count
    {
        get
        {
            return _posted.Reader.Count;
        }
    }

    public override void Post(SendOrPostCallback d, object? state)
    {
        _posted.Writer.TryWrite((d, state));
    }

    /// <summary>The next one posted, taken and not run yet.</summary>
    public async Task<Action> Next()
    {
        var (callback, state) = await _posted.Reader.ReadAsync(within.Cancelled).AsTask().WaitAsync(within.Patience, within.Cancelled);

        return () =>
        {
            callback(state);
        };
    }

    /// <summary>Runs the next one posted.</summary>
    public async Task RunOne()
    {
        (await Next())();
    }

    /// <summary>Begins <paramref name="work"/> within it: each continuation it awaits is posted here.</summary>
    public Task Begin(Func<Task> work)
    {
        var caller = Current;

        SetSynchronizationContext(this);

        try
        {
            return work();
        }
        finally
        {
            SetSynchronizationContext(caller);
        }
    }

    /// <summary>
    /// Runs what was posted, each within it, until <paramref name="task"/> completes: what one awaits
    /// next is posted here as well.
    /// </summary>
    public async Task Pump(Task task)
    {
        while (!task.IsCompleted)
        {
            await Posted(task);

            if (_posted.Reader.TryRead(out var posted))
            {
                await Begin(() =>
                {
                    posted.Callback(posted.State);

                    return Task.CompletedTask;
                });
            }
        }
    }

    /// <summary>Runs what was posted, each outside it, until <paramref name="task"/> completes.</summary>
    public async Task Until(Task task)
    {
        while (!task.IsCompleted)
        {
            await Posted(task);

            if (_posted.Reader.TryRead(out var posted))
            {
                posted.Callback(posted.State);
            }
        }
    }

    // one posted, or the task completed, whichever comes first
    private async Task Posted(Task task)
    {
        await Task.WhenAny(task, _posted.Reader.WaitToReadAsync(within.Cancelled).AsTask()).WaitAsync(within.Patience, within.Cancelled);
    }
}
