namespace Bead;

// ! Tell reads the connection's handle from the event's last argument, where a server's transport
// puts it. An event whose handle is not its last argument goes through TellAbout, which is given
// the handle apart, or its report loses the connection
/// <summary>
/// How a transport, a router and a manager tell their events (spec 9.0, 15.1): each listener within
/// its own guard, as a debug listener is called (<c>debugging.md</c> 2.2, 2.3, after the DOM's inner
/// invoke); what one throws is given to its owner's report, the listeners after it are told all the
/// same, and its owner goes on as if it returned. Every error event a side tells, a transport's, a
/// router's, a participant's or a gateway's, is told through <see cref="TellError{T}"/>, whose guard
/// drops what a listener throws.
/// </summary>
internal sealed class ListenerGuard(Action<Exception, string?> report)
{
    /// <summary>
    /// The guard of an owner that has no error event to report a throw by, an adapter telling its
    /// link's down: what a listener throws is dropped, and each listener after it is told all the same.
    /// </summary>
    public static ListenerGuard Dropping { get; } = new((_, _) =>
    {
    });

    /// <summary>Tells each of <paramref name="listeners"/> of an event that carries nothing, a client's reconnection, each within its guard.</summary>
    public void Tell(Action? listeners)
    {
        foreach (var listener in Delegate.EnumerateInvocationList(listeners))
        {
            try
            {
                listener();
            }
            catch (Exception reason)
            {
                report(reason, null);
            }
        }
    }

    /// <summary>Tells <paramref name="argument"/> to each of <paramref name="listeners"/>, each within its guard.</summary>
    public void Tell<T>(Action<T>? listeners, T argument)
    {
        // ! a server's one-argument event of a connection is the handle itself; an argument that is
        // no handle, a refusal's, is reported with none
        TellAbout(listeners, (argument, argument as string));
    }

    /// <summary>Tells <paramref name="arguments"/> to each of <paramref name="listeners"/>, each within its guard.</summary>
    public void Tell<T1, T2>(Action<T1, T2>? listeners, (T1, T2) arguments)
    {
        var (first, last) = arguments;

        // ! a server's event carries its connection's handle last
        TellAbout(listeners, new() { First = first, Last = last, ConnectionHandle = last as string });
    }

    /// <summary>
    /// Tells an event's argument to each of <paramref name="listeners"/>, each within its guard, a
    /// throw reported with the handle given beside it, if any.
    /// </summary>
    public void TellAbout<T>(Action<T>? listeners, (T Argument, string? ConnectionHandle) told)
    {
        foreach (var listener in Delegate.EnumerateInvocationList(listeners))
        {
            try
            {
                listener(told.Argument);
            }
            catch (Exception reason)
            {
                report(reason, told.ConnectionHandle);
            }
        }
    }

    /// <summary>As <see cref="TellAbout{T}"/>, for an event of two arguments.</summary>
    public void TellAbout<T1, T2>(Action<T1, T2>? listeners, Told<T1, T2> told)
    {
        foreach (var listener in Delegate.EnumerateInvocationList(listeners))
        {
            try
            {
                listener(told.First, told.Last);
            }
            catch (Exception reason)
            {
                report(reason, told.ConnectionHandle);
            }
        }
    }

    /// <summary>
    /// Tells <paramref name="argument"/> to each listener of an error event, a client's, each within
    /// a guard that drops what it throws: the listeners after it are told all the same (spec 15.1).
    /// </summary>
    public static void TellError<T>(Action<T>? listeners, T argument)
    {
        foreach (var listener in Delegate.EnumerateInvocationList(listeners))
        {
            try
            {
                listener(argument);
            }
            catch (Exception)
            {
                // ! dropped, reported nowhere: reporting it would tell the event that threw, as an
                // error listener's own exception fires no error again in HTML's report of an
                // exception (spec 15.1)
            }
        }
    }

    /// <summary>
    /// Tells <paramref name="arguments"/> to each listener of an error event, a server's, each
    /// within a guard that drops what it throws: the listeners after it are told all the same
    /// (spec 15.1).
    /// </summary>
    public static void TellError<T1, T2>(Action<T1, T2>? listeners, (T1, T2) arguments)
    {
        var (first, last) = arguments;

        foreach (var listener in Delegate.EnumerateInvocationList(listeners))
        {
            try
            {
                listener(first, last);
            }
            catch (Exception)
            {
                // ! dropped, reported nowhere: reporting it would tell the event that threw, as an
                // error listener's own exception fires no error again in HTML's report of an
                // exception (spec 15.1)
            }
        }
    }
}

/// <summary>
/// An event of two arguments as it is told, and the connection a listener's throw is reported with;
/// none, it is reported with none.
/// </summary>
internal readonly record struct Told<T1, T2>
{
    /// <summary>Its first argument.</summary>
    public required T1 First { get; init; }

    /// <summary>Its last argument.</summary>
    public required T2 Last { get; init; }

    /// <summary>The connection it names, if any.</summary>
    public string? ConnectionHandle { get; init; }
}
