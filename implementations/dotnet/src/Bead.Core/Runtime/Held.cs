namespace Bead;

/// <summary>
/// What a message's turn defers, held while the thread that handed the message tells its session's
/// event: a listener's call goes behind what that turn sends and ahead of what it defers (spec 9.0).
/// </summary>
internal sealed class Held
{
    private readonly Lock _gate = new();
    private readonly Queue<Action> _waiting = new();
    private bool _isReleased;

    /// <summary>
    /// Runs <paramref name="action"/>, which queues or starts, never waits and never throws, in its
    /// order once released, at once from then on.
    /// </summary>
    public void Then(Action action)
    {
        lock (_gate)
        {
            if (!_isReleased)
            {
                _waiting.Enqueue(action);

                return;
            }
        }

        action();
    }

    /// <summary>Runs what waits, and holds nothing more.</summary>
    public void Release()
    {
        while (true)
        {
            Action? action;

            lock (_gate)
            {
                if (!_waiting.TryDequeue(out action))
                {
                    _isReleased = true;

                    return;
                }
            }

            action();
        }
    }
}
