using System.Globalization;

namespace Bead;

/// <summary>
/// The attempts of a reconnection, a transport client's whatever the transport and a broker
/// participant's link's, as the TypeScript side's <c>attemptReconnection</c> makes them for each:
/// until one opens, each failed one waiting its delay, armed before the tap is told, so whoever
/// moves the clock once told moves it past the wait; at a delay of zero none armed, the next attempt
/// in a later turn of the scheduler or context the loop runs on, once the tap was told (spec 1.4).
/// </summary>
internal static class TransportReconnection
{
    /// <summary>What a reconnection a cancel stopped says, whatever stopped where.</summary>
    public const string Cancelled = "the reconnection was cancelled";

    /// <summary>The attempts a transport client's reconnection makes, unless told; a broker participant's goes without end.</summary>
    public const int Attempts = 5;

    /// <summary>What a link lasts not to be lost too soon, and the least waited behind one that was.</summary>
    public static readonly TimeSpan Soonest = TimeSpan.FromSeconds(1);

    // what a reconnection waits after a failed attempt, unless told
    private static readonly TimeSpan Delay = TimeSpan.FromSeconds(1);

    /// <summary>
    /// Holds the delay <paramref name="options"/> gives where it is given (spec 1.4): a fixed one
    /// neither zero nor from 1 to <see cref="Clocks.LongestTimer"/> milliseconds is an
    /// <see cref="ArgumentOutOfRangeException"/> naming <see cref="TransportClientReconnectOptions.Delay"/>;
    /// a resolver's answer is held at each attempt instead.
    /// </summary>
    public static void Held(TransportClientReconnectOptions options)
    {
        if (options.Delay?.Fixed is { } delay)
        {
            Clocks.AssertHeldDelay(("a delay", nameof(TransportClientReconnectOptions.Delay)), delay);
        }
    }

    /// <summary>
    /// Refuses a reconnection as it is called, once its client's state let it through: its fixed
    /// delay as <see cref="Held"/> does, then a token cancelled already (spec 1.4). Called before the
    /// state moves and the connection it replaces is let go of, so one refused leaves both alone.
    /// </summary>
    public static void AssertStarts(TransportClientReconnectOptions options)
    {
        Held(options);

        if (options.CancellationToken.IsCancellationRequested)
        {
            throw new OperationCanceledException(Cancelled, options.CancellationToken);
        }
    }

    /// <summary>
    /// Attempts until one opens: the first at once, each next one after its delay, at a delay of zero
    /// in a later turn of the scheduler or context it runs on, never within the one its last failed
    /// in, the token read before each, the first included, and during each wait; an attempt under
    /// way is cut short only where <paramref name="attempt"/> reads the token it is handed. Attempts
    /// that run out, at the options' <see cref="TransportClientReconnectOptions.MaximumAttempts"/> or
    /// <see cref="Attempts"/> when none, are a <see cref="ReconnectException"/>, the last one's
    /// exception inside; a cancel is an <see cref="OperationCanceledException"/>; a delay that
    /// throws, an <see cref="InvalidOperationException"/>; one neither zero nor from 1 to
    /// <see cref="Clocks.LongestTimer"/> milliseconds, infinite among them, an
    /// <see cref="ArgumentOutOfRangeException"/> before the tap hears it, no attempt made after it;
    /// one held is rounded to the nearest whole millisecond, which the tap hears.
    /// What the tap throws passes through, and so does an <see cref="ArgumentException"/> an attempt
    /// throws, a programmer's error no attempt after it would mend: a credential provider's value
    /// that is no field value among them.
    /// </summary>
    public static Task Attempting(Func<CancellationToken, Task> attempt, (TransportClientReconnectOptions Options, TimeProvider Clock) reconnection)
    {
        return Attempting(
            async (token) =>
            {
                await attempt(token);

                return true;
            },
            reconnection,
            false);
    }

