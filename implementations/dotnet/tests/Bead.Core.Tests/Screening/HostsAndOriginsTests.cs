using System.Text.Json;

namespace Bead.Tests;

/// <summary>
/// <see cref="HostsAndOrigins"/>: the hosts and origins a server takes a request from, over HTTP
/// as on a WebSocket's upgrade (spec 15.2, 15.12), by the rows the TypeScript side judges alike.
/// </summary>
public sealed class HostsAndOriginsTests
{
    [Fact]
    public void Takes_custom_origin_schemes_with_digits_and_punctuation_and_refuses_invalid_scheme_characters()
    {
        foreach (var scheme in new[] { "demo+1", "demo-1", "demo.1", "a0+-." })
        {
            var origin = $"{scheme}://Example.COM:80";
            HostsAndOrigins.AssertOrigins([origin], "Origins");
            Assert.True(HostsAndOrigins.IsTakenOrigin(origin, ("localhost", [origin])));
            Assert.False(HostsAndOrigins.IsTakenOrigin(origin, ("localhost", [])));
            Assert.False(HostsAndOrigins.IsTakenTarget($"{scheme}://bead.example/path"));
        }
        foreach (var scheme in new[] { "1demo", "Demo", "demo_1", "demo^1" })
        {
            Assert.Throws<ArgumentException>(() => { HostsAndOrigins.AssertOrigins([$"{scheme}://bead.example"], "Origins"); });
        }
    }

    // constants

    private static readonly string[] Hosts = ["bead.test", "xn--bad-bma.test"];

    private static readonly string[] Origins = ["https://bead.example"];

    // hosts listed, taken by the host alone, the request's port aside, a default one among them
    private static readonly string[] ListedHosts =
    [
        "bead.test",
        "Bead.Test",
        "BEAD.TEST:8443",
        "bead.test:80",
        "XN--BAD-BMA.test",
        "elsewhere.example:1",
        "bead.test:443",
        "XN--BAD-BMA.test:8080",
    ];

    // an origins entry no browser writes as an origin: a wildcard, a URL in place of an origin, a
    // form a browser does not serialize, no origin at all
    private static readonly string[] OtherOrigins =
    [
        "*",
        "null",
        "http://*.bead.test",
        "https://bead.test/",
        "https://bead.test/path",
        "http://bead.test?query",
        "https://user@bead.test",
        "HTTPS://bead.test",
        "https://Bead.test",
        "https://bead.test:443",
        "http://bead.test:80",
        "ws://bead.test:80",
        "wss://bead.test:443",
        "https://bead.test:",
        "https://bead.test:0443",
        "http://bead.test:080",
        "https://bead.test:65536",
        "https://",
        "https://béad.test",
        "https://a*b.test",
        "https://[::1",
        "bead.test",
        "//bead.test",
        "http:bead.test",
        "1http://bead.test",
        " http://bead.test",
        "Null",
        "",
        "http://bead.test/",
        "http://bead.test/path",
        "http://user@bead.test",
        "HTTP://bead.test",
        "http://Bead.Test",
        "http://bead.test:",
        "http://bead.test:65536",
        "http://",
        "http://béad.test",
        "http://a*b.test",
    ];

    // the long forms of an IPv6 address, the loopback's and another, and a mapped one's, then one
    // that ends in a colon
    private static readonly string[] LongIPv6Forms = ["0:0:0:0:0:0:0:1", "FE80::A", "::ffff:7f00:1", "0:0:0:0:0:ffff:127.0.0.1", "::1:"];

    // two IPv6 addresses close to a mapped one, then two mapped ones in short
    private static readonly string[] NearMappedForms = ["::ffff:a", "::ffff:0:192.0.2.1", "::ffff:0:a", "::ffff:0.0.0.10"];

    // RFC 3986's IPv4address, four dec-octet
    private static readonly string[] IPv4Addresses =
    [
        "0.0.0.0",
        "127.0.0.1",
        "10.0.0.10",
        "192.0.2.1",
        "255.255.255.255",
        "10.0.0.255",
        "1.22.199.249",
    ];

    // what the platform's parser takes and RFC 3986's dec-octet does not: fewer parts, octal,
    // hexadecimal, a single number, a leading zero; and an octet past 255, a part too many or
    // empty, a sign, a space
    private static readonly string[] OtherIPv4Addresses =
    [
        "127.1",
        "0177.0.0.1",
        "0x7f.0.0.1",
        "2130706433",
        "256.0.0.1",
        "127.0.0.01",
        "127.0.0.1.",
        "1.2.3.4.5",
        " 127.0.0.1",
        "127.0.0.1:80",
        "127.0.1",
        "00.0.0.0",
        "1.2.3.",
        ".1.2.3",
        "1..2.3",
        "+1.2.3.4",
        "1.2.3.4 ",
        "",
        "localhost",
    ];

