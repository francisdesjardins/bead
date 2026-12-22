using System.Globalization;

namespace Bead.Tests;

/// <summary>
/// <see cref="UrlHost"/>: a host as the WHATWG URL Standard's host parser reads it, by the rows the
/// TypeScript side's twin reads alike through its platform's parser, <c>URL</c>, by which it reads a
/// host.
/// </summary>
public sealed class UrlHostTests
{
    // constants

    // a host, and what the parser reads it as: none where it fails; an xn-- label that does not decode
    // is left out, its answer moving with the IDNA version a parser follows
    private static readonly (string Host, string? Parsed)[] Hosts =
    [
        ("127.0.0.1.", "127.0.0.1"),
        ("127.1", "127.0.0.1"),
        ("0x7f.1", "127.0.0.1"),
        ("0X7F.0.0.1", "127.0.0.1"),
        ("2130706433", "127.0.0.1"),
        ("0177.0.0.1", "127.0.0.1"),
        ("127.0.0.0x1", "127.0.0.1"),
        ("127.65535", "127.0.255.255"),
        ("127.0.0.1..", "127.0.0.1.."),
        ("127.0.0.256", null),
        ("127.0.0.1.1", null),
        ("1.2.3.4.5", null),
        ("127.0.0.09", null),
        ("4294967296", null),
        ("0x", "0.0.0.0"),
        ("0x.0x.0x.1", "0.0.0.1"),
        ("127.0.0.1 ", null),
        ("LOCALHOST", "localhost"),
        ("localhost.", "localhost."),
        ("A.LocalHost", "a.localhost"),
        ("loc%61lhost", "localhost"),
        ("%6c%6f%63%61%6c%68%6f%73%74", "localhost"),
        ("%zz", null),
        ("a%", null),
        ("a%2520", null),
        ("\uFF11\uFF12\uFF17\uFF0E\uFF10\uFF0E\uFF10\uFF0E\uFF11", "127.0.0.1"),
        ("\uFF4C\uFF4F\uFF43\uFF41\uFF4C\uFF48\uFF4F\uFF53\uFF54", "localhost"),
        ("b\u00FCcher.example", "xn--bcher-kva.example"),
        ("a..b", "a..b"),
        ("[::1]", "[::1]"),
        ("[0:0:0:0:0:0:0:1]", "[::1]"),
        ("[0:0::1]", "[::1]"),
        ("[::0.0.0.1]", "[::1]"),
        ("[::1%1]", null),
        ("[::1:]", null),
        ("[::01.0.0.1]", null),
        ("[::ffff:127.0.0.1]", "[::ffff:7f00:1]"),
        ("[1:0:0:2:0:0:0:3]", "[1:0:0:2::3]"),
        ("[1::]", "[1::]"),
        ("[::]", "[::]"),
        ("[1:2:3:4:5:6:7:8]", "[1:2:3:4:5:6:7:8]"),
        ("[1:2:3:4:5:6:7:8:9]", null),
        ("[::1", null),
        ("[FE80::A]", "[fe80::a]"),
        ("bead.test^", null),
        ("a|b", null),
        ("a<b", null),
        ("a b", null),
        ("1..2", null),
        ("1a.2.3.4", null),
        ("0x1g.0.0.1", null),
        ("256.0.0.1", null),
        ("1.0x", "1.0.0.0"),
        ("a.0xg", "a.0xg"),
        ("%41.example", "a.example"),
        ("�.example", null),
        ("a­b.example", "ab.example"),
        ("[]", null),
        ("[:1]", null),
        ("[1::2::3]", null),
        ("[1:2:3]", null),
        ("[::12345]", null),
        ("[::1:2:3:4:5:6:7]", "[0:1:2:3:4:5:6:7]"),
        ("[1:2:3:4:5:6:7::]", "[1:2:3:4:5:6:7:0]"),
        ("[1:2:3:4:5:6:7:8::]", null),
        ("[1::2:3:4:5:6:7:8]", null),
        ("[1:2:3:4:5:6:1.2.3.4]", "[1:2:3:4:5:6:102:304]"),
        ("[1:2:3:4:5:6:7:1.2.3.4]", null),
        ("[::.1.2.3]", null),
        ("[::1.2.3]", null),
        ("[::1.2.3.]", null),
        ("[::1.a.3.4]", null),
        ("[::1.02.3.4]", null),
        ("[::1.2.3.256]", null),
        ("[::1.2.3.4.5]", null),
    ];

