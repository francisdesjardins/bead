namespace Bead;

/// <summary>What a client's <c>AccessToken</c> is given.</summary>
public sealed record AccessTokenAsk
{
    /// <summary>Whether a token kept will not do: a renewal, or one its server refused.</summary>
    public required bool Refresh { get; init; }

    /// <summary>Cancelled once its connection is gone, or ten seconds passed.</summary>
    public CancellationToken CancellationToken { get; init; }
}

/// <summary>Authenticates a client's connection, and again before its session's end (spec 13.14). On its router's scheduler alone.</summary>
internal sealed class Authenticating(Func<AccessTokenAsk, ValueTask<string?>> accessToken, Authenticating.Host host)
{
    private static readonly TimeSpan AskTimeout = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan BeforeEnd = TimeSpan.FromSeconds(300);
    private static readonly TimeSpan BetweenAsks = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan ShortestWait = TimeSpan.FromSeconds(1);

    internal sealed record Host
    {
        public required TimeProvider Clock { get; init; }

        public required Action<Action> Post { get; init; }

        // fails the calls that wait
        public required Action<Exception> Reject { get; init; }

        public required Action<Exception> Report { get; init; }

        // lets its connection go as one lost
        public required Action Lose { get; init; }

        public required Func<string, Exception, Exception> Refusal { get; init; }

        public required Func<Exception, ProtocolCode, bool> IsServers { get; init; }

        public required Func<ReadOnlyMemory<byte>, CancellationToken, Task<ReadOnlyMemory<byte>>> Request { get; init; }
    }

    // a connection's own, a new one for the next
    private sealed class Connection
    {
        public CancellationTokenSource Gone { get; } = new();

        public string? Reason { get; set; }

        public bool IsAnonymous { get; set; }

        public bool HasAuthenticated { get; set; }

        public long? EndsAt { get; set; }

        public string? InForce { get; set; }

        // what every call that would wait fails with, once its server said it takes no access token
        public Exception? Unsupported { get; set; }

        public ITimer? Timer { get; set; }

        public Task? Running { get; set; }
    }

    private Connection _connection = new();

    // whether the function's kept token will not do, which outlives a connection
    private bool _isStale;

    // when a call's ask was last told so, since an authentication was taken
    private long? _toldAt;

    // ! the function's last ask, settled or not: one at a time, a connection's end among them (15.2)
    private Task _asking = Task.CompletedTask;

    /// <summary>What a call that gives no credential presents now: its session, true, or none, false; null while it waits.</summary>
    internal bool? Presents
    {
        get
        {
            return _connection.IsAnonymous ? false : IsHeld(_connection) ? true : null;
        }
    }

    internal void Ended()
    {
        _connection.EndsAt = null;
    }

    internal void Closed(string reason)
    {
        var gone = _connection;

        _connection = new Connection();
        gone.Reason = reason;
        gone.Timer?.Dispose();

        // ! the calls that wait fail in this turn: a token cancelled behind it is heard in a later one
        host.Reject(new DisconnectException(reason));

        // * the function's callbacks run off the scheduler, never within it
        _ = gone.Gone.CancelAsync();
    }

    /// <summary>The authentication under way, or the one it starts.</summary>
    internal Task Ready()
    {
        return _connection.Running ?? Start(_connection, _connection.Unsupported is null && Refreshes(_connection));
    }

    // ! once a minute at most, or each call would have the issuer give a token its server refuses again
    // (spec 13.14, item 6)
    private bool Refreshes(Connection on)
    {
        if (!(_isStale || on.HasAuthenticated) || (_toldAt is { } told && host.Clock.GetElapsedTime(told) < BetweenAsks))
        {
            return false;
        }

        _toldAt = host.Clock.GetTimestamp();

        return true;
    }

    private bool IsHeld(Connection on)
    {
        return on.EndsAt is { } end && host.Clock.GetTimestamp() < end;
    }

    private TimeSpan LeftOf(Connection on)
    {
        return host.Clock.GetElapsedTime(host.Clock.GetTimestamp(), on.EndsAt ?? 0);
    }

    // one at a time: what asks meanwhile takes this one's outcome
    private Task Start(Connection on, bool refresh)
    {
        if (on.Unsupported is { } unsupported)
        {
            return Task.FromException(unsupported);
        }

        if (on.Running is { } running)
        {
            return running;
        }

        var run = Run(on, refresh);

        on.Running = run;
        LateFailures.Observe(run);

        return run;
    }

