using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Bead.Tests;

namespace Bead.Core.Tests;

/// <summary>
/// <see cref="TlsOptions"/>, held to its rules as a client that takes it is built, and printed
/// without its key (spec 15.39).
/// </summary>
public sealed class TlsOptionsTests
{
    // ada.example.test by its common name alone, with no subjectAltName
    private const string CommonNameAlone = """
-----BEGIN CERTIFICATE-----
MIIBmzCCAUGgAwIBAgIEALjL0TAKBggqhkjOPQQDAjAZMRcwFQYDVQQDDA5CZWFk
IHRlc3Qgcm9vdDAeFw0yNjEyMTQxMDA0MDFaFw0zNjEyMTExMDA0MDFaMBsxGTAX
BgNVBAMMEGFkYS5leGFtcGxlLnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC
AATp8IUW/H8Yxu9aQ/RQdjtKBCFrIx2HlYGWwMwscTKAtWnFUpm/lx6po2OB+eNK
OIMHU/dl+2VPsrs/KbvPRe9To3UwczAMBgNVHRMBAf8EAjAAMA4GA1UdDwEB/wQE
AwIHgDATBgNVHSUEDDAKBggrBgEFBQcDATAdBgNVHQ4EFgQUl+g00YrLBfMD1IxY
QVDLZB12VVIwHwYDVR0jBBgwFoAU1zmCHBlwVbJLEflsf44Gb4V1WP0wCgYIKoZI
zj0EAwIDSAAwRQIgIpJL6vBRFX6RJmGEnFAnBlIFDRFzNOTr9I0f2HWdzRoCIQDX
arGIO7cP9LNke8HNQMXUqMWl80YEy2h8infWeRi1LA==
-----END CERTIFICATE-----
""";

    // unrelated.example.test by its common name, a*.example.test its one dNSName
    private const string WildcardInsideALabel = """
-----BEGIN CERTIFICATE-----
MIIBwDCCAWWgAwIBAgIEALjL0jAKBggqhkjOPQQDAjAZMRcwFQYDVQQDDA5CZWFk
IHRlc3Qgcm9vdDAeFw0yNjEyMTQxMDA4MTJaFw0zNjEyMTExMDA4MTJaMCExHzAd
BgNVBAMMFnVucmVsYXRlZC5leGFtcGxlLnRlc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAATp8IUW/H8Yxu9aQ/RQdjtKBCFrIx2HlYGWwMwscTKAtWnFUpm/lx6p
o2OB+eNKOIMHU/dl+2VPsrs/KbvPRe9To4GSMIGPMAwGA1UdEwEB/wQCMAAwDgYD
VR0PAQH/BAQDAgeAMBMGA1UdJQQMMAoGCCsGAQUFBwMBMBoGA1UdEQQTMBGCD2Eq
LmV4YW1wbGUudGVzdDAdBgNVHQ4EFgQUl+g00YrLBfMD1IxYQVDLZB12VVIwHwYD
VR0jBBgwFoAU1zmCHBlwVbJLEflsf44Gb4V1WP0wCgYIKoZIzj0EAwIDSQAwRgIh
AIlc8TstdqeJehGqr76Ul79e6+211ZX64lBNZ5lOAN97AiEA3UHkisTqoCQCOdR0
eOg1Q62YKE2ryVG1aE6CEx/i7ts=
-----END CERTIFICATE-----
""";

    [Fact]
    public async Task Takes_a_server_name_from_its_common_name()
    {
        Assert.Equal(SslPolicyErrors.None, await NameErrors(CommonNameAlone));
    }

    [Fact]
    public async Task Takes_a_wildcard_inside_a_label_on_Windows_and_refuses_it_on_Linux()
    {
        Assert.SkipUnless(OperatingSystem.IsWindows() || OperatingSystem.IsLinux(), "SChannel's and OpenSSL's name checks alone are known");
        // SChannel takes a*.example.test for ada.example.test, and OpenSSL refuses it
        var expected = OperatingSystem.IsWindows() ? SslPolicyErrors.None : SslPolicyErrors.RemoteCertificateNameMismatch;
        Assert.Equal(expected, await NameErrors(WildcardInsideALabel));
    }

