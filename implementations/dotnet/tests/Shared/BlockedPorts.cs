using System.Net;
using System.Net.Sockets;

namespace Bead.Tests;

/// <summary>
/// The ports Fetch blocks (https://fetch.spec.whatwg.org/#port-blocking) that a test listens on.
/// </summary>
internal static class BlockedPorts
{
    // tried in turn: another process may hold one
    private static readonly int[] Ports = [10_080, 6_697, 6_669, 6_668, 6_667, 6_666, 6_665, 6_000];

    /// <summary>A listener started on the IPv4 loopback, on the first of them that is free.</summary>
    public static TcpListener Listen()
    {
        foreach (var port in Ports)
        {
            var listener = new TcpListener(IPAddress.Loopback, port);

            try
            {
                listener.Start();

                return listener;
            }
            catch (SocketException)
            {
                listener.Dispose();
            }
        }

        throw new InvalidOperationException("no port Fetch blocks is free");
    }
}
