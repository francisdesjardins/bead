using System.Reflection;
using System.Text.Json;
using Bead.Tests;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;

namespace Bead.Transport.WebSockets.Tests;

/// <summary>
/// <see cref="WebSocketHandshake"/>: what a WebSocket server answers a request at its address, step
/// by step and in the order between the steps, as spec 15.2 states it, over requests no socket
/// carries.
/// </summary>
public sealed class WebSocketHandshakeTests
{
    [Fact]
    public void The_subprotocol_lists()
    {
        foreach (var name in Vectors.NamesOf("subprotocolLists"))
        {
            var entry = Vectors.Of("subprotocolLists", name.Data);
            Assert.Equal(entry.GetProperty("taken").GetBoolean(), WebSocketHandshake.IsOfferedList(ProtocolsOf(entry)));
        }

        Assert.True(WebSocketHandshake.IsOfferedList(null));
        string[] withNull = new string[1];
        Assert.False(WebSocketHandshake.IsOfferedList(withNull));
    }

    internal static string[] ProtocolsOf(JsonElement entry)
    {
        return [.. entry.GetProperty("protocols").EnumerateArray().Select((protocol) =>
        {
            return protocol.GetString() ?? throw new InvalidOperationException("a vector's subprotocol is a string");
        })];
    }

    // constants

    // RFC 6455 §1.3's handshake, at a host the server takes
    private static readonly string[] Handshake =
    [
        "Host: bead.test",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
    ];

    private static readonly WebSocketTransportServerOptions Options = new() { Hosts = ["bead.test"], Origins = ["https://bead.example"] };