    // the hosts every server takes, each by its host on any port or none: localhost and the names
    // under .localhost in any ASCII case, an IPv6 address in brackets, an IPv4 address
    private static readonly string[] TakenByEveryServer =
    [
        "localhost",
        "LocalHost:8080",
        "bead.localhost",
        "a.b.LOCALHOST:80",
        "127.0.0.1",
        "127.0.0.1:8080",
        "192.0.2.1:80",
        "0.0.0.0",
        "255.255.255.255",
        "[::1]",
        "[::1]:8443",
        "[2001:db8::7]:80",
        "localhost:80",
        "Bead.LocalHost:8443",
        "a.b.localhost",
        ".localhost",
        "[2001:db8::7]",
        "[::ffff:127.0.0.1]:8080",
    ];

    // and those it does not: a name, one that holds localhost or ends in it otherwise, an IPv4
    // address as no URL writes one, an empty host and none
    private static readonly string?[] NotTakenByEveryServer =
    [
        null,
        "",
        "elsewhere.test",
        "localhost.",
        "localhost.example",
        "localhost.example:8080",
        "notlocalhost",
        "127.1",
        "0177.0.0.1",
        "127.0.0.1.example",
        "256.0.0.1",
        "xn--a",
        "rebind.example:8080",
        "localhost.:8080",
        "bead-localhost",
        "localhost.localhost.example",
        "0x7f.0.0.1",
        "2130706433",
        "127.0.0.01",
        "1.2.3.4.5",
    ];

    // a Host's value HTTP takes (RFC 9110 §7.2), as 15.12's grammar narrows it: a name, an IPv4
    // address or an IPv6 address in brackets, and an optional port of one digit at least, whitespace
    // around it; empty, and a name of invalid punycode, among them
    private static readonly string[] WellFormedHosts =
    [
        "bead.test",
        "bead.test:8080",
        "BEAD.test:8080",
        "bead.test:0",
        "bead.test:080",
        "bead.test:65536",
        "BEAD.TEST",
        "",
        "127.0.0.1",
        "127.0.0.1:8080",
        "127.1",
        "[::1]",
        "[::1]:8080",
        "[2001:db8::7]",
        "[::ffff:127.0.0.1]",
        "[::ffff:192.0.2.1]",
        "xn--a",
        "xn---bad-cpa.test",
        "bead_test~",
        "!$&'()",
        "a-._~!$&'()b",
        " bead.test\t",
    ];

    // and one it does not: a space, a userinfo, a path, a port not of digits or twice, an
    // IP-literal unclosed, followed by what is no port, or of what is no IPv6 address, a zone among
    // them, a percent-encoded octet, *+,;= in a name, an IPvFuture literal, an empty name before a
    // port, a colon with no port, a character past ASCII
    private static readonly string[] OtherHostValues =
    [
        "a%41.test",
        "bead%2Etest",
        "b%C3%A9ad.test",
        "a*b.test",
        "a+b.test",
        "a,b.test",
        "a;b=c",
        "a=b.test",
        "!$&'()*+,;=",
        "[v1.bead]",
        "[v1.fe80::a+en1]",
        "[abcd]",
        "[ffff]:0",
        "[:::::]",
        "[::1::2]",
        "[12345::1]",
        "[1:2:3:4:5:6:7:8:9]",
        "[::1.2.3]",
        "[::1.2.3.04]",
        "[::01.2.3.4]",
        ":8080",
        ":0",
        "localhost:",
        "bead.test:",
        "[::1]:",
        "bad host",
        "user@bead.test",
        "bead/test",
        "bead.test/path",
        "bead.test?query",
        "bead.test#fragment",
        "bead.test:80x",
        "bead.test:80a",
        "bead.test:80:80",
        "bead.test:8080:1",
        "bead.test:-1",
        "[::1",
        "[::1]x",
        "[::1]:a",
        "[]",
        "[bead.test]",
        "[127.0.0.1]",
        "[::1%eth0]",
        "[::1%25eth0]",
        "[fe80::1%25eth0]",
        "[::1/64]",
        "[v.x]",
        "[v1.]",
        "bead%2test",
        "%zz.test",
        "bead.test%",
        "béad.test",
        "::1",
    ];

    // an origin, and the Host of a request that comes from it: the server's own, http:// or https://
    // followed by its Host, in any ASCII case, as a browser writes both from one URL first
    private static readonly (string Origin, string Host)[] Own =
    [
        ("http://bead.test", "bead.test"),
        ("https://bead.test", "bead.test"),
        ("http://bead.test:8080", "bead.test:8080"),
        ("https://bead.test:8443", "bead.test:8443"),
        ("http://127.0.0.1:8080", "127.0.0.1:8080"),
        ("http://[::1]:8080", "[::1]:8080"),
        ("http://localhost:8080", "localhost:8080"),
        ("http://xn--bad-bma.test", "xn--bad-bma.test"),
        ("https://xn--bad-bma.test:8443", "xn--bad-bma.test:8443"),
        ("http://bead.test", "Bead.Test"),
        ("HTTPS://BEAD.test", "bead.test"),
        ("http://XN--BAD-BMA.test", "xn--bad-bma.test"),
        ("http://xn--a.test", "xn--a.test"),
        ("http://bead.test:80", "bead.test:80"),
        ("http://bead.test.", "bead.test."),
    ];

