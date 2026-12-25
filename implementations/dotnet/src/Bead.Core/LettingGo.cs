namespace Bead;

/// <summary>
/// What a router lets go of as it is disposed, and the first throw of it: <paramref name="removals"/>
/// each take one of its listeners off its transport.
/// </summary>
internal sealed class LettingGo(params Action[] removals)
{
    // each its own while its listener is on the transport and nobody is taking it off
    private readonly Action?[] _left = [.. removals];
    private Exception? _failure;

    /// <summary>The first of what its steps threw, kept as it came.</summary>
    public Exception? Failure
    {
        get
        {
            return Volatile.Read(ref _failure);
        }
    }

    /// <summary>Runs <paramref name="step"/>, and keeps what it throws; whether it threw nothing.</summary>
    public bool Attempt(Action step)
    {
        try
        {
            step();

            return true;
        }
        catch (Exception reason)
        {
            // ! kept as it comes: a dispose made meanwhile, on another thread too, reads it
            Interlocked.CompareExchange(ref _failure, reason, null);

            return false;
        }
    }

    /// <summary>Takes off each listener still on its transport: one whose removal throws stays for the next.</summary>
    public void Unfollow()
    {
        for (var index = 0; index < _left.Length; index += 1)
        {
            // ! out before it is asked: a transport that disposes of its router within a removal would
            // be asked for that one again, without end
            if (Interlocked.Exchange(ref _left[index], null) is { } remove && !Attempt(remove))
            {
                Volatile.Write(ref _left[index], remove);
            }
        }
    }
}