    // the hosts a mapping that reads otherwise than UTS #46 is judged by: three outside ASCII, a
    // percent-escaped one among them, then three in ASCII
    private static readonly string[] MappedHosts = ["b\u00FCcher.localhost", "fa\u00DF.example", "b%C3%BCcher.localhost", "localhost", "xn--ls8h.localhost", "XN--LS8H.LOCALHOST"];

    // the platform's mapping, which the seam's stand-ins read by but for their known answers
    private static readonly IdnMapping Platform = new() { UseStd3AsciiRules = false };

    // helpers

    // NLS's mapping, as Windows' IdnToAscii reads ß: transitionally, as ss
    private static string NlsOf(string domain)
    {
        return domain == "fa\u00DF.example" ? "fass.example" : Platform.GetAscii(domain);
    }

    // invariant globalization's mapping, which maps no code point and writes each in Punycode
    private static string InvariantOf(string domain)
    {
        return domain == "\uFF4C\uFF4F\uFF43\uFF41\uFF4C\uFF48\uFF4F\uFF53\uFF54" ? "xn--mi7cdqncpe6aj" : Platform.GetAscii(domain);
    }

    // definition

    [Fact]
    public void Accepts_host_names_with_valid_Punycode_labels()
    {
        foreach (var host in new[] { "xn--maana-pta.example", "xn--r8jz45g.xn--zckzah", "xn--bcher-kva.example", "xn--u9j994gokpnfbk91h.example" })
        {
            Assert.True(UrlHost.IsHostName(host), host);
        }
    }

    [Fact]
    public void Refuses_an_ASCII_label_with_truncated_or_out_of_range_Punycode_digits()
    {
        foreach (var host in new[] { "xn--z.example", "xn--99999999999999999999999.example", "xn--m416146o.example", "xn--_.example", "xn--en32g.example" })
        {
            Assert.Null(UrlHost.Parse(host));
        }
    }

    [Fact]
    public void Reads_a_broker_URL_with_surrounding_whitespace_an_IPv6_authority_and_an_empty_port()
    {
        foreach (var url in new[] { "  amqp://[::1]:/queue  ", "amqp://[::1]:5672/queue", "amqp://host:/queue" })
        {
            Assert.True(BrokerUrls.IsWellFormed(url), url);
        }

        foreach (var url in new[] { "amqp://[::1]tail", "amqp://[::1", "amqp://host:0", "amqp://host:65536" })
        {
            Assert.False(BrokerUrls.IsWellFormed(url), url);
        }
    }

    [Fact]
    public void Reads_a_host_as_the_URL_Standard_s_host_parser_does_and_serializes_it_alike()
    {
        Assert.Equal(Hosts, Hosts.Select((row) =>
        {
            return (row.Host, UrlHost.Parse(row.Host));
        }));
    }

    // spec 13.4; UTS #46; docs/support.md, A host read under NLS or invariant globalization
    [Fact]
    public void Refuses_a_host_outside_ASCII_where_its_IDNA_mapping_reads_otherwise_than_UTS_46()
    {
        // * the platform's, ICU's, reads as UTS #46: a host outside ASCII is read
        Assert.True(UrlHost.ReadsAsUts46(Platform.GetAscii));
        Assert.Equal("xn--bcher-kva.localhost", UrlHost.Parse("b\u00FCcher.localhost"));

        foreach (var mapping in new Func<string, string>[] { NlsOf, InvariantOf })
        {
            Assert.False(UrlHost.ReadsAsUts46(mapping));

            // * a host outside ASCII refused, whatever it maps to, a percent-escaped one among them;
            // an ASCII one read as before, its label in xn-- lowercased
            Assert.Equal(
                [null, null, null, "localhost", "xn--ls8h.localhost", "xn--ls8h.localhost"],
                MappedHosts.Select((host) =>
                {
                    return UrlHost.Parse(host, mapping);
                }));
        }

        // a mapping that throws on a known answer is judged as one that reads otherwise
        Assert.False(UrlHost.ReadsAsUts46((domain) =>
        {
            throw new ArgumentException("refused", nameof(domain));
        }));
    }

    // spec 13.4; RFC 6066 §3
    [Fact]
    public void Gives_no_TLS_server_name_for_an_IPv6_address_without_its_brackets()
    {
        // * no vector carries an address bare: every connect target's read is bracketed
        Assert.Equal((null, null), (UrlHost.TlsServerNameOf("::1"), UrlHost.TlsServerNameOf("::ffff:7f00:1")));

        // four labels that are no IPv4 address name a host
        Assert.Equal(("ab.cd.ef.gh", "test.bead.example.org"), (UrlHost.TlsServerNameOf("ab.cd.ef.gh"), UrlHost.TlsServerNameOf("test.bead.example.org.")));
    }
}