    private async Task Run(Connection on, bool refresh)
    {
        // ! outside the turn that asks, its Running set first
        await Task.Yield();

        using var bound = new CancellationTokenSource(AskTimeout, host.Clock);
        using var signal = CancellationTokenSource.CreateLinkedTokenSource(on.Gone.Token, bound.Token);

        try
        {
            try
            {
                await Once(on, (refresh, signal.Token));
            }
            catch (OperationCanceledException) when (signal.IsCancellationRequested)
            {
                throw on.Reason is { } reason ? new DisconnectException(reason) : new TimeoutException("the authentication timed out");
            }
        }
        catch (Exception reason)
        {
            if (on.Reason is null)
            {
                host.Report(reason);

                // while a session holds, its connection stays, and the ask is made again
                if (IsHeld(on))
                {
                    Arm(on, Lesser(BetweenAsks, LeftOf(on) / 2));
                }
            }

            throw;
        }
        finally
        {
            on.Running = null;
        }
    }

    private async Task Once(Connection on, (bool Refresh, CancellationToken Signal) asked)
    {
        string? token;

        try
        {
            token = await Ask(asked.Refresh, asked.Signal);
        }
        catch (Exception) when (asked.Refresh && on.Reason is null)
        {
            // ! an ask told so that gave nothing is not counted, its connection's close no failure of its
            // own (spec 13.14, item 6)
            _toldAt = null;

            throw;
        }

        if (string.IsNullOrEmpty(token))
        {
            if (on.HasAuthenticated)
            {
                throw Left(new DisconnectException("AccessToken gives no token any more: its connection was let go"));
            }

            on.IsAnonymous = true;

            return;
        }

        if (!Authentication.IsAccessToken(token))
        {
            throw new InvalidOperationException("AccessToken gave what is no bearer token (RFC 6750 section 2.1)");
        }

        // * the token in force: its server holds it already, and a fresher one is asked for later
        if (IsHeld(on) && token == on.InForce)
        {
            Arm(on, Lesser(BetweenAsks, LeftOf(on) / 2));

            return;
        }

        // ! the end is counted from here: from the answer's arrival, a call would believe the session
        // alive for the time the answer took back
        var askedAt = host.Clock.GetTimestamp();
        ReadOnlyMemory<byte> answer;

        try
        {
            answer = await host.Request(Authentication.PayloadOf(token), asked.Signal);
        }
        catch (Exception reason)
        {
            if (host.IsServers(reason, ProtocolCode.ServiceUnknown))
            {
                throw on.Unsupported = host.Refusal("its server takes no access token", reason);
            }

            if (host.IsServers(reason, ProtocolCode.SessionRequired))
            {
                _isStale = true;
            }

            if (on.HasAuthenticated && host.IsServers(reason, ProtocolCode.AccessDenied))
            {
                Left(reason);
            }

            throw;
        }

        var left = TimeSpan.FromMilliseconds(
            Authentication.TimeLeftOf(answer.Span) ?? throw new InvalidOperationException("an authentication was answered what is no time left"));

        on.HasAuthenticated = true;
        _isStale = false;
        _toldAt = null;
        on.InForce = token;
        on.EndsAt = askedAt + (long)(left.TotalSeconds * host.Clock.TimestampFrequency);
        Arm(on, left - BeforeEnd > left / 2 ? left - BeforeEnd : left / 2);
    }

    private async Task<string?> Ask(bool refresh, CancellationToken signal)
    {
        for (Task? earlier = null; earlier != _asking;)
        {
            earlier = _asking;
            await earlier.WaitAsync(signal).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing | ConfigureAwaitOptions.ContinueOnCapturedContext);
            signal.ThrowIfCancellationRequested();
        }

        // * off the scheduler, as a resolver runs: one that blocks its thread stalls no router
        var given = Task.Run(
            async () =>
            {
                return await accessToken(new AccessTokenAsk { Refresh = refresh, CancellationToken = signal });
            },
            CancellationToken.None);

        _asking = given;
        LateFailures.Observe(given);

        return await given.WaitAsync(signal);
    }

    private T Left<T>(T reason)
        where T : Exception
    {
        host.Reject(reason);

        // told here: past it, the connection's end is told by its transport alone
        host.Report(reason);
        host.Lose();

        return reason;
    }

    private void Arm(Connection on, TimeSpan wait)
    {
        on.Timer?.Dispose();
        on.Timer = null;
        var delay = wait > ShortestWait ? wait : ShortestWait;

        if (LeftOf(on) <= delay)
        {
            return;
        }

        try
        {
            on.Timer = host.Clock.CreateTimer(
                (_) =>
                {
                    host.Post(() =>
                    {
                        if (on.Reason is null && IsHeld(on))
                        {
                            _ = Start(on, true);
                        }
                    });
                },
                null,
                delay,
                Timeout.InfiniteTimeSpan);
        }
        catch (Exception reason)
        {
            host.Report(reason);
        }
    }

    private static TimeSpan Lesser(TimeSpan one, TimeSpan other)
    {
        return one < other ? one : other;
    }
}
