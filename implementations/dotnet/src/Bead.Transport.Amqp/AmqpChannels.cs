using System.Globalization;

namespace Bead.Transport.Amqp;

/// <summary>What a session of a link takes its channel for, in the order the waits are served.</summary>
internal enum AmqpChannelUse
{
    /// <summary>A held name's receiver attached again.</summary>
    Reattached,

    /// <summary>The link's own: its inbox's receiver, or one of its two senders.</summary>
    Own,

    /// <summary>A name asked.</summary>
    Name,
}

/// <summary>A wait for a channel given up before one came free. Its caller's bound says this message after its own words.</summary>
internal sealed class AmqpChannelException(string message, CancellationToken token) : OperationCanceledException(message, token);

/// <summary>
/// The channels of one link (AMQP 1.0 §2.7.1): each session but its management's counts from its BEGIN
/// until its library frees its channel, once its broker's END came, and waits where none is free
/// (spec 15.34).
/// </summary>
internal sealed class AmqpChannels(int beside)
{
    private readonly Lock _gate = new();

    // what waits, by its use
    private readonly LinkedList<(string? Name, TaskCompletionSource Granted)>[] _waiting = [new(), new(), new()];

    // the sessions begun, the names' among them
    private int _begun;
    private int _names;
    private bool _isStopping;
    private bool _isEnding;

    /// <summary>Its broker's channel-max, once its OPEN came.</summary>
    public int ChannelMax { get; set; } = ushort.MaxValue;

    /// <summary>
    /// Settles once a channel is given for <paramref name="asked"/>'s use, at once where one is free and
    /// nothing goes before it, a name's by that name; past <paramref name="token"/> it fails with an
    /// <see cref="AmqpChannelException"/>.
    /// </summary>
    public async Task Take((AmqpChannelUse Use, string? Name) asked, CancellationToken token)
    {
        var granted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var queue = _waiting[(int)asked.Use];
        LinkedListNode<(string? Name, TaskCompletionSource Granted)> node;

        lock (_gate)
        {
            node = queue.AddLast((asked.Name, granted));
            Grant();
        }

        if (granted.Task.IsCompleted)
        {
            return;
        }

        await using var given = token.Register(() =>
        {
            lock (_gate)
            {
                if (granted.TrySetException(new AmqpChannelException(string.Create(CultureInfo.InvariantCulture, $"no session of its link freed a channel under its broker's channel-max, {ChannelMax}"), token)))
                {
                    queue.Remove(node);
                }
            }
        });

        await granted.Task;
    }

    /// <summary>Gives up the wait of a name let go, asked or attached again, with <paramref name="reason"/>.</summary>
    public void Leave(string name, Exception reason)
    {
        lock (_gate)
        {
            foreach (var queue in _waiting)
            {
                for (var node = queue.First; node is not null; node = node.Next)
                {
                    if (node.Value.Name == name)
                    {
                        queue.Remove(node);
                        node.Value.Granted.TrySetException(reason);

                        return;
                    }
                }
            }
        }
    }

    /// <summary>From its link's stop on, no name's session begins: what waits for one fails as its link ends.</summary>
    public void Stop()
    {
        lock (_gate)
        {
            _isStopping = true;
        }
    }

    /// <summary>From its stop's drain on, no session begins: nothing its link was handed is left to go on one.</summary>
    public void End()
    {
        lock (_gate)
        {
            _isEnding = true;
        }
    }

    /// <summary>A channel given back, its library freeing it once the callback that tells its END returned.</summary>
    public void Free(AmqpChannelUse use)
    {
        lock (_gate)
        {
            _begun -= 1;
            _names -= use == AmqpChannelUse.Own ? 0 : 1;
            Grant();
        }
    }

    // ! one channel of the broker's is left out of the count: the management's session's, and, while
    // that one is not under way, the one its library still holds as it tells an END
    private void Grant()
    {
        while (!_isEnding && _begun < ChannelMax)
        {
            var hasRoom = !_isStopping && _names + beside <= ChannelMax;
            var next = Array.FindIndex(_waiting, (queue) =>
            {
                return queue.Count > 0 && (hasRoom || queue == _waiting[(int)AmqpChannelUse.Own]);
            });

            if (next < 0)
            {
                return;
            }

            var granted = _waiting[next].First!.Value.Granted;

            _waiting[next].RemoveFirst();
            _begun += 1;
            _names += next == (int)AmqpChannelUse.Own ? 0 : 1;
            granted.TrySetResult();
        }
    }
}
