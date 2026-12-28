using System.Collections.Concurrent;

namespace Bead;

/// <summary>The session each connection authenticated, and the one identifier it may hold (spec 13.13).</summary>
internal sealed class Authentications(TimeProvider clock)
{
    // * a renewal keeps its life, one opened after an end has its own
    private sealed record Held(Presented Presented, SessionToken Token, SessionLife Life);

    // ! read off the router's scheduler by the session manager, which asks whether a connection has one
    private readonly ConcurrentDictionary<string, Held> _held = [];

    internal bool Has(string connectionHandle)
    {
        return _held.ContainsKey(connectionHandle);
    }

    internal Presented? PresentedOf(string connectionHandle)
    {
        return HoldingOf(connectionHandle)?.Presented;
    }

    internal SessionToken? TokenOf(string connectionHandle)
    {
        return HoldingOf(connectionHandle)?.Token;
    }

    // how long the session its connection holds now lasts, for the calls that run in it
    internal SessionLife? LifeOf(string connectionHandle)
    {
        return HoldingOf(connectionHandle)?.Life;
    }

    internal bool IsOf(string connectionHandle, Presented presented)
    {
        return !_held.TryGetValue(connectionHandle, out var held) || held.Presented.IsSamePerson(presented);
    }

    // gives what the connection stands for from then on, the first sub it learned with it
    internal Presented Take(string connectionHandle, Presented presented)
    {
        _held.TryGetValue(connectionHandle, out var held);

        // ! the first sub stays: a token that gives none would let the next name anyone (spec 13.13)
        presented = presented with { LearnedSub = held?.Presented.Sub ?? presented.Sub };

        if (held is not null && held.Presented.Number > presented.Number)
        {
            presented = held.Presented with { LearnedSub = presented.LearnedSub };
            _held[connectionHandle] = held with { Presented = presented };

            return presented;
        }

        // * renewed while it holds, it keeps its token; one opened after an end has its own
        if (HoldingOf(connectionHandle) is { } holding)
        {
            _held[connectionHandle] = holding with { Presented = presented };

            return presented;
        }

        held?.Life.End();
        _held[connectionHandle] = new Held(presented, Drawn(), new SessionLife());

        return presented;
    }

    // its timer says it ended; the connection keeps its person
    internal void Ended(string connectionHandle)
    {
        if (_held.TryGetValue(connectionHandle, out var held))
        {
            held.Life.End();
        }
    }

    internal void End(Func<Presented, bool> isEnded)
    {
        foreach (var held in _held.Values)
        {
            if (isEnded(held.Presented))
            {
                held.Life.End();
            }
        }
    }

    internal void Clear(string connectionHandle)
    {
        _held.TryRemove(connectionHandle, out _);
    }

    // never zeros, nor another connection's
    private SessionToken Drawn()
    {
        Span<byte> bytes = stackalloc byte[SessionToken.Bytes];

        while (true)
        {
            System.Security.Cryptography.RandomNumberGenerator.Fill(bytes);

            if (bytes.ContainsAnyExcept((byte)0) && SessionToken.FromBytes(bytes) is var drawn && _held.Values.All((held) => { return held.Token != drawn; }))
            {
                return drawn;
            }
        }
    }

    private Held? HoldingOf(string connectionHandle)
    {
        return _held.TryGetValue(connectionHandle, out var held)
            && !held.Life.IsEnded
            && (held.Presented.OwnEnd is not { } end || end > clock.GetUtcNow().ToUnixTimeMilliseconds())
            ? held
            : null;
    }
}