    private static readonly (string Origin, string? Host)[] NotOwn =
    [
        ("http://bead.test", "bead.test:8080"),
        ("http://bead.test:8080", "bead.test"),
        ("https://elsewhere.test", "bead.test"),
        ("http://bead.test", null),
        ("http://", ""),
        ("null", "bead.test"),
        ("not an origin", "bead.test"),

        // the same origin written otherwise than the Host, which no browser sends: a default port on
        // one side alone, a host not in its canonical form, a path, a userinfo, a space
        ("http://bead.test:80", "bead.test"),
        ("https://bead.test:443", "bead.test"),
        ("http://bead.test", "bead.test:80"),
        ("https://bead.test:80", "bead.test"),
        ("http://127.1", "127.0.0.1"),
        ("http://[0:0::1]:8080", "[::1]:8080"),
        ("http://béad.test", "xn--bad-bma.test"),
        ("http://bead%2Etest", "bead.test"),
        ("http://bead.test.", "bead.test"),
        ("http://bead.test:", "bead.test"),
        ("http:bead.test", "bead.test"),
        ("http://bead.test/", "bead.test"),
        ("http://bead.test/path?query#fragment", "bead.test"),
        ("http://user@bead.test", "bead.test"),
        (" http://bead.test", "bead.test"),
        ("http://bead.test:8080x", "bead.test:8080"),
        ("http://[::1]x", "[::1]"),

        // any scheme but http and https, whatever host it names
        ("ws://bead.test", "bead.test"),
        ("wss://bead.test", "bead.test"),
        ("ftp://bead.test", "bead.test"),
        ("file://bead.test", "bead.test"),
        ("foo://bead.test", "bead.test"),
        ("chrome-extension://bead.test", "bead.test"),
        ("blob:http://bead.test", "bead.test"),
    ];

    // definition

    // spec 15.1
    [Fact]
    public void Trims_only_spaces_and_tabs_around_a_carried_credential_and_keeps_its_scheme_and_inner_whitespace()
    {
        foreach (var (lines, carried) in new (string[] Lines, string? Carried)[]
        {
            ([], null),
            ([""], null),
            ([" \t \t"], null),
            (["Bearer token"], "Bearer token"),
            ([" \tBearer token\t "], "Bearer token"),
            (["\tBasic a \t b\t"], "Basic a \t b"),
            (["\u00a0Bearer token\u00a0"], "\u00a0Bearer token\u00a0"),
        })
        {
            Assert.Equal(carried, HostsAndOrigins.CredentialOf(lines));
        }

        Assert.Null(HostsAndOrigins.CredentialOf([null]));
    }

    [Fact]
    public void Takes_a_Host_HTTP_takes_one_line_none_in_a_request_that_needs_none_its_value_uri_host_and_an_optional_port_without_the_whitespace_around_it_and_none_of_a_percent_encoded_octet_star_plus_comma_semicolon_or_equals_in_a_name_an_IPvFuture_literal_an_empty_name_before_a_port_or_a_colon_with_no_port()
    {
        foreach (var required in new[] { false, true })
        {
            Assert.All(WellFormedHosts, (host) =>
            {
                Assert.True(HostsAndOrigins.IsWellFormedHost([host], required), host);
            });
            Assert.All(OtherHostValues, (host) =>
            {
                Assert.False(HostsAndOrigins.IsWellFormedHost([host], required), host);
            });
        }

        // none, which an HTTP/1.1 request must send and an HTTP/1.0 one need not; two, even alike
        Assert.False(HostsAndOrigins.IsWellFormedHost([], true));
        Assert.True(HostsAndOrigins.IsWellFormedHost([], false));
        Assert.False(HostsAndOrigins.IsWellFormedHost(["bead.test", "bead.test"], true));
        Assert.False(HostsAndOrigins.IsWellFormedHost(["bead.test", "elsewhere.test"], false));
        Assert.True(HostsAndOrigins.IsWellFormedHost([null], false));
    }

    [Fact]
    public void Takes_whatever_its_hosts_localhost_the_names_under_localhost_and_IP_literals_each_by_its_host_on_any_port_and_no_other_host_nor_an_empty_one_nor_none_but_under_a_star()
    {
        foreach (var hosts in new string[]?[] { null, [], ["bead.test"], ["xn--bad-bma.test", "elsewhere.example"] })
        {
            Assert.All(TakenByEveryServer, (host) =>
            {
                Assert.True(HostsAndOrigins.IsTakenHost(host, hosts), host);
            });
            Assert.All(NotTakenByEveryServer, (host) =>
            {
                Assert.False(HostsAndOrigins.IsTakenHost(host, hosts), host);
            });
        }

        Assert.All(TakenByEveryServer.Cast<string?>().Concat(NotTakenByEveryServer), (host) =>
        {
            Assert.True(HostsAndOrigins.IsTakenHost(host, ["*"]), host);
        });
        Assert.Equal(("host-refused", "origin-refused"), (HostsAndOrigins.HostRefusal, HostsAndOrigins.OriginRefusal));
    }

