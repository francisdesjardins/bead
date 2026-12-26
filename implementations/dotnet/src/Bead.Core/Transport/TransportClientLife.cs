using System.Diagnostics.CodeAnalysis;

namespace Bead;

/// <summary>
/// The shared half of a transport client's life, whatever the transport, as the TypeScript side's
/// <c>createTransportClient</c> keeps it for each: what its state refuses a connect and a reconnect,
/// and its dispose, which is final (spec 15.15, decision 0003).
/// Its dispose marks the client, cancels a reconnection under way as that reconnection's token does, then
/// runs what the transport's own dispose does; a connect or a reconnect after it is refused, and a
/// later dispose settles with the first. What closing and letting go do is the transport's own.
/// </summary>
[SuppressMessage(
    "Design",
    "CA1001:Types that own disposable fields should be disposable",
    Justification = "its dispose's source holds no timer and no wait handle: cancelled once at most, it needs no dispose")]
internal sealed class TransportClientLife
{
    // what a reconnect and a dispose decide by: its first dispose, which every later one shares
    private readonly Lock _gate = new();
    private Task? _disposed;
    // ! cancelled by its dispose, never let go of: each reconnection's token joins it, so its
    // dispose ends one under way as that token does
    private readonly CancellationTokenSource _disposal = new();
    // the token of the reconnection whose attempt was the last connect let through; none for another
    private CancellationToken _attempted;

    /// <summary>
    /// Refuses a connect or a reconnect once disposed, its application's misuse, with an
    /// <see cref="ObjectDisposedException"/>, before anything moves.
    /// </summary>
    public void ThrowIfDisposed()
    {
        lock (_gate)
        {
            if (_disposed is not null)
            {
                throw new ObjectDisposedException(null, "the transport client is disposed");
            }
        }
    }

    /// <summary>
    /// Refuses a connect once its client is disposed, then by its client's state, then by its token
    /// cancelled already (spec 15.15). A reconnection's attempt is refused by the last two alone: its
    /// client's dispose cancels its token. Called under the transport's own lock, before it keeps or
    /// moves anything.
    /// </summary>
    public void AssertConnects(ReadyState readyState, (CancellationToken Token, bool IsAttempt) call)
    {
        // ! a dispose since the connect's first guard: what it would open, nothing would let go of
        if (!call.IsAttempt)
        {
            ThrowIfDisposed();
        }

        if (call.IsAttempt ? readyState != ReadyState.Reconnecting : readyState is not (ReadyState.Uninitialized or ReadyState.Closed))
        {
            throw new InvalidOperationException($"the transport client is already {NotOpen.NameOf(readyState)}");
        }

        if (call.Token.IsCancellationRequested)
        {
            throw new OperationCanceledException(ConnectEnd.CancelledWords, call.Token);
        }

        _attempted = call.IsAttempt ? call.Token : CancellationToken.None;
    }

    /// <summary>
    /// Whether an attempt of the reconnection of <paramref name="token"/> was the last connect let
    /// through, so what its client holds open is what that attempt opened. Called under the
    /// transport's own lock, as <see cref="AssertConnects"/> is.
    /// </summary>
    public bool IsAttemptOf(CancellationToken token)
    {
        return _attempted == token;
    }

    /// <summary>
    /// Refuses a reconnection by its client's state, or because it was never connected, when
    /// <paramref name="last"/>, the options of its last connect, is null. Called under the
    /// transport's own lock, before anything moves.
    /// </summary>
    public static void AssertReconnects(ReadyState readyState, [NotNull] object? last)
    {
        if (readyState == ReadyState.Reconnecting)
        {
            throw new InvalidOperationException("the transport client is already reconnecting");
        }

        if (last is null)
        {
            throw new InvalidOperationException("the transport client was never connected");
        }

        if (readyState is ReadyState.Connecting or ReadyState.Closing)
        {
            throw new InvalidOperationException($"the transport client cannot reconnect while {NotOpen.NameOf(readyState)}");
        }
    }

    /// <summary>
    /// Reconnects as <paramref name="reconnecting"/> does, refused first once disposed, its token
    /// joined to its dispose, which ends it as that token does. A cancel the token given caused
    /// carries that token, as one it alone would; one its dispose caused carries the joined token.
    /// </summary>
    public async Task Reconnect(TransportClientReconnectOptions? options, Func<TransportClientReconnectOptions, Task> reconnecting)
    {
        ThrowIfDisposed();

        var given = options ?? new TransportClientReconnectOptions();

        using var ending = CancellationTokenSource.CreateLinkedTokenSource(given.CancellationToken, _disposal.Token);

        try
        {
            await reconnecting(given with { CancellationToken = ending.Token });
        }
        catch (OperationCanceledException cancelled) when (cancelled.CancellationToken == ending.Token && given.CancellationToken.IsCancellationRequested)
        {
            throw new OperationCanceledException(cancelled.Message, cancelled.InnerException, given.CancellationToken);
        }
    }

    /// <summary>
    /// Marks it disposed, cancels a reconnection under way, then runs <paramref name="disposing"/>:
    /// its clean close of an open connection, then what it lets go of. A later dispose, during the
    /// first or after it, settles with the first and gives its outcome. The transport's own dispose
    /// runs even when the cancel throws.
    /// </summary>
    public Task Dispose(Func<Task> disposing)
    {
        var disposed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        lock (_gate)
        {
            if (_disposed is { } shared)
            {
                return shared;
            }

            _disposed = disposed.Task;
        }

        _ = Disposing((disposed, disposing));

        return disposed.Task;
    }

    // its dispose's body, outside its gate: the reconnection cancelled, then the transport's own
    // dispose, its end settled whatever that does
    [SuppressMessage(
        "Usage",
        "VSTHRD103:Call async methods when in an async method",
        Justification = "the reconnection's token is cancelled before the dispose returns; CancelAsync would cancel it later, and an attempt could start after the dispose")]
    private async Task Disposing((TaskCompletionSource Disposed, Func<Task> Disposing) dispose)
    {
        try
        {
            try
            {
                // ! within the call, never posted: every token joined to it is cancelled before the
                // dispose returns, so a reconnection makes no attempt after it, as spec 15.15 has it
                _disposal.Cancel();
            }
            finally
            {
                await dispose.Disposing();
            }
            dispose.Disposed.SetResult();
        }
        catch (Exception reason)
        {
            dispose.Disposed.SetException(reason);
        }
    }
}
