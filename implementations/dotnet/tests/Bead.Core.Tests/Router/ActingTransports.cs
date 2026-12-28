using System.Collections.Concurrent;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary>
/// What the tests of a dispose share: the words their transports and their clock throw, and the
/// calls and the envelopes that meet the dispose of a server, of a client and of their routers.
/// </summary>
internal static class Acting
{
    // constants

    /// <summary>What a transport throws as a listener is taken off it.</summary>
    public const string ItsOwn = "its own";

    /// <summary>What it throws from the second time on.</summary>
    public const string NextOne = "the next one";

    /// <summary>What the clock throws as a timer is let go of.</summary>
    public const string Uncleared = "the clock would not clear";

    /// <summary>What a call the dispose found waiting fails with.</summary>
    public const string Unanswered = "the router was disposed before the answer";

    /// <summary>What a call nothing of went fails with.</summary>
    public const string Unsent = "the router was disposed";

    /// <summary>What a task that failed with nothing gives.</summary>
    public const string Settled = "settled";

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    /// <summary>The procedure a client asks its server for.</summary>
    public static readonly Procedure Echo = new() { ServiceId = 1, ProcedureId = 2, ProcedureName = "echo", ServiceRevision = 1 };

    /// <summary>The command a server asks its client for.</summary>
    public static readonly Procedure Refresh = new() { ServiceId = 1, ProcedureId = 9, ProcedureKind = ProcedureKind.Command, ProcedureName = "refresh", ServiceRevision = 1 };

    /// <summary>A text frame, which is no envelope.</summary>
    public static readonly TransportMessage Text = new("hello"u8.ToArray(), true);

    // helpers

    /// <summary>What a task gave: "settled", or the message of what it failed with; one that never settles fails its test.</summary>
    public static async Task<string> OutcomeOf(Task settling)
    {
        try
        {
            await settling.WaitAsync(Patience, TestContext.Current.CancellationToken);

            return Settled;
        }
        catch (Exception reason) when (settling.IsCompleted)
        {
            return reason.Message;
        }
    }

    /// <summary>What a call that gives no task threw, by its message; "settled" when it threw nothing.</summary>
    public static string ThrownBy(Action act)
    {
        try
        {
            act();

            return Settled;
        }
        catch (Exception reason)
        {
            return reason.Message;
        }
    }

    /// <summary>What throws <see cref="ItsOwn"/> as a listener is taken off: each time, or the first <paramref name="times"/>.</summary>
    public static Action Refusing(int times = int.MaxValue)
    {
        var thrown = 0;

        return () =>
        {
            if (thrown < times)
            {
                thrown += 1;

                throw new InvalidOperationException(thrown == 1 ? ItsOwn : NextOne);
            }
        };
    }

    /// <summary>A command of a server's, to the connection given, its call id added to the list given.</summary>
    public static Task CallOf(RouterServer router, (string ConnectionHandle, TimeSpan Timeout, List<uint> CallIds) call)
    {
        return router.Request(
            new byte[] { 1 },
            new RouterRequest(Refresh, new ResolvedRequestOptions { ConnectionHandle = call.ConnectionHandle, Timeout = call.Timeout }) { OnCallId = call.CallIds.Add });
    }

    /// <summary>A request of a client's, its call id added to the list given.</summary>
    public static Task CallOf(RouterClient router, (TimeSpan Timeout, List<uint> CallIds) call)
    {
        return router.Request(
            new byte[] { 1 },
            new RouterRequest(Echo, new ResolvedRequestOptions { Timeout = call.Timeout }) { OnCallId = call.CallIds.Add });
    }

    /// <summary>A request of <see cref="Echo"/>, as its transport tells it.</summary>
    public static TransportMessage RequestOf(uint callId)
    {
        return MessageOf(new Envelope { Header = new RequestHeader { CallId = callId, ServiceId = Echo.ServiceId, ProcedureId = Echo.ProcedureId }, Payload = new byte[] { 1 } });
    }

    /// <summary>The answer of a call, as its transport tells it.</summary>
    public static TransportMessage ResultOf(uint callId)
    {
        return MessageOf(new Envelope { Header = new ResultHeader { CallId = callId }, Payload = new byte[] { 1 } });
    }

    /// <summary>An envelope, as its transport tells it.</summary>
    public static TransportMessage MessageOf(Envelope envelope)
    {
        return new TransportMessage(EnvelopeCodec.WriteEnvelope(envelope), false);
    }

