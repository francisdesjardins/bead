namespace Bead;

/// <summary>
/// The failure of a task that nothing may await any more: observed, so it never reaches
/// <see cref="TaskScheduler.UnobservedTaskException"/>, and dropped. Whoever awaits the task still
/// hears it.
/// </summary>
internal static class LateFailures
{
    /// <summary>Observes the failure of <paramref name="task"/>, if it comes to one.</summary>
    public static void Observe(Task task)
    {
        _ = task.ContinueWith(
            static (failed) =>
            {
                _ = failed.Exception;
            },
            CancellationToken.None,
            TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
    }
}
