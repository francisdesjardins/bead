using Microsoft.Extensions.Hosting;

namespace Bead;

/// <summary>
/// The lifetime of a host a server builds for itself. The platform's own, <c>ConsoleLifetime</c>, takes
/// SIGINT, SIGQUIT and SIGTERM and stops its host alone: a signal is the application's.
/// </summary>
internal sealed class QuietHostLifetime : IHostLifetime
{
    public Task WaitForStartAsync(CancellationToken cancellationToken)
    {
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        return Task.CompletedTask;
    }
}
