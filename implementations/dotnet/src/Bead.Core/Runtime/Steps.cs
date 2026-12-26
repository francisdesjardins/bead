using System.Runtime.ExceptionServices;

namespace Bead;

/// <summary>The steps of a dispose, each run whatever one before it threw.</summary>
internal static class Steps
{
    /// <summary>Runs each of <paramref name="steps"/>, then throws the first of what they threw.</summary>
    public static void RunEach(params ReadOnlySpan<Action> steps)
    {
        Exception? failure = null;

        foreach (var step in steps)
        {
            try
            {
                step();
            }
            catch (Exception reason)
            {
                failure ??= reason;
            }
        }

        if (failure is not null)
        {
            ExceptionDispatchInfo.Throw(failure);
        }
    }

    /// <summary>
    /// Runs each of <paramref name="steps"/> once the one before it settled, the first within this
    /// call, then throws the first of what they failed with.
    /// </summary>
    public static async Task AwaitEach(IReadOnlyList<Func<Task>> steps)
    {
        Exception? failure = null;

        foreach (var step in steps)
        {
            try
            {
                await step();
            }
            catch (Exception reason)
            {
                failure ??= reason;
            }
        }

        if (failure is not null)
        {
            ExceptionDispatchInfo.Throw(failure);
        }
    }
}
