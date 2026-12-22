using System.Net;
using System.Net.Security;
using System.Reflection;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;

namespace Bead.Tests;

/// <summary>
/// <see cref="SecuredConnect"/>: the TLS of a secure request to a domain with a final dot, laid in a
/// handler's own connect callback and named without the dot (spec 13.4, RFC 6066 §3), and every
/// other connect left to the handler. The platform's resolver is stood in for, process-wide, so
/// these run alone.
/// </summary>
[Collection(PlatformSeams.Name)]
public sealed class SecuredConnectTests
{
    // constants

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    // helpers

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    // a value of a member's type that is not its default, a type it does not know failing the test
    private static object? OtherThanDefaultOf(PropertyInfo member, X509Certificate2 certificate)
    {
        return member.PropertyType switch
        {
            var type when type == typeof(bool) => !(bool)member.GetValue(new SslClientAuthenticationOptions())!,
            var type when type == typeof(X509RevocationMode) => X509RevocationMode.Offline,
            var type when type == typeof(SslProtocols) => SslProtocols.Tls12,
#pragma warning disable SYSLIB0040 // a value other than the default, carried and never spoken
            var type when type == typeof(EncryptionPolicy) => EncryptionPolicy.AllowNoEncryption,
#pragma warning restore SYSLIB0040
            var type when type == typeof(X509ChainPolicy) => new X509ChainPolicy(),
            var type when type == typeof(X509CertificateCollection) => new X509CertificateCollection(),
            var type when type == typeof(SslStreamCertificateContext) => SslStreamCertificateContext.Create(certificate, null),
            // ! Windows makes no cipher suites policy: there the member is held to its type alone
            var type when type == typeof(CipherSuitesPolicy) => OperatingSystem.IsWindows() ? null : new CipherSuitesPolicy([TlsCipherSuite.TLS_AES_128_GCM_SHA256]),
            var type when type == typeof(LocalCertificateSelectionCallback) => new LocalCertificateSelectionCallback((_, _, _, _, _) =>
            {
                return null!;
            }),
            var type when type == typeof(RemoteCertificateValidationCallback) => new RemoteCertificateValidationCallback((_, _, _, _) =>
            {
                return false;
            }),
            var type => throw new InvalidOperationException($"{member.Name}, a member of {type.Name}, is not carried by SecuredConnect.CopyOf"),
        };
    }

    // definition

    [Fact]
    public async Task Maps_a_stream_IO_failure_during_the_dotted_host_TLS_handshake_to_authentication_failure()
    {
        using var stream = new MemoryStream();
        using var handler = new SocketsHttpHandler { UseProxy = false };
        handler.ConnectCallback = SecuredConnect.Over(handler, (_, _) =>
        {
            return ValueTask.FromResult<Stream>(stream);
        });
        using var client = new HttpClient(handler, disposeHandler: false);

        var failure = await Assert.ThrowsAsync<HttpRequestException>(() =>
        {
            return client.GetAsync(new Uri("https://localhost.:8443"), Cancelled);
        });
        Assert.Equal(HttpRequestError.SecureConnectionError, failure.HttpRequestError);
        var authentication = Assert.IsType<AuthenticationException>(failure.InnerException);
        Assert.IsAssignableFrom<IOException>(authentication.InnerException);
        Assert.False(stream.CanRead);
    }

    // spec 13.4; RFC 6066 §3
    [Fact]
    public void Lays_the_TLS_of_a_secure_request_itself_for_a_domain_with_a_final_dot_alone()
    {
        // * a request, and the endpoint the handler dials for it: its own unless told
        var cases = new (HttpMethod Method, string Uri, DnsEndPoint? Endpoint, string? Name)[]
        {
            (HttpMethod.Get, "https://localhost.:8443", null, "localhost"),
            (HttpMethod.Get, "wss://localhost.:8443", null, "localhost"),
            (HttpMethod.Get, "https://127.0.0.1:8443", null, null),
            (HttpMethod.Get, "https://[::1]:8443", null, null),
            (HttpMethod.Get, "https://localhost:8443", null, null),
            (HttpMethod.Get, "https://bead.example:8443", null, null),
            (HttpMethod.Get, "http://localhost.:8080", null, null),
            (HttpMethod.Get, "https://localhost.:8443", new DnsEndPoint("proxy.example", 3128), null),
            (HttpMethod.Connect, "https://proxy.example.:3128", null, null),
        };

        Assert.Equal(
            cases.Select((each) =>
            {
                return (each.Uri, each.Name);
            }),
            cases.Select((each) =>
            {
                var uri = new Uri(each.Uri);
                using var request = new HttpRequestMessage(each.Method, uri);

                return (each.Uri, SecuredConnect.NameOf(request, each.Endpoint ?? new DnsEndPoint(uri.IdnHost, uri.Port)));
            }));
    }