    // What the platform's own check of ada.example.test finds wrong in a certificate's names
    private static async Task<SslPolicyErrors> NameErrors(string pem)
    {
        using var ephemeral = X509Certificate2.CreateFromPem(pem, Pki.Read("server.key"));
        using var certificate = X509CertificateLoader.LoadPkcs12(ephemeral.Export(X509ContentType.Pkcs12), null);
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        async Task Serve()
        {
            using var peer = await listener.AcceptTcpClientAsync(TestContext.Current.CancellationToken);
            using var stream = new SslStream(peer.GetStream());
            await stream.AuthenticateAsServerAsync(new SslServerAuthenticationOptions
            {
                ServerCertificate = certificate,
                EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13,
            }, TestContext.Current.CancellationToken);
        }

        var serving = Serve();
        using var client = new TcpClient();
        await client.ConnectAsync(IPAddress.Loopback, ((IPEndPoint)listener.LocalEndpoint).Port, TestContext.Current.CancellationToken);
        using var secure = new SslStream(client.GetStream());
        SslPolicyErrors? observed = null;
        await secure.AuthenticateAsClientAsync(new SslClientAuthenticationOptions
        {
            TargetHost = "ada.example.test",
            RemoteCertificateValidationCallback = (_, peerCertificate, _, errors) =>
            {
                observed = errors;
                return peerCertificate is not null
                    && peerCertificate.GetCertHashString() == certificate.GetCertHashString();
            },
        }, TestContext.Current.CancellationToken).WaitAsync(TimeSpan.FromSeconds(10), TestContext.Current.CancellationToken);
        await serving.WaitAsync(TimeSpan.FromSeconds(10), TestContext.Current.CancellationToken);

        Assert.NotNull(observed);
        return observed.Value & SslPolicyErrors.RemoteCertificateNameMismatch;
    }

    [Fact]
    public void Refuses_a_TLS_private_key_whose_PEM_label_is_valid_and_whose_DER_is_not()
    {
        foreach (var label in new[] { "PRIVATE KEY", "EC PRIVATE KEY", "RSA PRIVATE KEY" })
        {
            Assert.Equal("key reads as no key", Refusal(Pki.Client() with
            {
                Key = $"-----BEGIN {label}-----\nAAAA\n-----END {label}-----\n",
            }));
        }
    }

    [Fact]
    public void Refuses_TLS_certificates_with_unreadable_PEM_or_DER()
    {
        foreach (var contents in new[] { "not-base64!", "nope", "AAAA" })
        {
            var pem = $"-----BEGIN CERTIFICATE-----\n{contents}\n-----END CERTIFICATE-----\n";
            Assert.Equal("authorities reads as no certificate", Refusal(new TlsOptions { Authorities = pem }));
            Assert.Equal("certificate reads as no certificate", Refusal(new TlsOptions { Certificate = pem, Key = Pki.Read("client.key") }));
        }
    }

    // helpers

    // what a client takes it as, or the words it is refused with, its parameter checked
    private static string Refusal(TlsOptions tls)
    {
        var refusal = Assert.Throws<ArgumentException>(() =>
        {
            return Tls.Assert(tls, "options");
        });

        Assert.Equal("options", refusal.ParamName);

        return refusal.Message.Split(" (Parameter", 2)[0];
    }