    [Fact]
    public void Takes_the_hosts_given_besides_each_by_its_host_on_any_port_in_any_ASCII_case_and_every_host_and_none_under_a_star()
    {
        string[] hosts = [.. Hosts, "Elsewhere.Example"];

        Assert.All(ListedHosts, (host) =>
        {
            Assert.True(HostsAndOrigins.IsTakenHost(host, hosts), host);
        });

        // and no other: a name besides, one that holds a listed one, its Unicode form, an empty one, none
        Assert.All(new string?[] { null, "", "sub.bead.test", "bead.test.", "bead.testx", "béad.test", "xn--a.test", "elsewhere.test", "bead.testing" }, (host) =>
        {
            Assert.False(HostsAndOrigins.IsTakenHost(host, hosts), host);
        });

        // every host under * alone, an empty one and none among them
        Assert.All(new string?[] { null, "", "sub.bead.test", "bead.test.", "bead.testx", "béad.test", "xn--a.test", "elsewhere.test", "bead.testing", "rebind.example:8080", "xn--a" }, (host) =>
        {
            Assert.True(HostsAndOrigins.IsTakenHost(host, ["*"]), host);
        });
    }

    [Fact]
    public void Refuses_a_hosts_entry_with_a_port_an_empty_one_one_that_is_no_host_and_a_star_beside_another()
    {
        Assert.All(new string[]?[] { null, [], ["*"], ["bead.test"], ["Bead.Test", "127.0.0.1", "[::1]", "localhost", "xn--a", "bead.localhost"], ["Bead.Test", "xn--bad-bma.test", "127.0.0.1", "[::1]", "localhost"] }, (hosts) =>
        {
            HostsAndOrigins.AssertHosts(hosts, "Hosts");
        });

        // each refused naming the option and the entry
        Assert.All(new (string[] Hosts, string Entry)[]
        {
            (["bead.test:8080"], "bead.test:8080"),
            (["bead.test", "127.0.0.1:8080"], "127.0.0.1:8080"),
            (["[::1]:80"], "[::1]:80"),
            (["localhost:"], "localhost:"),
            ([""], ""),
            (["bead.test", ""], ""),
            (["béad.test"], "béad.test"),
            (["bad host"], "bad host"),
            (["a*b.test"], "a*b.test"),
            (["[v1.bead]"], "[v1.bead]"),
            (["bead.test/"], "bead.test/"),
            (["http://bead.test"], "http://bead.test"),
            (["*", "bead.test"], "*"),
            (["bead.test", "*"], "*"),
            (["*", "*"], "*"),
            (["bead.test:"], "bead.test:"),
            (["127.0.0.1:8080"], "127.0.0.1:8080"),
            (["[::1]:8443"], "[::1]:8443"),
            ([":8080"], ":8080"),
            (["*.bead.test"], "*.bead.test"),
        }, (refusal) =>
        {
            var refused = Assert.Throws<ArgumentException>(() =>
            {
                HostsAndOrigins.AssertHosts(refusal.Hosts, "Hosts");
            });

            Assert.Equal("Hosts", refused.ParamName);
            Assert.Contains($"\"{refusal.Entry}\"", refused.Message, StringComparison.Ordinal);
        });

        Assert.Contains("bead.test, not bead.test:8080", Assert.Throws<ArgumentException>(() =>
        {
            HostsAndOrigins.AssertHosts(["bead.test:8080"], "Hosts");
        }).Message, StringComparison.Ordinal);
    }