    // spec 13.4, 15.39
    [Fact]
    public void Copies_every_TLS_option_of_its_handler_but_the_target_host_and_the_application_protocols()
    {
        using var certificate = Pki.Serving("server");
        var members = typeof(SslClientAuthenticationOptions).GetProperties(BindingFlags.Public | BindingFlags.Instance).Where((member) =>
        {
            return member.SetMethod is { IsPublic: true };
        }).ToList();
        var given = new SslClientAuthenticationOptions { TargetHost = "localhost.", ApplicationProtocols = [SslApplicationProtocol.Http2] };
        var carried = members.Where((member) =>
        {
            return member.Name is not (nameof(SslClientAuthenticationOptions.TargetHost) or nameof(SslClientAuthenticationOptions.ApplicationProtocols));
        }).ToList();

        // * every other member set to a value its type does not default to
        foreach (var member in carried)
        {
            member.SetValue(given, OtherThanDefaultOf(member, certificate));
        }

        var copy = SecuredConnect.CopyOf(given, "localhost");

        Assert.Equal(
            carried.Select((member) =>
            {
                return (member.Name, member.GetValue(given));
            }),
            carried.Select((member) =>
            {
                return (member.Name, member.GetValue(copy));
            }));
        Assert.Equal(("localhost", null), (copy.TargetHost, copy.ApplicationProtocols));

        // * what a client's own TLS sets, its authorities, its certificate and its resumption, carried
        using var credentials = Tls.CredentialsOf(Pki.Client());
        var own = credentials.SslOptions();
        var ownCopy = SecuredConnect.CopyOf(own, "localhost");

        Assert.NotNull(own.CertificateChainPolicy);
        Assert.NotNull(own.ClientCertificateContext);
        Assert.Equal(
            (own.CertificateChainPolicy, own.ClientCertificateContext, own.AllowTlsResume),
            (ownCopy.CertificateChainPolicy, ownCopy.ClientCertificateContext, ownCopy.AllowTlsResume));
    }

    // spec 13.4; RFC 6066 §3
    [Fact]
    public async Task Fails_a_handshake_it_lays_as_a_secure_connection_error_whatever_ends_it()
    {
        // * localhost. is off the loopback, so a resolver is asked, which answers the loopback
        using var resolver = new StandInResolver(IPAddress.Loopback);
        var errors = new List<(string Host, HttpRequestError Error)>();

        // * a front that reads the ClientHello and closes: the handshake laid here, then the pool's own
        foreach (var host in new[] { "localhost.", "localhost" })
        {
            await using var front = new HeadListener();
            using var handler = OwnHandler.Of(HappyEyeballs.ConnectCallback);
            using var invoker = new HttpMessageInvoker(handler);
            using var request = new HttpRequestMessage(HttpMethod.Get, $"https://{host}:{front.Port}/");
            var failed = await Assert.ThrowsAsync<HttpRequestException>(() =>
            {
                return invoker.SendAsync(request, Cancelled).WaitAsync(Patience, Cancelled);
            });

            Assert.Equal(0x16, Assert.Single(await front.Next())[0]);
            errors.Add((host, failed.HttpRequestError));
        }

        Assert.Equal([("localhost.", HttpRequestError.SecureConnectionError), ("localhost", HttpRequestError.SecureConnectionError)], errors);
        Assert.Equal(["localhost."], resolver.Asked);
    }
}