    // what each request is answered: its status and its mark, a 101 and none when it upgrades
    private static readonly (int Status, string? Refusal, string Start, string[] Fields)[] Answers =
    [
        // taken: an Upgrade in any case, in a list, in two field lines; a Connection among other
        // tokens, in any case, in two field lines; no content; whitespace inside a list; a key of
        // lower-case base64; a list of subprotocols; an origin of its own or among those it takes
        (101, null, "GET / HTTP/1.1", []),
        (101, null, "GET /any/path?query HTTP/1.1", []),
        (101, null, "GET / HTTP/1.1", ["Upgrade: WebSocket"]),
        (101, null, "GET / HTTP/1.1", ["Upgrade: h2c, websocket"]),
        (101, null, "GET / HTTP/1.1", ["Upgrade: h2c", "Upgrade: websocket"]),
        (101, null, "GET / HTTP/1.1", ["Connection: keep-alive, upgrade"]),
        (101, null, "GET / HTTP/1.1", ["Connection: UPGRADE"]),
        (101, null, "GET / HTTP/1.1", ["Connection: keep-alive", "Connection: upgrade"]),
        (101, null, "GET / HTTP/1.1", ["Content-Length: 0"]),
        (101, null, "GET / HTTP/1.1", ["Content-Length: 00"]),
        (101, null, "GET / HTTP/1.1", ["Upgrade: h2c ,\twebsocket"]),
        (101, null, "GET / HTTP/1.1", ["Connection: keep-alive\t, upgrade"]),
        (101, null, "GET / HTTP/1.1", ["Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA=="]),
        (101, null, "GET / HTTP/1.1", ["Sec-WebSocket-Key: abcdefghijklmnopqrstuw=="]),
        (101, null, "GET / HTTP/1.1", ["Sec-WebSocket-Protocol: bead, chat"]),
        (101, null, "GET / HTTP/1.1", ["Sec-WebSocket-Protocol: bead", "Sec-WebSocket-Protocol: chat"]),
        (101, null, "GET / HTTP/1.1", ["Sec-WebSocket-Extensions: ;;;"]),
        (101, null, "GET / HTTP/1.1", ["Origin: http://bead.test"]),
        (101, null, "GET / HTTP/1.1", ["Origin: https://bead.example"]),
        (101, null, "GET / HTTP/1.1", ["Host: BEAD.TEST"]),

        // a host taken by its host alone, the port aside, and those every server takes
        (101, null, "GET / HTTP/1.1", ["Host: bead.test:8080"]),
        (101, null, "GET / HTTP/1.1", ["Host: localhost"]),
        (101, null, "GET / HTTP/1.1", ["Host: 127.0.0.1:8080"]),

        // an absolute-form target names the authority, the Host beside it ignored, as Kestrel ignores
        // its form (RFC 9112 §3.2.2), and the page of its own with it
        (101, null, "GET http://bead.test/ HTTP/1.1", ["Host: elsewhere.test"]),
        (101, null, "GET http://bead.test/ HTTP/1.1", ["Host: bad host"]),
        (101, null, "GET https://bead.test:8443/path?query HTTP/1.1", ["Origin: https://bead.test:8443"]),

        // 0: HTTP's own, unmarked, before the host is judged
        (400, null, "GET / HTTP/1.1", ["Host"]),
        (400, null, "GET / HTTP/1.1", ["Host: bead.test", "Host: elsewhere.test"]),
        (400, null, "GET / HTTP/1.1", ["Host: bad host"]),
        (400, null, "GET / HTTP/1.1", ["Host: bead.test:80x"]),
        (400, null, "GET / HTTP/1.1", ["Host: [::1%25eth0]"]),
        (400, null, "POST / HTTP/1.1", ["Host: elsewhere.test", "Host: bead.test"]),
        (400, null, "GET / HTTP/1.0", ["Host: bead.test", "Host: bead.test"]),
        (400, null, "GET / HTTP/1.1", ["Host: a%41.test"]),
        (400, null, "GET / HTTP/1.1", ["Host: a*b.test"]),
        (400, null, "GET / HTTP/1.1", ["Host: a;b=c"]),
        (400, null, "GET / HTTP/1.1", ["Host: [v1.bead]"]),
        (400, null, "GET / HTTP/1.1", ["Host: [abcd]"]),
        (400, null, "GET / HTTP/1.1", ["Host: [::1.2.3.04]"]),
        (400, null, "GET / HTTP/2", ["Host: [abcd]"]),
        (400, null, "GET http://[abcd]/ HTTP/1.1", []),
        (400, null, "GET / HTTP/1.1", ["Host: localhost:"]),
        (400, null, "GET / HTTP/1.1", ["Host: [::1]:"]),
        (400, null, "GET http://bead.test:/ HTTP/1.1", []),
        (400, null, "GET http://user@bead.test/ HTTP/1.1", []),
        (400, null, "GET http://a*b.test/ HTTP/1.1", []),
        (400, null, "GET http://bead.test/ HTTP/1.1", ["Host"]),
        (400, null, "POST http://bead.test/ HTTP/1.1", ["Host: bead.test", "Host: bead.test"]),

        // 1: a host not taken, whatever else the request holds; none, where HTTP asks none
        (403, WebSocketRefusals.Host, "GET / HTTP/1.1", ["Host: elsewhere.test"]),
        (403, WebSocketRefusals.Host, "GET / HTTP/1.0", ["Host"]),
        (403, WebSocketRefusals.Host, "GET / HTTP/1.1", ["Host: localhost.example"]),
        (403, WebSocketRefusals.Host, "GET http://elsewhere.test/ HTTP/1.1", []),
        (403, WebSocketRefusals.Host, "GET http://elsewhere.test/ HTTP/1.0", ["Host"]),
        (403, WebSocketRefusals.Host, "POST / HTTP/1.1", ["Host: elsewhere.test"]),
        (403, WebSocketRefusals.Host, "CONNECT elsewhere.test:80 HTTP/1.1", ["Host: elsewhere.test:80"]),
        (403, WebSocketRefusals.Host, "GET / HTTP/1.1", ["Host: elsewhere.test", "Upgrade", "Connection"]),
        (403, WebSocketRefusals.Host, "HEAD / HTTP/1.1", ["Host: elsewhere.test"]),
        (403, WebSocketRefusals.Host, "GET / HTTP/1.0", ["Host: elsewhere.test"]),
        (403, WebSocketRefusals.Host, "GET / HTTP/1.1", ["Host: elsewhere.test", "Sec-WebSocket-Version: 8"]),
        (403, WebSocketRefusals.Host, "GET / HTTP/1.1", ["Host: elsewhere.test", "Sec-WebSocket-Key: dGVzdA=="]),
        (403, WebSocketRefusals.Host, "GET / HTTP/1.1", ["Host: elsewhere.test", "Origin: https://elsewhere.test"]),

        // 2: a method but GET and HEAD, before the upgrade is read
        (405, WebSocketRefusals.Method, "POST / HTTP/1.1", []),
        (405, WebSocketRefusals.Method, "PUT / HTTP/1.1", []),
        (405, WebSocketRefusals.Method, "OPTIONS / HTTP/1.1", []),
        (405, WebSocketRefusals.Method, "DELETE / HTTP/1.1", ["Upgrade", "Connection"]),
        (405, WebSocketRefusals.Method, "CONNECT bead.test:80 HTTP/1.1", []),
        (405, WebSocketRefusals.Method, "POST / HTTP/1.1", ["Sec-WebSocket-Version: 8"]),
        (405, WebSocketRefusals.Method, "POST / HTTP/1.0", []),
        (405, WebSocketRefusals.Method, "get / HTTP/1.1", []),
        (405, WebSocketRefusals.Method, "TRACE / HTTP/1.1", []),

        // 3: no WebSocket asked, before the version is read
        (426, WebSocketRefusals.Upgrade, "GET / HTTP/1.1", ["Upgrade", "Connection", "Sec-WebSocket-Key", "Sec-WebSocket-Version"]),
        (426, WebSocketRefusals.Upgrade, "GET / HTTP/1.1", ["Upgrade"]),
        (426, WebSocketRefusals.Upgrade, "GET / HTTP/1.1", ["Upgrade: h2c"]),
        (426, WebSocketRefusals.Upgrade, "GET / HTTP/1.1", ["Upgrade: websocket/13"]),
        (426, WebSocketRefusals.Upgrade, "GET / HTTP/1.1", ["Upgrade: web socket"]),
        (426, WebSocketRefusals.Upgrade, "GET / HTTP/1.1", ["Connection"]),
        (426, WebSocketRefusals.Upgrade, "GET / HTTP/1.1", ["Connection: keep-alive"]),
        (426, WebSocketRefusals.Upgrade, "GET / HTTP/1.1", ["Connection: upgraded"]),
        (426, WebSocketRefusals.Upgrade, "GET / HTTP/1.1", ["Upgrade: h2c", "Sec-WebSocket-Version: 8"]),
        (426, WebSocketRefusals.Upgrade, "GET / HTTP/1.1", ["Upgrade", "Sec-WebSocket-Key: dGVzdA=="]),
        (426, WebSocketRefusals.Upgrade, "HEAD / HTTP/1.1", []),
        (426, WebSocketRefusals.Upgrade, "HEAD / HTTP/1.1", ["Sec-WebSocket-Version: 8"]),
        (426, WebSocketRefusals.Upgrade, "HEAD / HTTP/1.1", ["Upgrade", "Connection", "Sec-WebSocket-Key", "Sec-WebSocket-Version"]),
        (426, WebSocketRefusals.Upgrade, "GET / HTTP/1.0", []),
        (426, WebSocketRefusals.Upgrade, "GET / HTTP/1.0", ["Upgrade: websocket, h2c"]),
        (426, WebSocketRefusals.Upgrade, "GET http://bead.test/ HTTP/1.0", ["Host"]),

        // 4: a version but 13, or none, before the key and the origin are judged; two field lines
        (426, WebSocketRefusals.Version, "GET / HTTP/1.1", ["Sec-WebSocket-Version: 8"]),
        (426, WebSocketRefusals.Version, "GET / HTTP/1.1", ["Sec-WebSocket-Version: 14"]),
        (426, WebSocketRefusals.Version, "GET / HTTP/1.1", ["Sec-WebSocket-Version"]),
        (426, WebSocketRefusals.Version, "GET / HTTP/1.1", ["Sec-WebSocket-Version: "]),
        (426, WebSocketRefusals.Version, "GET / HTTP/1.1", ["Sec-WebSocket-Version: 013"]),
        (426, WebSocketRefusals.Version, "GET / HTTP/1.1", ["Sec-WebSocket-Version: 13, 8"]),
        (426, WebSocketRefusals.Version, "GET / HTTP/1.1", ["Sec-WebSocket-Version: 8, 13"]),
        (426, WebSocketRefusals.Version, "GET / HTTP/1.1", ["Sec-WebSocket-Version: 8", "Sec-WebSocket-Key: dGVzdA=="]),
        (426, WebSocketRefusals.Version, "GET / HTTP/1.1", ["Sec-WebSocket-Version: 8", "Origin: https://elsewhere.test"]),
        (426, WebSocketRefusals.Version, "GET / HTTP/1.1", ["Sec-WebSocket-Version: 8", "Content-Length: 5"]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Version: 13", "Sec-WebSocket-Version: 13"]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Version: 8", "Sec-WebSocket-Version: 13"]),