    /// <summary>What a layer keeps, each count that is not 0 by its name.</summary>
    public static IReadOnlyList<string> Kept(params ReadOnlySpan<LayerGauges> layers)
    {
        var kept = new List<string>();

        foreach (var layer in layers)
        {
            foreach (var (name, count) in layer.Counts)
            {
                if (count != 0)
                {
                    kept.Add(name);
                }
            }
        }

        return kept;
    }
}

/// <summary>A clock its test moves, whose timers throw as they are let go of, as many times as its test says.</summary>
internal sealed class UnclearingClock(FakeTimeProvider inner) : TimeProvider
{
    private int _left;

    public override long TimestampFrequency
    {
        get
        {
            return inner.TimestampFrequency;
        }
    }

    /// <summary>Refuses each timer let go of from now on, or the next <paramref name="times"/>.</summary>
    public void Refuse(int times = int.MaxValue)
    {
        Volatile.Write(ref _left, times);
    }

    public override long GetTimestamp()
    {
        return inner.GetTimestamp();
    }

    public override DateTimeOffset GetUtcNow()
    {
        return inner.GetUtcNow();
    }

    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
        return new Timed(this, inner.CreateTimer(callback, state, dueTime, period));
    }

    private sealed class Timed(UnclearingClock clock, ITimer timer) : ITimer
    {
        public bool Change(TimeSpan dueTime, TimeSpan period)
        {
            return timer.Change(dueTime, period);
        }

        public ValueTask DisposeAsync()
        {
            return timer.DisposeAsync();
        }

        public void Dispose()
        {
            if (Volatile.Read(ref clock._left) > 0)
            {
                Interlocked.Decrement(ref clock._left);

                throw new InvalidOperationException(Acting.Uncleared);
            }

            timer.Dispose();
        }
    }
}

/// <summary>A server's transport that acts as its test tells it, and counts what it is asked.</summary>
internal sealed class ActingServerTransport : IServerTransport, IAsyncDisposable
{
    private readonly TaskCompletionSource _asked = new(TaskCreationOptions.RunContinuationsAsynchronously);
    // ! counted atomically: two disposes that both reach it do so at once, on two threads
    private int _ended;
    private Action<string>? _connection;
    private Action<TransportMessage, string>? _message;
    private Action<bool, string>? _listen;
    private Action<bool, string>? _close;

    public event Action<string>? Connection
    {
        add
        {
            _connection += value;
        }

        remove
        {
            Take("connection");
            _connection -= value;
        }
    }

    public event Action<TransportMessage, string>? Message
    {
        add
        {
            _message += value;
        }

        remove
        {
            Take("message");
            _message -= value;
        }
    }

    public event Action<bool, string>? Listen
    {
        add
        {
            _listen += value;
        }

        remove
        {
            Take("listen");
            _listen -= value;
        }
    }

    public event Action<bool, string>? Close
    {
        add
        {
            _close += value;
        }

        remove
        {
            Take("close");
            _close -= value;
        }
    }

    public string? Type
    {
        get
        {
            return TransportTypes.WebSocket;
        }
    }

    public TimeProvider Clock { get; init; } = TimeProvider.System;

    /// <summary>What runs as a connection is paused.</summary>
    public Action? Pausing { get; set; }

    /// <summary>What runs as a connection is resumed.</summary>
    public Action? Resuming { get; set; }

    /// <summary>What runs as its gauges are read, under its server's lock.</summary>
    public Action? Gauging { get; set; }

    /// <summary>What runs as a listener is taken off it, before it is.</summary>
    public Action? Removing { get; set; }

    /// <summary>Each event a listener was to be taken off, in order.</summary>
    public ConcurrentQueue<string> Removals { get; } = new();

    /// <summary>What its dispose, or its stop, waits on.</summary>
    public Func<Task>? Ending { get; set; }

    /// <summary>How many times its dispose, or its stop, was asked.</summary>
    public int Ended
    {
        get
        {
            return Volatile.Read(ref _ended);
        }
    }

    /// <summary>Settles once its dispose, or its stop, was asked.</summary>
    public Task Asked
    {
        get
        {
            return _asked.Task;
        }
    }

    /// <summary>How many envelopes it was given to send.</summary>
    public int Sent { get; private set; }

    /// <summary>The connections it was asked to close.</summary>
    public List<string> Closed { get; } = [];

    /// <summary>How many listeners its events have.</summary>
    public int Listeners
    {
        get
        {
            return (_connection?.GetInvocationList().Length ?? 0)
                + (_message?.GetInvocationList().Length ?? 0)
                + (_listen?.GetInvocationList().Length ?? 0)
                + (_close?.GetInvocationList().Length ?? 0);
        }
    }

