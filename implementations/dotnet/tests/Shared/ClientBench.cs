using System.Collections.Concurrent;
using System.Diagnostics;
using System.Reflection;

namespace Bead.Tests;

/// <summary>What a bench is built of beside its client: how its transport is driven, and its server's end.</summary>
internal sealed record ClientBenchOptions
{
    /// <summary>The client's state, which its interface does not give.</summary>
    public required Func<ReadyState> State { get; init; }

    /// <summary>Connects the client to the bench's server, with this timeout and this token.</summary>
    public required Func<(TimeSpan Timeout, CancellationToken Token), Task> Connect { get; init; }

    /// <summary>Holds its server's answer until what it gives is disposed; none where a connect's call never waits for it.</summary>
    public Func<IDisposable>? Holding { get; init; }

    /// <summary>What a connect its client's dispose ended is an exception of.</summary>
    public required Type DisposedAs { get; init; }

    /// <summary>The server that draws its connections; none where nothing answers a connect.</summary>
    public IServerTransport? Server { get; init; }

    /// <summary>How many connects reached a server that answers none.</summary>
    public Func<int>? Reached { get; init; }

    /// <summary>Waits past what could still tell something once both ends told all they had to.</summary>
    public required Func<Task> Quiet { get; init; }

    /// <summary>Lets go of the server's end.</summary>
    public required Func<Task> Release { get; init; }
}

/// <summary>
/// A server that answers no connect until this is disposed, by the thread that made it: the lock it
/// takes to judge one is held.
/// </summary>
internal sealed class HeldServer : IDisposable
{
    private readonly Lock _gate;

    public HeldServer(IServerTransport server)
    {
        _gate = Assert.IsType<Lock>(server.GetType().GetField("_gate", BindingFlags.Instance | BindingFlags.NonPublic)?.GetValue(server));
        _gate.Enter();
    }

    public void Dispose()
    {
        _gate.Exit();
    }
}

/// <summary>
/// One transport's client and the server it connects to, as <see cref="ClientContract"/> drives every
/// transport's: what the client told of its connections, and what its server drew and heard end.
/// </summary>
internal sealed class ClientBench : IAsyncDisposable
{
    /// <summary>The timeout of its connects, which no other timer of a transport is armed for.</summary>
    public static readonly TimeSpan Opening = TimeSpan.FromMilliseconds(9_731);

    /// <summary>How long a test waits for what is due.</summary>
    public static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    private readonly ClientBenchOptions _options;
    private int _drawn;

    public ClientBench(IClientTransport client, ClientBenchOptions options)
    {
        Client = client;
        _options = options;
        client.Close += (isClean, isQuick) =>
        {
            Closes.Enqueue((isClean, isQuick));
        };

        if (options.Server is { } server)
        {
            server.Connection += (_) =>
            {
                Interlocked.Increment(ref _drawn);
            };
            server.Close += (isClean, _) =>
            {
                Ended.Enqueue(isClean);
            };
        }
    }

    public IClientTransport Client { get; }

    public ReadyState State
    {
        get
        {
            return _options.State();
        }
    }

    public Type DisposedAs
    {
        get
        {
            return _options.DisposedAs;
        }
    }

    /// <summary>Each close the client told, in order.</summary>
    public ConcurrentQueue<(bool IsClean, bool IsQuick)> Closes { get; } = new();

    /// <summary>Each close its server told, by whether it was clean.</summary>
    public ConcurrentQueue<bool> Ended { get; } = new();

    /// <summary>The connections its server drew.</summary>
    public int Drawn
    {
        get
        {
            return Volatile.Read(ref _drawn);
        }
    }

    /// <summary>The connects that reached a server that answers none.</summary>
    public int Reached
    {
        get
        {
            return _options.Reached?.Invoke() ?? Drawn;
        }
    }

    public Task Connect(CancellationToken token)
    {
        return _options.Connect((Opening, token));
    }

    /// <summary>Holds its server's answer until what it gives is disposed, so that a connect is always under way as its call returns.</summary>
    public IDisposable? Hold()
    {
        return _options.Holding?.Invoke();
    }

    /// <summary>Waits past what could still tell something once both ends told all they had to.</summary>
    public Task Quiet()
    {
        return _options.Quiet();
    }

    /// <summary>Waits until its server drew <paramref name="drawn"/> connections and heard them all end.</summary>
    public Task AllEnded(int drawn)
    {
        return Until(
            () =>
            {
                return Drawn == drawn && Ended.Count == drawn;
            },
            $"its server drew {drawn} connections and heard each end");
    }

    /// <summary>Waits until <paramref name="holds"/> does, on the platform's clock.</summary>
    public static async Task Until(Func<bool> holds, string what)
    {
        var since = Stopwatch.GetTimestamp();

        while (!holds() && Stopwatch.GetElapsedTime(since) < Patience)
        {
            await Task.Delay(TimeSpan.FromMilliseconds(5), TimeProvider.System, TestContext.Current.CancellationToken);
        }

        Assert.True(holds(), what);
    }

    public async ValueTask DisposeAsync()
    {
        await Client.DisposeAsync();
        await _options.Release();
    }
}