        // 5: the rest of version 13's form, before the origin is judged
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Key"]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Key: "]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Key: not a key at all!!!!!=="]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Key: dGVzdA=="]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ"]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZSE="]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAAA="]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Key: dGhlIHNhbXBs ZSBub25jZQ=="]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Protocol: a b"]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Protocol: bead, bead"]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Protocol: bead", "Sec-WebSocket-Protocol: bead"]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Protocol: bead/1"]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Protocol: bead,,chat"]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Protocol: bead,"]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Content-Length: 5"]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Transfer-Encoding: chunked"]),
        (400, WebSocketRefusals.Malformed, "GET / HTTP/1.1", ["Sec-WebSocket-Key: dGVzdA==", "Origin: https://elsewhere.test"]),

        // 6: an origin neither its own nor among those it takes, last
        (403, WebSocketRefusals.Origin, "GET / HTTP/1.1", ["Origin: https://elsewhere.test"]),
        (403, WebSocketRefusals.Origin, "GET / HTTP/1.1", ["Origin: http://bead.test:80"]),
        (403, WebSocketRefusals.Origin, "GET / HTTP/1.1", ["Origin: null"]),
        (403, WebSocketRefusals.Origin, "GET / HTTP/1.1", ["Origin: http://bead.test", "Origin: http://bead.test"]),
        (403, WebSocketRefusals.Origin, "GET http://bead.test/ HTTP/1.1", ["Host: elsewhere.test", "Origin: http://elsewhere.test"]),
    ];

    // helpers

    // RFC 6455 §1.3's handshake under the start line given: each field line given in place of those
    // of its name, which a name alone leaves out, each line one value of its field, as Kestrel keeps
    // a field's lines
    private static HttpRequest RequestOf(string start, string[] fields)
    {
        var parts = start.Split(' ');
        var request = new DefaultHttpContext().Request;
        var named = fields.Select(NameOf).ToHashSet(StringComparer.OrdinalIgnoreCase);

        request.Method = parts[0];
        request.Protocol = parts[2];
        request.HttpContext.Features.Get<IHttpRequestFeature>()!.RawTarget = parts[1];

        foreach (var line in Handshake.Where((line) =>
        {
            return !named.Contains(NameOf(line));
        }).Concat(fields.Where((field) =>
        {
            return field.Contains(':', StringComparison.Ordinal);
        })))
        {
            var colon = line.IndexOf(':', StringComparison.Ordinal);

            request.Headers.Append(line[..colon], line[(colon + 1)..].TrimStart(' '));
        }

        return request;
    }

    // a field line's name, or the name given alone
    private static string NameOf(string field)
    {
        var colon = field.IndexOf(':', StringComparison.Ordinal);

        return colon < 0 ? field : field[..colon];
    }

    // the status and the mark a request is answered with: 101 and none when it upgrades
    private static (int Status, string? Refusal) AnswerOf((string Start, string[] Fields) request, WebSocketTransportServerOptions options)
    {
        var refusal = WebSocketHandshake.RefusalOf(RequestOf(request.Start, request.Fields), options);

        return refusal is null ? (101, null) : (refusal.Status, refusal.Refusal);
    }

    // definition

    [Fact]
    public void Names_each_refusal_of_its_own_as_spec_15_6_marks_it()
    {
        var named = typeof(WebSocketRefusals)
            .GetFields(BindingFlags.Public | BindingFlags.Static)
            .ToDictionary((field) =>
            {
                return field.Name;
            }, (field) =>
            {
                return (string?)field.GetValue(null);
            });

        Assert.Equal(new Dictionary<string, string?>
        {
            ["Busy"] = "busy",
            ["Host"] = "host-refused",
            ["Malformed"] = "malformed",
            ["Method"] = "method-refused",
            ["Origin"] = "origin-refused",
            ["Upgrade"] = "upgrade-required",
            ["Version"] = "version-refused",
        }, named);
    }

    [Fact]
    public void Answers_each_request_by_the_first_step_that_applies_in_the_order_spec_15_2_states()
    {
        Assert.All(Answers, (answer) =>
        {
            var asked = $"{answer.Start} | {string.Join(" | ", answer.Fields)}";

            var (status, refusal) = AnswerOf((answer.Start, answer.Fields), Options);

            Assert.Equal((asked, answer.Status, answer.Refusal), (asked, status, refusal));
        });
    }

    [Fact]
    public void Refuses_first_unmarked_a_field_holding_a_control_character_but_a_tab_one_it_reads_holding_an_octet_past_ASCII_or_one_whose_value_starts_or_ends_with_a_space_or_a_tab_whatever_else_the_request_holds()
    {
        // in Origin, in a field it never reads, in its Host; from a host it does not take, under
        // another method, with no upgrade
        (string Start, string[] Fields)[] requests =
        [
            ("GET / HTTP/1.1", ["Origin: http://café.example"]),
            ("GET / HTTP/1.1", ["accept: café"]),
            ("GET / HTTP/1.1", ["X-Other: a\u0007b"]),
            ("GET / HTTP/1.1", ["X-Other: a\u007fb"]),
            ("GET / HTTP/1.1", ["Host: béad.test", "Origin: https://elsewhere.test"]),
            ("POST / HTTP/1.1", ["accept: café", "Upgrade"]),

            // padded, which HTTP/1.1's parser strips before any request reaches the transport
            ("GET / HTTP/1.1", ["Sec-WebSocket-Key:  dGhlIHNhbXBsZSBub25jZQ==\t"]),
            ("GET / HTTP/1.1", ["Sec-WebSocket-Version: \t13 "]),
        ];

        Assert.All(requests, (request) =>
        {
            Assert.Equal((400, (string?)null), AnswerOf(request, Options));
        });

        // a tab is taken, and the origin judged as any other
        Assert.Equal((403, WebSocketRefusals.Origin), AnswerOf(("GET / HTTP/1.1", ["Origin: http://a.example\tb"]), Options));
    }

    [Fact]
    public void Refuses_first_unmarked_a_target_holding_an_octet_other_than_visible_ASCII_or_a_path_whose_percent_decoding_holds_NUL_whatever_else_the_request_holds_over_HTTP_2_among_it_and_takes_one_percent_encoded()
    {
        // in its path or its query, in absolute-form; from a host it does not take, under another
        // method, with no upgrade, over HTTP/2
        (string Start, string[] Fields)[] requests =
        [
            ("GET /?a\u0001b HTTP/1.1", []),
            ("GET /\u007f HTTP/1.1", []),
            ("GET /a\tb HTTP/1.1", []),
            ("GET /é HTTP/1.1", []),
            ("GET /%00 HTTP/1.1", []),
            ("GET http://bead.test/a\u0001b HTTP/1.1", []),
            ("GET /\u0001 HTTP/1.1", ["Host: elsewhere.test"]),
            ("POST /\u0001 HTTP/1.1", ["Upgrade"]),
            ("GET /\u0001 HTTP/2", []),
        ];

        Assert.All(requests, (request) =>
        {
            Assert.Equal((400, (string?)null), AnswerOf(request, Options));
        });

        // what a target percent-encodes is no octet of it, NUL in a query among them
        Assert.Equal((101, (string?)null), AnswerOf(("GET /?a%01%00 HTTP/1.1", []), Options));
    }

    [Fact]
    public void Refuses_first_unmarked_a_Content_Length_other_than_one_line_of_digits_alone_in_a_request_with_no_Transfer_Encoding_whatever_else_the_request_holds()
    {
        // a word, a sign, a space, a list, one number twice in one line or in two, two numbers; from a
        // host it does not take, under another method, with no upgrade; an empty one the wire's cases
        // hold, a request no socket carries dropping an empty field
        (string Start, string[] Fields)[] requests =
        [
            ("GET / HTTP/1.1", ["Content-Length: abc"]),
            ("GET / HTTP/1.1", ["Content-Length: +0"]),
            ("GET / HTTP/1.1", ["Content-Length: -0"]),
            ("GET / HTTP/1.1", ["Content-Length: 0 0"]),
            ("GET / HTTP/1.1", ["Content-Length: 0, 0"]),
            ("GET / HTTP/1.1", ["Content-Length: 0, 1"]),
            ("GET / HTTP/1.1", ["Content-Length: 0", "Content-Length: 0"]),
            ("GET / HTTP/1.1", ["Content-Length: 0", "Content-Length: 00"]),
            ("GET / HTTP/1.1", ["Content-Length: 0", "Content-Length: 5"]),
            ("GET / HTTP/1.1", ["Host: elsewhere.test", "Content-Length: abc"]),
            ("POST / HTTP/1.1", ["Content-Length: abc", "Upgrade"]),
        ];

        Assert.All(requests, (request) =>
        {
            Assert.Equal((400, (string?)null), AnswerOf(request, Options));
        });

        // one line of digits alone is a length, read as the number it is
        Assert.Equal((101, (string?)null), AnswerOf(("GET / HTTP/1.1", ["Content-Length: 000"]), Options));
        Assert.Equal((400, WebSocketRefusals.Malformed), AnswerOf(("GET / HTTP/1.1", ["Content-Length: 7"]), Options));
    }

    // spec 15.2, 15.12; RFC 9110 §8.6
    [Fact]
    public void Refuses_first_unmarked_a_Content_Length_whose_number_passes_2_63_1_leading_zeros_read_by_value_whatever_else_the_request_holds()
    {
        // 2⁶³ in 19 digits and in 23, 19 nines, 2⁶⁴ − 1, 2⁶⁴, 23 nines; each alone, from a host it
        // does not take, and under another method with no upgrade
        string[] lengths =
        [
            "9223372036854775808",
            "00009223372036854775808",
            new string('9', 19),
            "18446744073709551615",
            "18446744073709551616",
            new string('9', 23),
        ];

        Assert.All(lengths, (length) =>
        {
            Assert.Equal((length, (400, (string?)null)), (length, AnswerOf(("GET / HTTP/1.1", [$"Content-Length: {length}"]), Options)));
            Assert.Equal((length, (400, (string?)null)), (length, AnswerOf(("GET / HTTP/1.1", ["Host: elsewhere.test", $"Content-Length: {length}"]), Options)));
            Assert.Equal((length, (400, (string?)null)), (length, AnswerOf(("POST / HTTP/1.1", [$"Content-Length: {length}", "Upgrade"]), Options)));
        });

        // 2⁶³ − 1, in 19 digits and in 23, is a length, the content it declares refused after the host
        Assert.Equal((400, WebSocketRefusals.Malformed), AnswerOf(("GET / HTTP/1.1", ["Content-Length: 9223372036854775807"]), Options));
        Assert.Equal((400, WebSocketRefusals.Malformed), AnswerOf(("GET / HTTP/1.1", ["Content-Length: 00009223372036854775807"]), Options));
        Assert.Equal((403, WebSocketRefusals.Host), AnswerOf(("GET / HTTP/1.1", ["Host: elsewhere.test", "Content-Length: 9223372036854775807"]), Options));

        // and 0 written forty times is no content
        Assert.Equal((101, (string?)null), AnswerOf(("GET / HTTP/1.1", [$"Content-Length: {new string('0', 40)}"]), Options));
    }

    [Fact]
    public void Refuses_first_unmarked_a_Content_Length_beside_a_Transfer_Encoding_in_either_order_whatever_either_holds_or_a_Transfer_Encoding_whose_final_coding_is_not_chunked_that_lists_anything_after_its_first_chunked_or_that_an_HTTP_1_0_request_carries_whatever_else_the_request_holds()
    {
        // the pair in either order, a Content-Length of no number among it, and over HTTP/1.x the
        // X-Content-Length Kestrel writes in its place, whoever wrote it; a final coding but chunked,
        // across two lines among it, or none; anything after the first chunked, an empty element
        // among it; HTTP/1.0's; from a host it does not take, under another method
        (string Start, string[] Fields)[] requests =
        [
            ("GET / HTTP/1.1", ["Transfer-Encoding: chunked", "Content-Length: 0"]),
            ("GET / HTTP/1.1", ["Content-Length: 0", "Transfer-Encoding: chunked"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: chunked", "Content-Length: abc"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: gzip, chunked", "Content-Length: 0"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: chunked", "X-Content-Length: 0"]),
            ("GET / HTTP/1.0", ["Transfer-Encoding: chunked", "X-Content-Length: 0"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: gzip"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: identity"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: chunked, gzip"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: chunked", "Transfer-Encoding: gzip"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: ,"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: chunked, chunked"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: chunked", "Transfer-Encoding: chunked"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: Chunked, CHUNKED"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: chunked, gzip, chunked"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: chunked, , chunked"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: chunked,"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: chunked ,  "]),
            ("GET / HTTP/1.0", ["Transfer-Encoding: chunked"]),
            ("GET / HTTP/1.1", ["Host: elsewhere.test", "Transfer-Encoding: chunked", "Content-Length: 0"]),
            ("GET / HTTP/1.1", ["Host: elsewhere.test", "Transfer-Encoding: gzip"]),
            ("GET / HTTP/1.1", ["Host: elsewhere.test", "Transfer-Encoding: chunked, chunked"]),
            ("GET / HTTP/1.0", ["Host: elsewhere.test", "Transfer-Encoding: chunked"]),
            ("POST / HTTP/1.1", ["Transfer-Encoding: gzip", "Upgrade"]),
        ];

        Assert.All(requests, (request) =>
        {
            Assert.Equal((400, (string?)null), AnswerOf(request, Options));
        });

        // chunked as the one coding, in any case, an empty element before it ignored, is content, at
        // step 6
        (string Start, string[] Fields)[] content =
        [
            ("GET / HTTP/1.1", ["Transfer-Encoding: Chunked"]),
            ("GET / HTTP/1.1", ["Transfer-Encoding: , chunked"]),
        ];

        Assert.All(content, (request) =>
        {
            Assert.Equal((400, WebSocketRefusals.Malformed), AnswerOf(request, Options));
        });

        // an X-Content-Length with no Transfer-Encoding is a field like any other
        Assert.Equal((101, (string?)null), AnswerOf(("GET / HTTP/1.1", ["X-Content-Length: 5"]), Options));
    }

    // spec 15.2, 15.12; RFC 9112 §6.1
    [Fact]
    public void Refuses_first_unmarked_a_Transfer_Encoding_that_lists_a_coding_before_its_chunked_in_one_line_or_two_whatever_else_the_request_holds_and_takes_an_empty_element_before_it()
    {
        // a coding before chunked, an empty element among it, in one line or two
        string[][] codings = [["gzip, chunked"], ["x-unknown, chunked"], ["gzip, , chunked"], ["gzip", "chunked"]];

        // each as it is, from a host it does not take and under another method
        Assert.All(codings, (lines) =>
        {
            var fields = lines.Select((line) =>
            {
                return $"Transfer-Encoding: {line}";
            }).ToArray();

            Assert.Equal((400, (string?)null), AnswerOf(("GET / HTTP/1.1", fields), Options));
            Assert.Equal((400, (string?)null), AnswerOf(("GET / HTTP/1.1", ["Host: elsewhere.test", .. fields]), Options));
            Assert.Equal((400, (string?)null), AnswerOf(("POST / HTTP/1.1", [.. fields, "Upgrade"]), Options));
        });

        // an empty element before chunked is no coding: the content it frames is malformed, after its
        // host
        Assert.Equal((400, WebSocketRefusals.Malformed), AnswerOf(("GET / HTTP/1.1", ["Transfer-Encoding: , chunked"]), Options));
        Assert.Equal((403, WebSocketRefusals.Host), AnswerOf(("GET / HTTP/1.1", ["Host: elsewhere.test", "Transfer-Encoding: , chunked"]), Options));
    }

    [Fact]
    public void Tells_a_request_s_authority_its_port_included_and_its_Origin_its_lines_joined_by_a_comma_and_a_space_as_the_judgement_reads_them_or_none()
    {
        // an empty Host the wire's cases hold, a request no socket carries dropping an empty field
        (string Start, string[] Fields)[] requests =
        [
            ("GET / HTTP/1.1", ["Origin: http://rebind.example:8080", "Origin: null"]),
            ("GET / HTTP/1.1", ["Host: rebind.example:8080"]),
            ("GET http://elsewhere.test:81/ HTTP/1.1", []),
            ("GET / HTTP/1.0", ["Host"]),
            ("GET / HTTP/1.1", ["Host"]),
        ];
        (string?, string?)[] told =
        [
            ("bead.test", "http://rebind.example:8080, null"),
            ("rebind.example:8080", null),
            ("elsewhere.test:81", null),
            (null, null),

            // what HTTP refuses of its own, which nothing tells
            (null, null),
        ];

        Assert.Equal(told, requests.Select((request) =>
        {
            return WebSocketHandshake.ToldOf(RequestOf(request.Start, request.Fields));
        }));
    }

    // spec 15.12
    [Fact]
    public void Takes_whatever_its_hosts_the_hosts_every_server_takes_and_any_page_of_its_own_by_a_host_it_takes_by_name_and_refuses_403_any_other_host_an_empty_one_and_none_before_its_method_and_its_upgrade()
    {
        WebSocketTransportServerOptions[] every = [new(), new() { Hosts = [] }, new() { Hosts = ["bead.test"] }];

        Assert.All(every, (options) =>
        {
            // those every server takes, on any port, and a page of its own on them
            Assert.Equal((101, null), AnswerOf(("GET / HTTP/1.1", ["Host: localhost:8080"]), options));
            Assert.Equal((101, null), AnswerOf(("GET / HTTP/1.1", ["Host: A.LocalHost"]), options));
            Assert.Equal((101, null), AnswerOf(("GET / HTTP/1.1", ["Host: 127.0.0.1:8080"]), options));
            Assert.Equal((101, null), AnswerOf(("GET / HTTP/1.1", ["Host: [::1]"]), options));
            Assert.Equal((101, null), AnswerOf(("GET / HTTP/1.1", ["Host: localhost:8080", "Origin: http://localhost:8080"]), options));
            Assert.Equal((403, WebSocketRefusals.Origin), AnswerOf(("GET / HTTP/1.1", ["Host: localhost:8080", "Origin: https://bead.example"]), options));

            // any other, an empty one and none, whatever the method and the upgrade, HTTP/2's among them;
            // an empty Host the wire's cases hold, a request no socket carries dropping an empty field
            Assert.Equal((403, WebSocketRefusals.Host), AnswerOf(("GET / HTTP/1.1", ["Host: elsewhere.test", "Origin: http://elsewhere.test"]), options));
            Assert.Equal((403, WebSocketRefusals.Host), AnswerOf(("POST / HTTP/1.1", ["Host: elsewhere.test", "Upgrade", "Connection"]), options));
            Assert.Equal((403, WebSocketRefusals.Host), AnswerOf(("GET / HTTP/1.1", ["Host: localhost."]), options));
            Assert.Equal((403, WebSocketRefusals.Host), AnswerOf(("GET / HTTP/1.0", ["Host"]), options));
            Assert.Equal((403, WebSocketRefusals.Host), AnswerOf(("POST / HTTP/2", ["Host"]), options));

            // never a Host HTTP refuses
            Assert.Equal((400, null), AnswerOf(("GET / HTTP/1.1", ["Host"]), options));
            Assert.Equal((400, null), AnswerOf(("GET / HTTP/1.1", ["Host: [::1"]), options));
            Assert.Equal((400, null), AnswerOf(("GET / HTTP/1.1", ["Host: :8080"]), options));
            foreach (var (start, fields, status, refusal) in new (string, string[], int, string?)[]
            {
                ("GET / HTTP/1.1", ["Host: localhost"], 101, null),
                ("GET / HTTP/1.1", ["Host: a.localhost:8080", "Origin: http://a.localhost:8080"], 101, null),
                ("GET / HTTP/1.1", ["Host: 127.0.0.1:8080", "Origin: https://127.0.0.1:8080"], 101, null),
                ("GET http://127.0.0.1:8080/ HTTP/1.1", ["Origin: http://127.0.0.1:8080"], 101, null),
                ("GET http://localhost/ HTTP/1.1", ["Host: bad host"], 101, null),
                ("GET / HTTP/1.1", ["Host: rebind.example:8080", "Origin: http://rebind.example:8080"], 403, WebSocketRefusals.Host),
                ("POST / HTTP/1.1", ["Host: rebind.example"], 403, WebSocketRefusals.Host),
                ("GET / HTTP/1.1", ["Host: rebind.example", "Upgrade"], 403, WebSocketRefusals.Host),
                ("GET http://rebind.example/ HTTP/1.1", ["Host: 127.0.0.1"], 403, WebSocketRefusals.Host),
                ("GET / HTTP/1.1", ["Host: a*b.test"], 400, null),
                ("GET http://a%41.test/ HTTP/1.1", [], 400, null),
                ("GET http:/// HTTP/1.1", [], 400, null),
                ("GET HTTP://127.0.0.1/ HTTP/1.1", [], 400, null),
                ("GET ftp://127.0.0.1/ HTTP/1.1", [], 400, null),
                ("GET http://localhost:/ HTTP/1.1", [], 400, null),
                ("GET http://user@localhost/ HTTP/1.1", [], 400, null),
                ("GET http://127.0.0.1/ HTTP/1.0", ["Host"], 426, WebSocketRefusals.Upgrade),
                ("GET http://rebind.example/ HTTP/1.0", ["Host"], 403, WebSocketRefusals.Host),

                // a target that holds a # anywhere, or a character a browser always encodes where it
                // stands, is an invalid request-line, whatever its host
                ("GET /#x HTTP/1.1", ["Host: localhost"], 400, null),
                ("GET /#<\" HTTP/1.1", ["Host: localhost"], 400, null),
                ("GET /?a#b HTTP/1.1", ["Host: elsewhere.test"], 400, null),
                ("GET http://127.0.0.1/#{} HTTP/1.1", [], 400, null),
                ("GET /?a%23b HTTP/1.1", ["Host: localhost"], 101, null),
                ("GET /< HTTP/1.1", ["Host: localhost"], 400, null),
                ("GET /?a\"b HTTP/1.1", ["Host: elsewhere.test"], 400, null),
            })
            {
                var actual = AnswerOf((start, fields), options);
                Assert.True((status, refusal) == actual, $"{start}: expected ({status}, {refusal ?? "unmarked"}), actual ({actual.Status}, {actual.Refusal ?? "unmarked"})");
            }
        });

        // * takes every host, an empty one and none, and judges the rest as it would; a page of its
        // own by a host every server takes, and none by a host * alone takes: the page that rebinds
        // its name
        var any = new WebSocketTransportServerOptions { Hosts = ["*"] };

        Assert.Equal((101, null), AnswerOf(("GET / HTTP/1.1", ["Host: rebind.example:8080"]), any));
        Assert.Equal((101, null), AnswerOf(("GET / HTTP/1.1", ["Host: a.localhost:8080", "Origin: http://a.localhost:8080"]), any));
        Assert.Equal((403, WebSocketRefusals.Origin), AnswerOf(("GET / HTTP/1.1", ["Host: rebind.example:8080", "Origin: http://rebind.example:8080"]), any));
        Assert.Equal((403, WebSocketRefusals.Origin), AnswerOf(("GET / HTTP/1.1", ["Host: xn---bad-cpa.test", "Origin: http://xn---bad-cpa.test"]), any));
        Assert.Equal((400, null), AnswerOf(("GET / HTTP/1.1", ["Host: :8080"]), any));
        Assert.Equal((403, WebSocketRefusals.Origin), AnswerOf(("GET / HTTP/1.1", ["Host: elsewhere.test", "Origin: https://bead.example"]), any));
        Assert.Equal((426, WebSocketRefusals.Upgrade), AnswerOf(("GET / HTTP/1.0", ["Host"]), any));
        Assert.Equal((405, WebSocketRefusals.Method), AnswerOf(("POST / HTTP/2", ["Host"]), any));
        Assert.Equal((400, null), AnswerOf(("GET / HTTP/1.1", ["Host"]), any));
        Assert.Equal((400, null), AnswerOf(("POST / HTTP/1.1", ["Host: [::1"]), any));
    }

    [Fact]
    public void Gives_each_refusal_its_fields_never_stored_nor_sniffed_its_connection_closed_a_426_naming_websocket_and_upgrade()
    {
        // the fields of a refusal by its status and its mark, each in name order
        static string FieldsOf((string Start, string[] Fields) request)
        {
            var refusal = WebSocketHandshake.RefusalOf(RequestOf(request.Start, request.Fields), Options);

            Assert.NotNull(refusal);

            return string.Join("; ", refusal.Fields.OrderBy((field) =>
            {
                return field.Key;
            }, StringComparer.Ordinal).Select((field) =>
            {
                return $"{field.Key}: {field.Value}";
            }));
        }

        const string Refused = "cache-control: no-store; connection: close; x-content-type-options: nosniff";

        Assert.Equal("connection: close", FieldsOf(("GET / HTTP/1.1", ["Host"])));
        Assert.Equal(Refused, FieldsOf(("GET / HTTP/1.1", ["Host: elsewhere.test"])));
        Assert.Equal($"allow: GET, HEAD; {Refused}", FieldsOf(("POST / HTTP/1.1", [])));
        Assert.Equal(
            "cache-control: no-store; connection: upgrade, close; upgrade: websocket; x-content-type-options: nosniff",
            FieldsOf(("HEAD / HTTP/1.1", [])));
        Assert.Equal(
            "cache-control: no-store; connection: upgrade, close; sec-websocket-version: 13; upgrade: websocket; x-content-type-options: nosniff",
            FieldsOf(("GET / HTTP/1.1", ["Sec-WebSocket-Version: 8"])));
        Assert.Equal(Refused, FieldsOf(("GET / HTTP/1.1", ["Sec-WebSocket-Key: dGVzdA=="])));
        Assert.Equal(Refused, FieldsOf(("GET / HTTP/1.1", ["Origin: https://elsewhere.test"])));
        Assert.Equal(
            (400, WebSocketRefusals.Malformed, Refused),
            (WebSocketHandshake.Malformed.Status, WebSocketHandshake.Malformed.Refusal, FieldsOf(("GET / HTTP/1.1", ["Content-Length: 5"]))));
        Assert.Equal(
            ("host-refused", "malformed", "method-refused", "origin-refused", "upgrade-required", "version-refused"),
            (WebSocketRefusals.Host, WebSocketRefusals.Malformed, WebSocketRefusals.Method, WebSocketRefusals.Origin, WebSocketRefusals.Upgrade, WebSocketRefusals.Version));
    }
}