    // spec 15.12
    [Fact]
    public void Refuses_an_origins_entry_that_is_a_star_or_null_or_not_an_origin_as_RFC_6454_serializes_it()
    {
        HostsAndOrigins.AssertOrigins(null, "Origins");
        HostsAndOrigins.AssertOrigins([], "Origins");
        HostsAndOrigins.AssertOrigins(
            [
                "http://bead.test",
                "https://bead.test",
                "http://bead.test:8080",
                "https://bead.test:8443",
                "https://bead.test:80",
                "ws://bead.test:443",
                "http://127.0.0.1:8080",
                "http://[::1]:8080",
                "http://localhost:0",
                "https://xn--bad-bma.test",
                "chrome-extension://abcdefghijklmnop",
                "tauri://localhost",
                "app://Bead.Test",
            ],
            "Origins");

        Assert.All(OtherOrigins, (origin) =>
        {
            foreach (var entries in new[] { new[] { origin }, new[] { "https://bead.example", origin } })
            {
                var refused = Assert.Throws<ArgumentException>(() =>
                {
                    HostsAndOrigins.AssertOrigins(entries, "Origins");
                });

                Assert.Equal("Origins", refused.ParamName);
                Assert.Contains($"\"{origin}\"", refused.Message, StringComparison.Ordinal);
            }
        });

        // * told that no wildcard of origins exists
        Assert.Contains("no wildcard of origins", Assert.Throws<ArgumentException>(() =>
        {
            HostsAndOrigins.AssertOrigins(["*"], "Origins");
        }).Message, StringComparison.Ordinal);

        // null names every page with no origin of its own, and the message the better path
        Assert.EndsWith("serve the page from an origin, and name that one (Parameter 'Origins')", Assert.Throws<ArgumentException>(() =>
        {
            HostsAndOrigins.AssertOrigins(["https://bead.example", "null"], "Origins");
        }).Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Reads_an_IPv4_address_by_RFC_3986_s_grammar_never_as_the_platform_s_parser_reads_one()
    {
        Assert.All(IPv4Addresses, (address) =>
        {
            Assert.True(HostsAndOrigins.IsIPv4Address(address), address);
        });

        Assert.All(OtherIPv4Addresses, (address) =>
        {
            Assert.False(HostsAndOrigins.IsIPv4Address(address), address);
        });
        Assert.True(System.Net.IPAddress.TryParse("127.1", out _));
        Assert.Equal([.. IPv4Addresses, "127.0.0.1:80", "localhost"], IPv4Addresses.Concat(OtherIPv4Addresses).Where((host) =>
        {
            return HostsAndOrigins.IsTakenHost(host, []);
        }));
    }

    [Fact]
    public void IsIpAddress_takes_a_bare_IP_address_by_RFC_3986_s_grammar_and_refuses_a_name_every_other_form_brackets_a_zone_and_an_IPv4_mapped_address()
    {
        Assert.Equal(Addresses.Listening, Addresses.Listening.Where(HostsAndOrigins.IsIpAddress));
        Assert.DoesNotContain(Addresses.NotListening, HostsAndOrigins.IsIpAddress);

        // the long forms of an IPv6 address are its own, and a mapped one is refused in any of them
        Assert.Equal([true, true, false, false, false], LongIPv6Forms.Select(HostsAndOrigins.IsIpAddress));

        // an address is mapped by its 80 leading zero bits, which ::ffff:a and ::ffff:0:c000:201 lack
        Assert.Equal([true, true, false, false], NearMappedForms.Select(HostsAndOrigins.IsIpAddress));
    }

    [Fact]
    public void Refuses_to_listen_on_an_address_that_is_no_bare_IP_address_nor_localhost_naming_it_and_tells_a_bracketed_one_how_to_write_itself()
    {
        // localhost, exactly, both loopbacks: a keyword, never resolved, and no IP address
        foreach (var address in Addresses.Listening.Concat(Addresses.NamedListening))
        {
            HostsAndOrigins.AssertAddress(address, "Address");
        }

        Assert.DoesNotContain(Addresses.NamedListening, HostsAndOrigins.IsIpAddress);

        foreach (var name in new[] { "LOCALHOST", "localhost.", "a.localhost" })
        {
            var named = Assert.Throws<ArgumentException>(() =>
            {
                HostsAndOrigins.AssertAddress(name, "Address");
            });

            Assert.Equal(($"a server listens on an IP address, or on localhost, both loopbacks, not \"{name}\" (Parameter 'Address')", "Address"), (named.Message, named.ParamName));
        }

        var bracketed = Assert.Throws<ArgumentException>(() =>
        {
            HostsAndOrigins.AssertAddress("[::1]", "Address");
        });

        Assert.Equal("a server listens on an IP address, or on localhost, both loopbacks, not \"[::1]\": write ::1, not [::1] (Parameter 'Address')", bracketed.Message);
    }

    [Fact]
    public void IsVisibleField_takes_HTAB_SP_and_visible_ASCII_and_refuses_each_other_control_character_DEL_and_0x80_to_0xFF_none_at_either_end()
    {
        var visible = new string([.. Enumerable.Range(0x20, 0x7F - 0x20).Select((code) =>
        {
            return (char)code;
        })]);
        var others = Enumerable.Range(0, 0x20).Where((code) =>
        {
            return code != '\t';
        }).Concat(Enumerable.Range(0x7F, 0x100 - 0x7F)).Select((code) =>
        {
            return (char)code;
        }).ToList();

        // visible runs from SP, so it opens on a letter
        Assert.True(HostsAndOrigins.IsVisibleField($"a\t{visible}"));
        Assert.True(HostsAndOrigins.IsVisibleField(""));

        // neither SP nor HTAB at either end (RFC 9113 §8.2.1)
        Assert.Equal(
            [false, false, false, false, false, false, false, true],
            [
                HostsAndOrigins.IsVisibleField(" x"),
                HostsAndOrigins.IsVisibleField("x "),
                HostsAndOrigins.IsVisibleField("x\t"),
                HostsAndOrigins.IsVisibleField("\tx"),
                HostsAndOrigins.IsVisibleField(" "),
                HostsAndOrigins.IsVisibleField("\t"),
                HostsAndOrigins.IsVisibleField(" \t "),
                HostsAndOrigins.IsVisibleField("x \ty"),
            ]);
        Assert.DoesNotContain(others, (character) =>
        {
            return HostsAndOrigins.IsVisibleField($"a{character}b");
        });
        Assert.Equal(31 + 129, others.Count);
    }

    [Fact]
    public void Names_the_fields_it_reads_as_spec_transports_json_does()
    {
        using var cases = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "transports.json")));
        var read = cases.RootElement.GetProperty("readFields");
        var names = read.GetProperty("names").EnumerateArray().Select((name) =>
        {
            return name.GetString()!;
        });
        var prefixes = read.GetProperty("prefixes").EnumerateArray().Select((prefix) =>
        {
            return prefix.GetString()!;
        });

