using System.Net;
using System.Security.Authentication;
using System.Text;
using Bead.Tests;

namespace Bead.Transport.WebSockets.Tests;

public sealed partial class WebSocketTransportClientTests
{
    /// <summary>
    /// Its connect of a host on the loopback, to the loopback itself, through no proxy, a localhost
    /// name asking no resolver (spec 13.4): the platform's resolver and proxy stood in for, each
    /// process-wide, so these run alone.
    /// </summary>
    [Collection(PlatformSeams.Name)]
    public sealed class OnTheLoopback
    {
        // spec 13.4.2
        [Fact]
        public async Task Reaches_a_localhost_name_on_the_loopback_whatever_the_platforms_resolver_answers()
        {
            using var resolver = new StandInResolver();
            await using var server = new WebSocketTransportServer();
            var port = (await server.Start(new TransportServerStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled })).Port;
            await using var client = new WebSocketTransportClient();

            await client.Connect(new WebSocketTransportClientConnectOptions { Host = "bead-probe.localhost", Port = port, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);

            Assert.Equal(ReadyState.Open, client.ReadyState);
            Assert.Empty(resolver.Asked);
        }

        // spec 13.4.2
        [Fact]
        public async Task Sends_nothing_through_the_platforms_proxy_to_a_host_on_the_loopback()
        {
            await using var proxy = new StandInProxy();

            foreach (var host in new[] { "bead-probe.localhost", "127.0.0.1" })
            {
                await using var listener = new HeadListener();
                await using var client = new WebSocketTransportClient();

                // * its upgrade, its credential in it, reaches the listener, which answers nothing
                await Assert.ThrowsAnyAsync<Exception>(() =>
                {
                    return client.Connect(new WebSocketTransportClientConnectOptions { Host = host, Port = listener.Port, Credential = Bearer, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                });

                // the platform sends an upgrade again on a connection closed unanswered
                Assert.All(await listener.Next(), (head) =>
                {
                    Assert.Contains($"Host: {host}:{listener.Port}\r\n", head, StringComparison.Ordinal);
                    Assert.Contains($"Authorization: {Bearer}\r\n", head, StringComparison.Ordinal);
                });
            }

            Assert.Empty(proxy.Asked);
            Assert.Empty(proxy.Listener.Heads);
        }

        // spec 13.4.2
        [Fact]
        public async Task Says_that_a_localhost_name_it_could_not_connect_went_to_the_loopback_no_resolver_asked()
        {
            using var resolver = new StandInResolver();
            using var closed = new ClosedPort();
            await using var client = new WebSocketTransportClient();
            var refused = await Assert.ThrowsAnyAsync<Exception>(() =>
            {
                return client.Connect(new WebSocketTransportClientConnectOptions { Host = "bead-probe.localhost", Port = closed.Port, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            // * the platform's failure kept as its cause, the sentence in its message
            Assert.Contains(LoopbackFailures.Sentence, refused.Message, StringComparison.Ordinal);
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            Assert.Empty(resolver.Asked);
        }

        // spec 13.4.2
        [Fact]
        public async Task Connects_a_host_written_127_0_0_1_or_127_1_to_the_loopback_asking_no_resolver_and_names_it_127_0_0_1()
        {
            using var resolver = new StandInResolver();

            foreach (var host in new[] { "127.0.0.1.", "127.1" })
            {
                await using var listener = new HeadListener();
                await using var client = new WebSocketTransportClient();

                // * it reaches the listener on 127.0.0.1, which answers nothing
                await Assert.ThrowsAnyAsync<Exception>(() =>
                {
                    return client.Connect(new WebSocketTransportClientConnectOptions { Host = host, Port = listener.Port, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                });

                Assert.All(await listener.Next(), (head) =>
                {
                    Assert.Contains($"Host: 127.0.0.1:{listener.Port}\r\n", head, StringComparison.Ordinal);
                });
            }

            Assert.Empty(resolver.Asked);
        }

        // spec 13.4; UTS #46, whose first step maps an ASCII letter to its lower case
        [Fact]
        public async Task Judges_dials_names_and_hands_on_the_host_it_read_XN_LS8H_LOCALHOST_as_xn_ls8h_localhost_on_the_loopback()
        {
            const string Written = "XN--LS8H.LOCALHOST";
            const string Read = "xn--ls8h.localhost";
            using var resolver = new StandInResolver();
            await using var listener = new HeadListener();
            using var closed = new ClosedPort();

            // * judged on the loopback, so its credential goes, and dialed there by its localhost
            // name, asking no resolver; the listener answers nothing
            await using var client = new WebSocketTransportClient();

            await Assert.ThrowsAnyAsync<Exception>(() =>
            {
                return client.Connect(new WebSocketTransportClientConnectOptions { Host = Written, Port = listener.Port, Credential = Bearer, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            var heads = await listener.Next();

            // * handed on as it was read, to a handler given
            using var observed = new ObservedRequests(true);
            await using var handed = new WebSocketTransportClient(new WebSocketTransportClientOptions { Handler = observed });

            await Assert.ThrowsAnyAsync<Exception>(() =>
            {
                return handed.Connect(new WebSocketTransportClientConnectOptions { Host = Written, Port = 8_080, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            // * named as it was read where every attempt failed
            await using var failing = new WebSocketTransportClient();
            var refused = await Assert.ThrowsAnyAsync<Exception>(() =>
            {
                return failing.Connect(new WebSocketTransportClientConnectOptions { Host = Written, Port = closed.Port, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            });

            Assert.True(client.IsSecure);
            Assert.All(heads, (head) =>
            {
                Assert.Contains($"Host: {Read}:{listener.Port}\r\n", head, StringComparison.Ordinal);
                Assert.Contains($"Authorization: {Bearer}\r\n", head, StringComparison.Ordinal);
            });

            // ! by its text: the Uri it hands on keeps its path as written, and so equals no Uri parsed
            // the platform's way
            Assert.Equal([$"ws://{Read}:8080/"], observed.Uris.Select((uri) =>
            {
                return uri.ToString();
            }));
            Assert.Contains($"{Read} names the loopback: connected to 127.0.0.1 and ::1, no resolver asked", refused.Message, StringComparison.Ordinal);
            Assert.Empty(resolver.Asked);
        }

        // spec 13.4, 15.39; RFC 6066 §3
        [Fact]
        public async Task Connects_over_TLS_naming_its_host_without_its_final_dot()
        {
            // * localhost. is off the loopback, so a resolver is asked, which answers the loopback
            using var resolver = new StandInResolver(IPAddress.Loopback);
            using var listener = new Listener(IPAddress.Loopback);
            var trusting = new WebSocketTransportClientOptions { Tls = new TlsOptions { Authorities = Pki.Read("root.pem") } };
            // ! TLS 1.2 beside 1.3: on Windows, after TLS 1.2 to a host, a front of TLS 1.3 alone at that
            // host refuses a client given authorities alone, its alert ProtocolVersion
            var serving = new TlsFrontOptions { IsRequiring = false, Protocol = SslProtocols.Tls12 | SslProtocols.Tls13, Serving = "named-server" };

            // * the leaf names localhost alone, which the handshake checked, and its upgrade's Host keeps the dot
            await using (var front = TlsFront.Start(listener.Port, serving))
            {
                await using var client = new WebSocketTransportClient(trusting);
                var connecting = client.Connect(new WebSocketTransportClientConnectOptions { Host = "localhost.", Port = front.Port, Secured = true, CancellationToken = Cancelled });
                var (peer, head) = await listener.Next();

                using (peer)
                {
                    await Listener.Upgrade(peer, head);
                    await connecting.WaitAsync(Patience, Cancelled);
                    Assert.Equal(ReadyState.Open, client.ReadyState);
                }

                Assert.Equal(["localhost."], resolver.Asked.Distinct());
                Assert.Equal(["localhost"], front.ServerNames.Distinct());
                Assert.Contains($"Host: localhost.:{front.Port}\r\n", Encoding.ASCII.GetString(head), StringComparison.Ordinal);
            }

            // * a name the leaf does not hold refused on it, the front reading no upgrade
            await using (var front = TlsFront.Start(listener.Port, serving))
            {
                await using var client = new WebSocketTransportClient(trusting);
                var refused = await Assert.ThrowsAnyAsync<Exception>(() =>
                {
                    return client.Connect(new WebSocketTransportClientConnectOptions { Host = "other.localhost.", Port = front.Port, Secured = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                });

                await front.Ended(1).WaitAsync(Patience, Cancelled);
                Assert.Contains(TlsRefusals.Of(refused), (message) =>
                {
                    return message.Contains("RemoteCertificateNameMismatch", StringComparison.Ordinal);
                });
                Assert.Equal(["other.localhost"], front.ServerNames.Distinct());
                Assert.Equal(0, front.Piped);
            }

            // * its defaults, the handler every client shares: the name sent without the dot, and its
            // chain refused, since the platform's roots hold no test root, never its name
            await using (var front = TlsFront.Start(listener.Port, serving))
            {
                await using var client = new WebSocketTransportClient();
                var refused = await Assert.ThrowsAnyAsync<Exception>(() =>
                {
                    return client.Connect(new WebSocketTransportClientConnectOptions { Host = "localhost.", Port = front.Port, Secured = true, CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
                });

                await front.Ended(1).WaitAsync(Patience, Cancelled);

                var refusals = TlsRefusals.Of(refused);

                Assert.NotEmpty(refusals);
                Assert.DoesNotContain(refusals, (message) =>
                {
                    return message.Contains("RemoteCertificateNameMismatch", StringComparison.Ordinal);
                });
                Assert.Equal(["localhost"], front.ServerNames.Distinct());
                Assert.Equal(0, front.Piped);
            }
        }
    }
}