    // spec 15.39
    [Fact]
    public void Refuses_as_it_is_built_a_certificate_without_its_key_or_a_key_without_its_certificate_a_key_of_another_an_encrypted_one_and_a_certificate_or_authorities_that_read_as_no_certificate()
    {
        var client = Pki.Client();
        using var key = ECDsa.Create();

        key.ImportFromPem(Pki.Read("client.key"));

        var encrypted = key.ExportEncryptedPkcs8PrivateKeyPem("bead", new PbeParameters(PbeEncryptionAlgorithm.Aes256Cbc, HashAlgorithmName.SHA256, 1_000));
        var unread = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";

        Assert.Equal(
            [
                "a TLS client certificate is given with its key, and a key with its certificate",
                "a TLS client certificate is given with its key, and a key with its certificate",
                "the key is not the certificate's",
                "key reads as no key",
                "key reads as no key",
                "key reads as no key",
                "certificate reads as no certificate",
                "certificate reads as no certificate",
                "authorities reads as no certificate",
                "authorities reads as no certificate",
            ],
            new[]
            {
                client with { Key = null },
                client with { Certificate = null },
                client with { Key = Pki.Read("stranger-client.key") },
                client with { Key = encrypted },
                client with { Key = "nope" },
                client with { Key = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n" },
                client with { Certificate = Pki.Read("client.key") },
                client with { Certificate = unread },
                client with { Authorities = "nope" },
                client with { Authorities = unread },
            }.Select(Refusal));

        // * taken: its key in PKCS #8, SEC1 or PKCS #1, and a TLS of no member as none
        using var rsa = RSA.Create(2_048);
        using var made = new CertificateRequest("CN=Bead test RSA client", rsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1).CreateSelfSigned(DateTimeOffset.UnixEpoch, DateTimeOffset.UnixEpoch.AddYears(100));

        foreach (var taken in new[]
        {
            client,
            client with { Key = key.ExportECPrivateKeyPem() },
            new TlsOptions { Certificate = made.ExportCertificatePem(), Key = rsa.ExportRSAPrivateKeyPem() },
            new TlsOptions { Authorities = Pki.Read("root.pem") },
        })
        {
            Assert.Same(taken, Tls.Assert(taken, "options"));
        }

        Assert.Null(Tls.Assert(new TlsOptions(), "options"));
        Assert.Null(Tls.Assert(null, "options"));
    }

    // a leaf without its key stands for a certificate the platform refuses to present
    [Fact]
    public void Lets_go_of_the_certificates_it_was_given_where_the_platform_refuses_to_present_them()
    {
        using var client = Tls.CredentialsOf(Pki.Client());
        var leaf = X509CertificateLoader.LoadCertificate(client.Certificates![0].RawData);
        var authority = X509CertificateLoader.LoadCertificate(leaf.RawData);

        Assert.ThrowsAny<Exception>(() => { return new TlsCredentials((leaf, null), [authority]); });
        Assert.Equal([IntPtr.Zero, IntPtr.Zero], new[] { leaf.Handle, authority.Handle });
    }

    // a leaf let go of already stands for a certificate the platform refuses to export or to import
    [Fact]
    public void Lets_go_of_the_intermediates_it_was_given_where_the_platform_refuses_its_certificate_again()
    {
        using var client = Tls.CredentialsOf(Pki.Client());
        var leaf = X509CertificateLoader.LoadCertificate(client.Certificates![0].RawData);
        var first = X509CertificateLoader.LoadCertificate(leaf.RawData);
        var intermediate = X509CertificateLoader.LoadCertificate(leaf.RawData);

        leaf.Dispose();

        Assert.ThrowsAny<CryptographicException>(() => { return Tls.ImportedOf((leaf, [first, intermediate])); });
        Assert.Equal([IntPtr.Zero, IntPtr.Zero], new[] { first.Handle, intermediate.Handle });
    }

    [Fact]
    public void Writes_its_key_as_redacted_where_it_is_printed()
    {
        var client = Pki.Client();
        var printed = client.ToString();

        Assert.DoesNotContain(client.Key!, printed, StringComparison.Ordinal);
        Assert.DoesNotContain("PRIVATE KEY", printed, StringComparison.Ordinal);
        Assert.EndsWith("Key = <redacted> }", printed, StringComparison.Ordinal);
        Assert.Contains("Certificate = -----BEGIN CERTIFICATE-----", printed, StringComparison.Ordinal);
        Assert.EndsWith("Key =  }", new TlsOptions { Authorities = Pki.Read("root.pem") }.ToString(), StringComparison.Ordinal);
    }
}