    private void Take(string which)
    {
        Removals.Enqueue(which);
        Removing?.Invoke();
    }

    public void Open(string connectionHandle)
    {
        _connection?.Invoke(connectionHandle);
    }

    public void Deliver(TransportMessage message, string connectionHandle)
    {
        _message?.Invoke(message, connectionHandle);
    }

    public void TellListen(bool isHeld, string connectionHandle)
    {
        _listen?.Invoke(isHeld, connectionHandle);
    }

    public void CloseFromPeer(string connectionHandle)
    {
        _close?.Invoke(false, connectionHandle);
    }

    public void Pause(string connectionHandle)
    {
        Pausing?.Invoke();
    }

    public void Resume(string connectionHandle)
    {
        Resuming?.Invoke();
    }

    public Gauges? Gauges()
    {
        Gauging?.Invoke();

        return null;
    }

    public Task Send(TransportMessage message, string connectionHandle)
    {
        Sent += 1;

        return Task.CompletedTask;
    }

    public Task<bool> CloseConnection(string connectionHandle)
    {
        Closed.Add(connectionHandle);

        return Task.FromResult(true);
    }

    public Task Shutdown()
    {
        Interlocked.Increment(ref _ended);
        _asked.TrySetResult();

        return Ending?.Invoke() ?? Task.CompletedTask;
    }

    public ValueTask DisposeAsync()
    {
        return new ValueTask(Shutdown());
    }
}

/// <summary>A client's transport that acts as its test tells it, and counts what it is asked.</summary>
internal sealed class ActingClientTransport : IClientTransport
{
    public ReadyState ReadyState { get; init; } = ReadyState.Open;

    private Action<TransportMessage>? _message;
    private Action<bool, bool>? _close;
    private Action? _reconnect;

    public event Action<TransportMessage>? Message
    {
        add
        {
            _message += value;
        }

        remove
        {
            Removing?.Invoke();
            _message -= value;
        }
    }

    public event Action<bool, bool>? Close
    {
        add
        {
            _close += value;
        }

        remove
        {
            Removing?.Invoke();
            _close -= value;
        }
    }

    public event Action? Reconnect
    {
        add
        {
            _reconnect += value;
        }

        remove
        {
            Removing?.Invoke();
            _reconnect -= value;
        }
    }

    public TimeProvider Clock { get; init; } = TimeProvider.System;

    /// <summary>What runs as a listener is taken off it, before it is.</summary>
    public Action? Removing { get; set; }

    /// <summary>What its dispose fails with.</summary>
    public Exception? DisposeFailure { get; init; }

    /// <summary>How many times its dispose was asked.</summary>
    public int Ended { get; private set; }

    /// <summary>How many listeners its events have.</summary>
    public int Listeners
    {
        get
        {
            return (_message?.GetInvocationList().Length ?? 0)
                + (_close?.GetInvocationList().Length ?? 0)
                + (_reconnect?.GetInvocationList().Length ?? 0);
        }
    }

    public void Deliver(TransportMessage message)
    {
        _message?.Invoke(message);
    }

    public void CloseFromPeer()
    {
        _close?.Invoke(false, false);
    }

    public void Pause()
    {
    }

    public void Resume()
    {
    }

    public Task Send(TransportMessage message)
    {
        return Task.CompletedTask;
    }

    public Task CloseConnection(TransportClientDisconnectOptions? options = null)
    {
        return Task.CompletedTask;
    }

    Task IClientTransport.Reconnect(TransportClientReconnectOptions? options)
    {
        return Task.CompletedTask;
    }

    public ValueTask DisposeAsync()
    {
        Ended += 1;

        return DisposeFailure is null ? ValueTask.CompletedTask : ValueTask.FromException(DisposeFailure);
    }
}

/// <summary>A resolver of <see cref="Acting.Echo"/> that never answers, each signal it is given told to its test.</summary>
internal sealed class UnansweringResolver(Action<CancellationToken> given) : IRequestResolver
{
    public Procedure Procedure
    {
        get
        {
            return Acting.Echo;
        }
    }

    public int? MaximumPayloadBytes
    {
        get
        {
            return null;
        }
    }

    public Task Handle(RequestResolverProps props)
    {
        given(props.Signal);

        return Task.Delay(Timeout.Infinite, CancellationToken.None);
    }

    public Failure? Admit(AdmissionRequest request)
    {
        return null;
    }
}