    /// <summary>
    /// As the other, for an attempt that answers <c>false</c> where it opened what was lost at once,
    /// and saying whether what it connects anew was lost too soon. Neither is an attempt that failed:
    /// their count and their delays begin anew, the delay's resolver is not asked for it, and the wait
    /// behind it is the fixed delay, a second at the least, told to the tap as attempt 0.
    /// </summary>
    public static async Task Attempting(Func<CancellationToken, Task<bool>> attempt, (TransportClientReconnectOptions Options, TimeProvider Clock) reconnection, bool isLost)
    {
        var (reconnect, clock) = reconnection;
        var token = reconnect.CancellationToken;
        // ! resolved once: a comparison with none is false, and would attempt without end
        var maximumAttempts = reconnect.MaximumAttempts ?? Attempts;
        TimeSpan? previousDelay = null;

        for (var number = isLost ? 0 : 1; ; number += 1)
        {
            // * read before each attempt, the first included: an attempt that ignores the token it is
            // handed makes none once it is cancelled
            if (token.IsCancellationRequested)
            {
                throw new OperationCanceledException(Cancelled, token);
            }

            try
            {
                isLost = isLost || !await attempt(token);

                if (!isLost)
                {
                    return;
                }

                number = 0;
            }
            catch (Exception reason) when (reason is not (ArgumentException or ClockRefusedException))
            {
                if (token.IsCancellationRequested)
                {
                    throw new OperationCanceledException(Cancelled, reason, token);
                }

                if (number >= maximumAttempts)
                {
                    throw new ReconnectException(string.Create(CultureInfo.InvariantCulture, $"attempt {maximumAttempts} reached"), reason);
                }
            }

            if (isLost && token.IsCancellationRequested)
            {
                throw new OperationCanceledException(Cancelled, token);
            }

            var nextDelay = isLost ? DelayAgain(reconnect) : DelayAfter(reconnect, (previousDelay, number));

            using var pausing = CancellationTokenSource.CreateLinkedTokenSource(token);
            // none armed at zero, which takes a turn of its scheduler or context once its tap was told
            Task? waiting;

            try
            {
                waiting = nextDelay == TimeSpan.Zero ? null : Task.Delay(nextDelay, clock, pausing.Token);
            }
            catch (Exception reason)
            {
                throw new ClockRefusedException(reason);
            }

            try
            {
                reconnect.Tap?.Invoke(nextDelay, number);
            }
            catch
            {
                await pausing.CancelAsync();

                throw;
            }

            // * a resolver hears no previous delay before the first attempt that failed
            previousDelay = isLost ? null : nextDelay;
            isLost = false;

            if (waiting is null)
            {
                // * a turn of the scheduler or context it runs on, never none: Task.Delay(Zero) is complete
                // as it returns, and an attempt refused at once would run the reconnection in one turn
                await Task.Yield();

                continue;
            }

            try
            {
                await waiting;
            }
            catch (OperationCanceledException reason) when (token.IsCancellationRequested)
            {
                throw new OperationCanceledException(Cancelled, reason, token);
            }
        }
    }

    // the delay after an attempt that failed, held before its tap hears it: zero arms none; never,
    // refused, would wait for ever between two attempts
    private static TimeSpan DelayAfter(TransportClientReconnectOptions reconnect, (TimeSpan? Previous, int Attempt) failed)
    {
        TimeSpan answered;

        try
        {
            answered = reconnect.Delay is { } delay ? delay.After(failed.Previous, failed.Attempt) : Delay;
        }
        catch (Exception reason)
        {
            throw new InvalidOperationException(reason.Message, reason);
        }

        return Clocks.AssertHeldDelay(("a delay", nameof(TransportClientReconnectOptions.Delay)), answered);
    }

    // ! the delay behind what was lost too soon, a second at the least: at a delay of zero, a broker
    // that ends each link would be linked again without a pause
    private static TimeSpan DelayAgain(TransportClientReconnectOptions reconnect)
    {
        var again = reconnect.Delay switch
        {
            null => Delay,
            { Fixed: { } held } => Clocks.AssertHeldDelay(("a delay", nameof(TransportClientReconnectOptions.Delay)), held),
            _ => Soonest,
        };

        return again < Soonest ? Soonest : again;
    }
}