        Assert.Equal(names.Order(StringComparer.Ordinal), HostsAndOrigins.ReadFields.Order(StringComparer.Ordinal));
        Assert.Equal(["bead-"], prefixes);
    }

    [Fact]
    public void IsOpaqueField_takes_HTAB_SP_visible_ASCII_and_what_is_past_it_and_refuses_each_other_control_character_and_DEL_and_a_space_or_a_tab_at_either_end()
    {
        var refused = Enumerable.Range(0, 0x100).Where((code) =>
        {
            return !HostsAndOrigins.IsOpaqueField($"a{(char)code}b");
        });

        Assert.Equal([.. Enumerable.Range(0, 0x20).Where((code) => { return code != '\t'; }), 0x7F], refused);
        Assert.True(HostsAndOrigins.IsOpaqueField(""));
        Assert.True(HostsAndOrigins.IsOpaqueField("é"));
        Assert.DoesNotContain((string[])[" é", "é ", "\té", "é\t", " ", "\t"], HostsAndOrigins.IsOpaqueField);
    }

    [Fact]
    public void IsTakenField_refuses_an_octet_past_ASCII_in_a_field_a_server_reads_and_takes_it_in_any_other_their_names_in_any_case()
    {
        foreach (var name in (string[])[.. HostsAndOrigins.ReadFields, "bead-listen", "bead-of-no-one", "Origin", "BEAD-After"])
        {
            Assert.Equal((name, true, false), (name, HostsAndOrigins.IsTakenField(name, "a"), HostsAndOrigins.IsTakenField(name, "é")));
        }

        // a name that only starts or ends as one read does
        foreach (var name in (string[])["cookie", "User-Agent", "x-origin", "accept-language", "bead"])
        {
            Assert.Equal((name, true, false), (name, HostsAndOrigins.IsTakenField(name, "é"), HostsAndOrigins.IsTakenField(name, "a\u0007b")));
        }
    }

    [Fact]
    public void IsVisibleTarget_takes_visible_ASCII_and_a_percent_encoded_octet_NUL_in_a_query_and_an_encoded_hash_among_them_and_refuses_each_control_character_SP_DEL_and_0x80_to_0xFF_a_hash_anywhere_a_character_a_browser_always_encodes_where_it_stands_and_NUL_percent_encoded_in_a_path()
    {
        string[] encodedInAPath = ["\"", "#", "<", ">", "^", "`", "{", "}"];
        string[] encodedInAQuery = ["\"", "#", "<", ">"];
        var visible = new string([.. Enumerable.Range(0x21, 0x7F - 0x21).Select((code) =>
        {
            return (char)code;
        })]);
        var others = Enumerable.Range(0, 0x21).Concat(Enumerable.Range(0x7F, 0x100 - 0x7F)).Select((code) =>
        {
            return (char)code;
        }).ToList();

        string Without(string[] encoded)
        {
            return new string([.. visible.Where((character) =>
            {
                return !encoded.Contains(character.ToString());
            })]);
        }

        // * the other visible characters a URI leaves out are taken as they came, and what a target
        // percent-encodes, %23 among it
        Assert.True(HostsAndOrigins.IsVisibleTarget($"/{Without(encodedInAPath)}"));
        Assert.True(HostsAndOrigins.IsVisibleTarget($"/bead?{Without(encodedInAQuery)}"));
        Assert.True(HostsAndOrigins.IsVisibleTarget(null));
        Assert.True(HostsAndOrigins.IsVisibleTarget("/a%01b%7F%FF?x=%00"));
        Assert.True(HostsAndOrigins.IsVisibleTarget("http://127.0.0.1/a%01?%00"));
        Assert.True(HostsAndOrigins.IsVisibleTarget("/bead%23?a%23b"));

        // a # anywhere, since no form of a request-target carries a fragment: in its path, in its
        // query and in an absolute-form's authority, whatever follows it, nothing too
        Assert.DoesNotContain(
            ["/bead#", "/bead#x", $"/bead#{visible}", "/bead#a b", "/bead#\u00e9", "/a#%00?x", "/bead?x#y", "/bead?x#<\"", "http://127.0.0.1/#{}", "http://127.0.0.1#/bead", "http://#x/"],
            HostsAndOrigins.IsVisibleTarget);
        Assert.DoesNotContain(others, (character) =>
        {
            return new[] { $"/a{character}b", $"/bead?a{character}b", $"http://127.0.0.1/a{character}b" }.Any(HostsAndOrigins.IsVisibleTarget);
        });
        Assert.Equal(33 + 129, others.Count);

        // a character a browser always encodes where it stands, in origin-form or absolute-form
        Assert.DoesNotContain(encodedInAPath, (character) =>
        {
            return new[] { $"/a{character}b", $"http://127.0.0.1/a{character}b" }.Any(HostsAndOrigins.IsVisibleTarget);
        });
        Assert.DoesNotContain(encodedInAQuery, (character) =>
        {
            return new[] { $"/bead?a{character}b", $"http://127.0.0.1/bead?a{character}b" }.Any(HostsAndOrigins.IsVisibleTarget);
        });

        // a control character past a # is refused with it
        var controls = others.Where((character) =>
        {
            return character is < ' ' or '\u007F';
        });

        Assert.Equal(33, controls.Count());
        Assert.DoesNotContain(controls, (character) =>
        {
            return HostsAndOrigins.IsVisibleTarget($"/bead#a{character}b");
        });

        // a path whose percent-decoding holds NUL, in origin-form or absolute-form
        string[] nul = ["/%00", "/be%00ad", "http://127.0.0.1/a%00b?x=1"];

        Assert.DoesNotContain(nul, HostsAndOrigins.IsVisibleTarget);
    }

    [Fact]
    public void Tells_a_request_s_Origin_as_it_came_its_field_lines_joined_by_a_comma_and_a_space_and_none_when_it_sends_none()
    {
        Assert.Equal(
            [null, "null", "https://a.test, null", "https://a.test, ", ", https://a.test"],
            [HostsAndOrigins.OriginOf([]), HostsAndOrigins.OriginOf(["null"]), HostsAndOrigins.OriginOf(["https://a.test", "null"]), HostsAndOrigins.OriginOf(["https://a.test", ""]), HostsAndOrigins.OriginOf(["", "https://a.test"])]);
    }

    [Fact]
    public void Takes_a_request_with_no_Origin_one_among_those_given_and_the_server_s_own_http_or_https_followed_by_its_Host_in_any_ASCII_case_nothing_parsed()
    {
        // no page, or one among those given, exactly
        Assert.True(HostsAndOrigins.IsTakenOrigin(null, ("bead.test", Origins)));
        Assert.True(HostsAndOrigins.IsTakenOrigin("https://bead.example", ("bead.test", Origins)));
        Assert.False(HostsAndOrigins.IsTakenOrigin("null", ("bead.test", Origins)));
        Assert.False(HostsAndOrigins.IsTakenOrigin("https://Bead.Example", ("bead.test", Origins)));

        Assert.All(Own, (own) =>
        {
            Assert.True(HostsAndOrigins.IsTakenOrigin(own.Origin, (own.Host, [])), own.Origin);
        });
        Assert.All(NotOwn, (other) =>
        {
            Assert.False(HostsAndOrigins.IsTakenOrigin(other.Origin, (other.Host, [])), other.Origin);
        });
    }

    // spec 15.12
    [Fact]
    public void OwnAuthorityOf_gives_the_authority_of_a_host_taken_by_name_every_server_s_or_one_listed_and_none_of_one_only_a_star_takes()
    {
        string?[] authorities = ["localhost:8080", "127.0.0.1:8080", "[::1]:8080", "Bead.Test:8443", "rebind.example:8080", "", null];

        // by name, every server's or one listed, whether * is there or not
        Assert.Equal(
            ["localhost:8080", "127.0.0.1:8080", "[::1]:8080", "Bead.Test:8443", null, null, null],
            authorities.Select((authority) =>
            {
                return HostsAndOrigins.OwnAuthorityOf(authority, ["bead.test"]);
            }));

        // * takes every host, and vouches for none of them: the rebound page names its own Host
        Assert.Equal(
            ["localhost:8080", "127.0.0.1:8080", "[::1]:8080", null, null, null, null],
            authorities.Select((authority) =>
            {
                return HostsAndOrigins.OwnAuthorityOf(authority, ["*"]);
            }));
        Assert.Null(HostsAndOrigins.OwnAuthorityOf("bead.test", null));

        // and so the rebound page is none of the server's own under *, though * took its host
        Assert.True(HostsAndOrigins.IsTakenHost("rebind.example:8080", ["*"]));
        Assert.False(HostsAndOrigins.IsTakenOrigin("http://rebind.example:8080", (HostsAndOrigins.OwnAuthorityOf("rebind.example:8080", ["*"]), [])));
    }

    // spec 15.12
    [Fact]
    public void IsListedOrigin_takes_an_Origin_that_origins_names_exactly_the_server_s_own_only_when_named_and_never_none()
    {
        Assert.True(HostsAndOrigins.IsListedOrigin("https://bead.example", Origins));
        Assert.False(HostsAndOrigins.IsListedOrigin("null", Origins));
        Assert.False(HostsAndOrigins.IsListedOrigin("https://Bead.Example", Origins));
        Assert.False(HostsAndOrigins.IsListedOrigin("https://bead.example:443", Origins));
        Assert.False(HostsAndOrigins.IsListedOrigin("Null", Origins));
        Assert.False(HostsAndOrigins.IsListedOrigin(null, Origins));
        Assert.False(HostsAndOrigins.IsListedOrigin(null, ["null"]));
        Assert.False(HostsAndOrigins.IsListedOrigin("http://bead.example", Origins));
        Assert.False(HostsAndOrigins.IsListedOrigin("https://bead.test", Origins));
        Assert.True(HostsAndOrigins.IsListedOrigin("https://bead.test", ["https://bead.test"]));
        Assert.False(HostsAndOrigins.IsListedOrigin(null, []));
        Assert.False(HostsAndOrigins.IsListedOrigin("null", []));

        // the server's own, taken by IsTakenOrigin, is listed only when named
        Assert.All(Own, (own) =>
        {
            Assert.False(HostsAndOrigins.IsListedOrigin(own.Origin, []), own.Origin);
            Assert.True(HostsAndOrigins.IsListedOrigin(own.Origin, [own.Origin]), own.Origin);
        });
    }

    [Fact]
    public void Folds_ASCII_alone_a_host_that_differs_past_ASCII_is_another()
    {
        // the Kelvin sign and a dotted capital I, which a fold past ASCII would take for a k and an
        // i; an i without its dot and an É, which it would take for an I and an é
        Assert.False(HostsAndOrigins.IsTakenHost("Key.test", ["key.test"]));
        Assert.False(HostsAndOrigins.IsTakenHost("İtem.test", ["item.test"]));
        Assert.False(HostsAndOrigins.IsTakenHost("bead.ıo", ["bead.io"]));
        Assert.False(HostsAndOrigins.IsTakenHost("bÉad.test", ["béad.test"]));
        Assert.True(HostsAndOrigins.IsTakenHost("BéAD.test", ["béad.test"]));
        Assert.True(HostsAndOrigins.IsTakenHost("LOCALHOST", []));
        Assert.False(HostsAndOrigins.IsTakenOrigin("http://key.test", ("Key.test", [])));
        Assert.False(HostsAndOrigins.IsTakenOrigin("http://item.test", ("İtem.test", [])));
        Assert.False(HostsAndOrigins.IsTakenOrigin("http://bead.io", ("BEAD.ıO", [])));
    }

    [Fact]
    public void Reads_an_absolute_form_target_s_scheme_in_lower_case_alone_cuts_nothing_at_a_hash_and_refuses_one_without_an_authority()
    {
        // ! Kestrel answers a scheme in any other case 400 before the transport runs, where the
        // TypeScript twin reads it in any case: the row "A target in absolute-form, its scheme's
        // case" of docs/support.md
        // a # in an authority is no host's
        foreach (var target in new[] { "http:///", "HTTP://127.0.0.1/", "http://#x/", "http://127.0.0.1#/bead", "ftp://127.0.0.1/" })
        {
            Assert.False(HostsAndOrigins.IsTakenTarget(target), target);
        }

        // * a target is read as it came, a # in it among it, which IsVisibleTarget refuses
        foreach (var (target, rest) in new[] { ("/bead#x", "/bead#x"), ("/bead?x=1#y?z", "/bead?x=1#y?z"), ("http://127.0.0.1/bead#x", "/bead#x"), ("/bead#", "/bead#"), ("http://bead.test?x", "/?x") })
        {
            Assert.Equal(rest, HostsAndOrigins.TargetRestOf(target));
        }

        Assert.Equal("127.0.0.1#", HostsAndOrigins.TargetAuthorityOf("http://127.0.0.1#/bead"));
        Assert.Equal("127.0.0.1", HostsAndOrigins.TargetAuthorityOf("http://127.0.0.1/bead?x=1"));

        // no target, the Host's authority in its place, and a bracket never closed kept whole
        Assert.Null(HostsAndOrigins.TargetAuthorityOf(null));
        Assert.True(HostsAndOrigins.IsTakenTarget(null));
        Assert.Equal(["127.0.0.1", "bead.test", "", null], [HostsAndOrigins.AuthorityOf([" bead.test "], "127.0.0.1"), HostsAndOrigins.AuthorityOf([" bead.test "], null), HostsAndOrigins.AuthorityOf([null], null), HostsAndOrigins.AuthorityOf([], null)]);
        Assert.Equal(["[::1", "[::1]", "bead.test"], [HostsAndOrigins.HostPartOf("[::1"), HostsAndOrigins.HostPartOf("[::1]:80"), HostsAndOrigins.HostPartOf("bead.test:80")]);
    }

}
