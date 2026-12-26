using System.Runtime.ExceptionServices;

namespace Bead;

/// <summary>
/// The shared half of a transport server's life, whatever the transport, and of a gateway's, as the
/// TypeScript side's <c>createTransportServerLife</c> keeps it for each: its ready state, and the
/// guards around its start and its stop. What starting and stopping do is its own. Its refusals say
/// <paramref name="name"/>, and <paramref name="secondStart"/>, where one is given, to a start its
/// state refuses.
/// </summary>
internal sealed class TransportServerLife(string name = "the transport server", string? secondStart = null)
{
    // what a start and a stop decide by: the state, the start and the stop under way. ! The state and
    // the start change together, under the gate: a stop meets a start it ends, or an open server
    private readonly Lock _gate = new();
    private volatile ReadyState _readyState = ReadyState.Uninitialized;
    private Begun? _begun;
    private Task? _stopping;
    // its dispose, which every later one shares: a start after it is refused
    private Task? _disposed;

    /// <summary>Where it is in its life: Uninitialized until its first start.</summary>
    public ReadyState ReadyState
    {
        get
        {
            return _readyState;
        }
    }

    /// <summary>Whether it takes a connection: only once its start settled, and until its stop begins (spec 15.1).</summary>
    public bool IsOpen
    {
        get
        {
            return _readyState == ReadyState.Open;
        }
    }

    /// <summary>Whether it was disposed: a start since is its application's misuse.</summary>
    public bool IsDisposed
    {
        get
        {
            lock (_gate)
            {
                return _disposed is not null;
            }
        }
    }

    /// <summary>
    /// Starts, as <paramref name="starting"/> does, and gives where it listens. Refused with an
    /// <see cref="ObjectDisposedException"/> once disposed, its state kept, before anything else
    /// (decision 0003); then with an <see cref="InvalidOperationException"/> unless Uninitialized or
    /// Closed — a second start even while the first is under way; one that fails ends Closed, ready
    /// to start again. The token <paramref name="starting"/> is given is cancelled with
    /// <paramref name="cancellationToken"/>, or by a stop or a dispose that comes as it starts: it
    /// then fails with an <see cref="IOException"/>, once that stop let go of what it bound.
    /// </summary>
    public async Task<TransportServerAddress> Start(Func<CancellationToken, Task<TransportServerAddress>> starting, CancellationToken cancellationToken = default)
    {
        using var ending = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var begun = new Begun(ending);

        lock (_gate)
        {
            if (_disposed is not null)
            {
                throw Disposed();
            }

            if (_readyState is not (ReadyState.Uninitialized or ReadyState.Closed))
            {
                throw new InvalidOperationException(secondStart ?? $"{name} is already {NotOpen.NameOf(_readyState)}");
            }

            _readyState = ReadyState.Connecting;
            _begun = begun;
        }

        TransportServerAddress bound = default;
        Exception? failure = null;

        try
        {
            bound = await starting(ending.Token);
        }
        catch (Exception reason)
        {
            failure = reason;
        }

        Task? met;

        lock (_gate)
        {
            _begun = null;
            met = _stopping;

            if (met is null)
            {
                _readyState = failure is null ? ReadyState.Open : ReadyState.Closed;
            }
        }

        if (met is not null)
        {
            // * what it bound is that stop's to let go of, and its caller finds it Closed
            begun.Ended.SetResult();
            await met.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);

            // its cancellation is the stop's doing, and says nothing of what went wrong
            throw new IOException($"{name} stopped as it started", failure is OperationCanceledException ? null : failure);
        }

        if (failure is not null)
        {
            ExceptionDispatchInfo.Throw(failure);
        }

        return bound;
    }

    /// <summary>
    /// Stops, as <paramref name="stopping"/> does; it ends Closed, even when that throws. It settles
    /// at once when Uninitialized or Closed; a second stop, or one from a listener of what the stop
    /// causes, shares the stop under way; one that comes as it starts ends that start, which fails
    /// with an <see cref="IOException"/>, and runs <paramref name="stopping"/> once it ended, whether
    /// it bound or failed.
    /// </summary>
    public Task Stop(Func<Task> stopping)
    {
        lock (_gate)
        {
            if (_readyState is ReadyState.Uninitialized or ReadyState.Closed)
            {
                return Task.CompletedTask;
            }

            if (_stopping is { } shared)
            {
                return shared;
            }

            _readyState = ReadyState.Closing;
            _stopping = Stopping((stopping, _begun));

            return _stopping;
        }
    }

    /// <summary>
    /// Stops it, as <see cref="Stop"/> does with <paramref name="stopping"/>, then ends it for good:
    /// a start after it is its application's misuse (decision 0003). A later dispose settles with
    /// the first.
    /// </summary>
    public Task Dispose(Func<Task> stopping)
    {
        var disposing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        lock (_gate)
        {
            if (_disposed is { } shared)
            {
                return shared;
            }

            _disposed = disposing.Task;
        }

        _ = Disposing((disposing, stopping));

        return disposing.Task;
    }

    // what a start after its dispose is refused with: its application's misuse
    private ObjectDisposedException Disposed()
    {
        return new ObjectDisposedException(null, $"{name} is disposed");
    }

    // its dispose's body, outside its gate: its stop, its end settled whatever the stop did
    private async Task Disposing((TaskCompletionSource Disposed, Func<Task> Stopping) dispose)
    {
        try
        {
            await Stop(dispose.Stopping);
            dispose.Disposed.SetResult();
        }
        catch (Exception reason)
        {
            dispose.Disposed.SetException(reason);
        }
    }

    // yields first, as the TypeScript side's stop starts from a settled promise: the stop is shared
    // before any close it causes is raised, and what throws in it is its fault, not its caller's
    private async Task Stopping((Func<Task> Body, Begun? Met) stop)
    {
        await Task.Yield();

        try
        {
            await End(stop.Met);
            await stop.Body();
        }
        finally
        {
            lock (_gate)
            {
                _readyState = ReadyState.Closed;
                _stopping = null;
            }
        }
    }

    // ends the start a stop met, if any, and waits for its body. ! Outside the gate, since a
    // cancellation runs the transport's code; and its source is disposed once that stop settled,
    // since its start waits for it
    private static async Task End(Begun? met)
    {
        if (met is null)
        {
            return;
        }

        // ! what a callback of the transport's throws keeps no stop from letting go of what was bound
        await met.Ending.CancelAsync().ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        await met.Ended.Task;
    }

    // a start under way: what ends it, and what settles once its body did
    private sealed record Begun(CancellationTokenSource Ending)
    {
        public TaskCompletionSource Ended { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }
}
