using Amqp;
using Amqp.Framing;

namespace Bead.Transport.Amqp;

/// <summary>
/// What AMQPNetLite tells by callbacks, awaited: a session begun, a link attached, an end read, each
/// failing on its endpoint's end, which names its condition (AMQP 1.0 §2.7, §2.8). Every callback
/// runs on its connection's own reader, so nothing here blocks it.
/// </summary>
internal static class AmqpEndpoints
{
    /// <summary>What a session's failure as it began opens with, its end's reason after it.</summary>
    public const string EndedAsItBegan = "its session ended as it began: ";

    /// <summary>
    /// A session begun on <paramref name="connection"/>: settles once its peer's BEGIN came, and
    /// fails, naming why, once it ended first, its <see cref="AmqpEndpointOptions.BeforeFailing"/>
    /// run first at its end, then its <see cref="AmqpEndpointOptions.Ended"/>. Its <c>Session</c>
    /// is the library's before its BEGIN is answered, so that what gives up on it can end it. Where its
    /// library finds no channel, none of it went: it waits for the one it was given, until its options'
    /// <see cref="AmqpEndpointOptions.CancellationToken"/> gives it up.
    /// </summary>
    public static async Task<(Session Session, Task Begun)> Begin(Connection connection, AmqpEndpointOptions options)
    {
        ArgumentNullException.ThrowIfNull(connection);
        ArgumentNullException.ThrowIfNull(options);

        var begun = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var begin = new Begin { IncomingWindow = 2_048, OutgoingWindow = 2_048, HandleMax = 7, NextOutgoingId = 0 };

        options.Beginning?.Invoke(begin);

        Session? session = null;

        while (session is null)
        {
            try
            {
                session = new Session(
                    connection,
                    begin,
                    (_, _) =>
                    {
                        begun.TrySetResult();
                    });
            }
            // ! its library frees a channel only once the callback that told its END returned: a session given that
            // channel there finds none for a moment
            catch (AmqpException reason) when (reason.Error?.Condition == ErrorCode.NotAllowed && !connection.IsClosed && options.Platform is not null)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(1), options.Platform, options.CancellationToken);
            }
        }

        session.AddClosedCallback((_, error) =>
        {
            options.BeforeFailing?.Invoke();
            options.Ended?.Invoke();
            begun.TrySetException(new IOException($"{EndedAsItBegan}{ReasonOf(error)}"));
        });

        return (session, begun.Task);
    }

    /// <summary>
    /// What a link's peer answered its ATTACH with, once it came; it fails, naming why, once the link
    /// ended first. A source or a target its peer left null is no refusal yet, nor an answer: the
    /// DETACH that follows it names one (AMQP 1.0 §2.6.3).
    /// </summary>
    public static TaskCompletionSource<Attach> AttachedOf()
    {
        return new TaskCompletionSource<Attach>(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    /// <summary>
    /// Fails what waits for a link's ATTACH once the link ended before it came, its
    /// <see cref="AmqpEndpointOptions.BeforeFailing"/> run first at its end.
    /// </summary>
    public static void FailOnEnd((Link Link, TaskCompletionSource<Attach> Attached) watched, AmqpEndpointOptions? options = null)
    {
        var (link, attached) = watched;

        link.AddClosedCallback((_, error) =>
        {
            options?.BeforeFailing?.Invoke();
            attached.TrySetException(new IOException(ReasonOf(error)));
        });
    }

    /// <summary>Settles once <paramref name="amqpObject"/> ended, its peer's end or its own, with what its end named; none for a clean one.</summary>
    public static Task<Error?> EndOf(AmqpObject amqpObject)
    {
        ArgumentNullException.ThrowIfNull(amqpObject);

        var ended = new TaskCompletionSource<Error?>(TaskCreationOptions.RunContinuationsAsynchronously);

        amqpObject.AddClosedCallback((_, error) =>
        {
            ended.TrySetResult(error);
        });

        return ended.Task;
    }

    /// <summary>
    /// Ends <paramref name="amqpObject"/> and awaits its peer's answer within its bound, on the
    /// platform's clock its adapter holds, whatever ends it first; nothing it throws reaches the
    /// caller, since its end is what was asked. Gives whether it ended within that bound.
    /// </summary>
    public static async Task<bool> Ending(AmqpObject amqpObject, (TimeSpan Bound, TimeProvider Platform) within)
    {
        ArgumentNullException.ThrowIfNull(amqpObject);

        var ended = EndOf(amqpObject);

        try
        {
            CloseAtOnce(amqpObject);
            await ended.WaitAsync(within.Bound, within.Platform);

            return true;
        }
        catch (Exception reason) when (reason is AmqpException or TimeoutException or ObjectDisposedException or InvalidOperationException or IOException)
        {
            return reason is not TimeoutException;
        }
    }

    /// <summary>
    /// Ends <paramref name="amqpObject"/> without waiting for its peer's answer, which its end tells:
    /// the library's close that waits would block its connection's reader, every callback's thread.
    /// </summary>
    public static void CloseAtOnce(AmqpObject? amqpObject)
    {
        try
        {
            amqpObject?.Close(TimeSpan.Zero);
        }
        catch (Exception reason) when (reason is AmqpException or TimeoutException or ObjectDisposedException or InvalidOperationException or IOException)
        {
            // ended already
        }
    }

    /// <summary>What an end names: its condition and its description, or a clean end.</summary>
    public static string ReasonOf(Error? error)
    {
        if (error is null)
        {
            return "no error";
        }

        return error.Description is { Length: > 0 } description ? $"{error.Condition}, {description}" : $"{error.Condition}";
    }
}

/// <summary>What an endpoint's end runs before it fails what waits on it, and what gives up a wait.</summary>
internal sealed record AmqpEndpointOptions
{
    /// <summary>
    /// Run on its connection's reader as the endpoint ends, before anything that waits on it fails:
    /// where its connection was lost, its link is ended there first, so that what fails waits until
    /// that loss was told (spec 15.21, 15.24).
    /// </summary>
    public Action? BeforeFailing { get; init; }

    /// <summary>
    /// Run with a session's BEGIN before its library is given it, which names that session by it as it
    /// goes: what hears its end hears one read before the library gave the session back.
    /// </summary>
    public Action<Begin>? Beginning { get; init; }

    /// <summary>
    /// Run once as a session ended, after <see cref="BeforeFailing"/>, so that a lost link has ended
    /// before what waits for its channel is served: its channel given back.
    /// </summary>
    public Action? Ended { get; init; }

    /// <summary>Gives up what a call that waits awaits.</summary>
    public CancellationToken CancellationToken { get; init; }

    /// <summary>The clock a session waits for its channel by; without one, its library's refusal fails it at once.</summary>
    public TimeProvider? Platform { get; init; }
}
