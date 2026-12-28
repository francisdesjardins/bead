using System.Buffers.Text;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Bead.Tests;

/// <summary>
/// <see cref="JwtVerifier"/>: every vector of <c>jwtVerdicts</c>, then what throws, which no vector
/// holds.
/// </summary>
public sealed class JwtVerifierTests
{
    [Fact]
    public void Prints_a_verification_key_s_issuer_and_algorithm_without_its_key_material()
    {
        var key = new JwtKey
        {
            Issuer = "https://issuer.example",
            Algorithm = JwtAlgorithm.Hs256,
            Jwk = JsonSerializer.SerializeToElement(new { kty = "oct", k = "private-key-material", kid = "private-key-id" }),
        };

        Assert.Equal("JwtKey { Issuer = https://issuer.example, Algorithm = Hs256 }", key.ToString());
    }

    [Fact]
    public void Reads_each_access_token_s_claims_of_spec_vectors_json()
    {
        foreach (var name in Vectors.NamesOf("accessTokenClaims"))
        {
            var entry = Vectors.Of("accessTokenClaims", name);
            var claims = entry.GetProperty("claims");
            var audiences = entry.TryGetProperty("audiences", out var names)
                ? names.EnumerateArray().Select((audience) =>
                {
                    return audience.GetString() ?? "";
                }).ToArray()
                : [];

            if (entry.TryGetProperty("fails", out _))
            {
                Assert.Throws<InvalidOperationException>(() =>
                {
                    Authentication.Read(claims, audiences);
                });
            }
            else if (entry.TryGetProperty("refused", out _))
            {
                Assert.Null(Authentication.Read(claims, audiences));
            }
            else
            {
                var expected = entry.GetProperty("identifier");
                var identifier = new SessionIdentifier
                {
                    Issuer = expected.GetProperty("issuer").GetString(),
                    Sid = expected.TryGetProperty("sid", out var sid) ? sid.GetString() : null,
                    Sub = expected.TryGetProperty("sub", out var sub) ? sub.GetString() : null,
                };

                Assert.Equal((identifier, entry.GetProperty("end").GetInt64()), Authentication.Read(claims, audiences));
            }
        }
    }

    // constants

    // a vector that holds, whose HS256 key signs the tokens these tests write
    private const string Holding = "sub alone, named by sub";

    // the header these tests sign under, as its JSON text
    private const string Header = """{"alg":"HS256","typ":"at+jwt"}""";

    // 32 zero bytes, and 31, in base64url
    private static readonly string Bytes32 = new('A', 43);
    private static readonly string Bytes31 = new('A', 42);

    // keys not shaped for their algorithm, each by its JWK's JSON
    private static readonly Dictionary<string, (JwtAlgorithm Algorithm, string Jwk)> Unshaped = new()
    {
        ["an ES256 key whose kty is oct"] = (JwtAlgorithm.Es256, $$"""{"k":"{{Bytes32}}","kty":"oct"}"""),
        ["an ES256 key on P-384"] = (JwtAlgorithm.Es256, $$"""{"crv":"P-384","kty":"EC","x":"{{Bytes32}}","y":"{{Bytes32}}"}"""),
        ["an ES256 key whose x is 31 bytes"] =
            (JwtAlgorithm.Es256, $$"""{"crv":"P-256","kty":"EC","x":"{{Bytes31}}","y":"{{Bytes32}}"}"""),
        ["an ES256 key whose y is no base64url"] =
            (JwtAlgorithm.Es256, $$"""{"crv":"P-256","kty":"EC","x":"{{Bytes32}}","y":"y="}"""),
        ["an HS256 key whose kty is EC"] = (JwtAlgorithm.Hs256, $$"""{"crv":"P-256","kty":"EC","x":"{{Bytes32}}","y":"{{Bytes32}}"}"""),
        ["an HS256 key of 31 bytes"] = (JwtAlgorithm.Hs256, $$"""{"k":"{{Bytes31}}","kty":"oct"}"""),
        ["an HS256 key with no k"] = (JwtAlgorithm.Hs256, """{"kty":"oct"}"""),
        ["a key whose kid is a number"] = (JwtAlgorithm.Hs256, $$"""{"k":"{{Bytes32}}","kid":7,"kty":"oct"}"""),
        ["a key of an algorithm neither ES256 nor HS256"] = ((JwtAlgorithm)2, $$"""{"k":"{{Bytes32}}","kty":"oct"}"""),
        ["a JWK that is not an object"] = (JwtAlgorithm.Hs256, "[]"),
    };

    // helpers

    private static JsonElement ElementOf(string json)
    {
        using var document = JsonDocument.Parse(json);

        return document.RootElement.Clone();
    }

    private static List<JwtKey> KeysOf(JsonElement vector)
    {
        return vector.GetProperty("keys")
            .EnumerateArray()
            .Select((key) =>
            {
                return new JwtKey
                {
                    Issuer = key.GetProperty("issuer").GetString()!,
                    Algorithm = Enum.Parse<JwtAlgorithm>(key.GetProperty("algorithm").GetString()!, ignoreCase: true),
                    Jwk = key.GetProperty("jwk"),
                };
            })
            .ToList();
    }

    // the wall clock's reading an RFC 3339 instant gives, in milliseconds since the epoch
    private static long MillisecondsOf(JsonElement vector)
    {
        var instant = DateTimeOffset.Parse(
            vector.GetProperty("now").GetString()!,
            CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal);

        return instant.ToUnixTimeMilliseconds();
    }

    // the audience a vector gives, or its set, an array
    private static List<string> AudiencesOf(JsonElement vector)
    {
        var audience = vector.GetProperty("audience");

        return audience.ValueKind == JsonValueKind.Array
            ? [.. audience.EnumerateArray().Select((name) =>
            {
                return name.GetString()!;
            })]
            : [audience.GetString()!];
    }

    private static VerifyJwtProps PropsOf(JsonElement vector)
    {
        return new VerifyJwtProps
        {
            Keys = KeysOf(vector),
            Audiences = AudiencesOf(vector),
            Now = () =>
            {
                return MillisecondsOf(vector);
            },
        };
    }

    // a token of header and claims, JSON texts as they are written, under the published HS256 key
    // the vectors give its issuer: a text can hold what a JSON writer never writes, 1e400
    private static string SignedText(string header, string claims)
    {
        var key = KeysOf(Vectors.Of("jwtVerdicts", Holding))[0];
        var part = (string json) =>
        {
            return Base64Url.EncodeToString(Encoding.UTF8.GetBytes(json));
        };
        var signingInput = $"{part(header)}.{part(claims)}";
        var secret = Base64Url.DecodeFromChars(key.Jwk.GetProperty("k").GetString()!);

        return $"{signingInput}.{Base64Url.EncodeToString(HMACSHA256.HashData(secret, Encoding.ASCII.GetBytes(signingInput)))}";
    }

    // a token of claims under the published HS256 key the vectors give its issuer
    private static string Signed(JsonObject claims)
    {
        return SignedText(Header, claims.ToJsonString());
    }

    // definition

    [Fact]
    public void Refuses_a_key_not_shaped_for_its_algorithm_naming_its_issuer()
    {
        var key = new JwtKey
        {
            Algorithm = JwtAlgorithm.Hs256,
            Issuer = "https://issuer.example",
            Jwk = JsonSerializer.SerializeToElement(new { kty = "oct", k = Base64Url.EncodeToString(Enumerable.Repeat((byte)7, 32).ToArray()) }),
        };

        JwtVerifier.AssertJwtKey(([key], []));
        var refused = Assert.Throws<ArgumentException>(() =>
        {
            JwtVerifier.AssertJwtKey(([key with { Jwk = ElementOf("""{"kty":"EC"}""") }], []));
        });

        Assert.Contains("https://issuer.example", refused.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Reads_a_token_s_header_and_claims_verifying_nothing_and_none_of_what_is_no_token()
    {
        const string HeaderText = """{"alg":"HS256","kid":"k1"}""";
        const string ClaimsText = """{"iss":"https://issuer.example","aud":["a","b"]}""";
        var token = $"{Base64Url.EncodeToString(Encoding.UTF8.GetBytes(HeaderText))}.{Base64Url.EncodeToString(Encoding.UTF8.GetBytes(ClaimsText))}.{Base64Url.EncodeToString("signature"u8)}";
        var read = JwtVerifier.ReadUnverified(token);

        Assert.NotNull(read);
        Assert.True(JsonElement.DeepEquals(ElementOf(HeaderText), read.Value.Header));
        Assert.True(JsonElement.DeepEquals(ElementOf(ClaimsText), read.Value.Claims));
        Assert.True(JwtVerifier.NamesAudience(read.Value.Claims, ["a"]));
        Assert.True(JwtVerifier.NamesAudience(read.Value.Claims, ["b"]));
        Assert.True(JwtVerifier.NamesAudience(ElementOf("""{"aud":"a"}"""), ["a"]));
        Assert.False(JwtVerifier.NamesAudience(ElementOf("{}"), ["a"]));

        foreach (var refused in new[] { "", "a.b", "a.b.c.d", "!.!.!" })
        {
            Assert.Null(JwtVerifier.ReadUnverified(refused));
        }
    }

    // spec 13.8
    [Fact]
    public async Task Takes_a_JWT_that_names_any_of_its_side_s_audiences_and_an_empty_list_as_none()
    {
        var vector = Vectors.Of("jwtVerdicts", "aud an array naming one of a set of audiences");
        var token = vector.GetProperty("token").GetString()!;
        var props = PropsOf(vector);

        Assert.True((await JwtVerifier.VerifyJwt(token, props)).Holds);
        Assert.Equal(JwtRefusal.Aud, (await JwtVerifier.VerifyJwt(token, props with { Audiences = ["https://bead.example"] })).Reason);
        Assert.Equal(JwtRefusal.Aud, (await JwtVerifier.VerifyJwt(token, props with { Audiences = [] })).Reason);
    }

    [Fact]
    public async Task Refuses_what_is_no_token_before_any_key_is_tried()
    {
        var reads = 0;
        var verdict = await JwtVerifier.VerifyJwt("not a token", new VerifyJwtProps
        {
            Keys = [],
            Audiences = [],
            Now = () =>
            {
                reads += 1;

                return 0;
            },
        });

        Assert.Equal(JwtRefusal.Token, verdict.Reason);
        Assert.False(verdict.Holds);
        Assert.Equal("Signature", JwtRefusal.Signature.ToString());
        Assert.Equal(0, reads);
    }

    /// <summary>The names of every vector of the <c>jwtVerdicts</c> group.</summary>
    public static TheoryData<string> JwtVerdicts { get; } = Vectors.NamesOf("jwtVerdicts");

    /// <summary>The names of the keys a verifier refuses for their shape.</summary>
    public static TheoryData<string> UnshapedNames { get; } = new(Unshaped.Keys);

    [Theory]
    [MemberData(nameof(JwtVerdicts))]
    public async Task Gives_each_JWT_its_verdict(string name)
    {
        var vector = Vectors.Of("jwtVerdicts", name);
        var expected = vector.GetProperty("verdict");
        var verdict = await JwtVerifier.VerifyJwt(vector.GetProperty("token").GetString()!, PropsOf(vector));

        Assert.Equal(expected.GetProperty("holds").GetBoolean(), verdict.Holds);

        if (!verdict.Holds)
        {
            Assert.Equal(Enum.Parse<JwtRefusal>(expected.GetProperty("reason").GetString()!, ignoreCase: true), verdict.Reason);

            return;
        }

        var identifier = expected.GetProperty("identifier");
        var named = (string claim) =>
        {
            return identifier.TryGetProperty(claim, out var value) ? value.GetString() : null;
        };

        Assert.Equal(
            new JwtSessionIdentifier { Issuer = identifier.GetProperty("issuer").GetString()!, Sid = named("sid"), Sub = named("sub") },
            verdict.Identifier);
        Assert.True(JsonElement.DeepEquals(expected.GetProperty("claims"), verdict.Claims), verdict.Claims.GetRawText());
        Assert.Equal(expected.GetProperty("end").GetInt64(), verdict.End);
    }

    [Fact]
    public async Task Throws_for_a_key_without_a_string_issuer_before_reading_the_clock()
    {
        var vector = Vectors.Of("jwtVerdicts", Holding);
        var token = vector.GetProperty("token").GetString()!;
        var keys = KeysOf(vector);
        var key = keys[0] with { Issuer = null! };
        var reads = 0;
        var props = PropsOf(vector) with
        {
            Keys = [.. keys, key],
            Now = () =>
            {
                reads += 1;

                return MillisecondsOf(vector);
            },
        };

        foreach (var presented in new[] { "", token })
        {
            await Assert.ThrowsAsync<ArgumentException>(async () =>
            {
                await JwtVerifier.VerifyJwt(presented, props);
            });
            Assert.Equal(0, reads);
        }

        Assert.True((await JwtVerifier.VerifyJwt(token, props with { Keys = keys })).Holds);
        Assert.Equal(1, reads);
    }

    [Fact]
    public async Task Refuses_an_HS256_signature_of_the_wrong_byte_length_before_reading_the_clock()
    {
        var vector = Vectors.Of("jwtVerdicts", Holding);
        var token = vector.GetProperty("token").GetString()!;
        var parts = token.Split('.');
        var signature = Base64Url.DecodeFromChars(parts[2]);
        var reads = 0;
        var props = PropsOf(vector) with
        {
            Now = () =>
            {
                reads += 1;

                return MillisecondsOf(vector);
            },
        };

        Assert.Equal(32, signature.Length);

        foreach (var length in new[] { 31, 33 })
        {
            var bytes = new byte[length];

            signature.AsSpan(0, Math.Min(length, signature.Length)).CopyTo(bytes);

            var malformed = $"{parts[0]}.{parts[1]}.{Base64Url.EncodeToString(bytes)}";
            var refused = await JwtVerifier.VerifyJwt(malformed, props);

            Assert.False(refused.Holds);
            Assert.Equal(JwtRefusal.Signature, refused.Reason);
            Assert.Equal(0, reads);
        }

        Assert.True((await JwtVerifier.VerifyJwt(token, props)).Holds);
        Assert.Equal(1, reads);
    }

    [Fact]
    public void Reads_unverified_JWTs_only_when_all_three_parts_decode()
    {
        var parts = Vectors.Of("jwtVerdicts", Holding).GetProperty("token").GetString()!.Split('.');
        var header = parts[0];
        var claims = parts[1];
        var encode = (string text) =>
        {
            return Base64Url.EncodeToString(Encoding.UTF8.GetBytes(text));
        };

        foreach (var token in new[]
        {
            "",
            "a.b",
            $"{header}.{claims}.AA.extra",
            $"{encode("[]")}.{claims}.AA",
            $"{encode("no JSON")}.{claims}.AA",
            $"{header}.{encode("[]")}.AA",
            $"{header}.{encode("no JSON")}.AA",
            $"{header}.{claims}.*",
        })
        {
            Assert.Null(JwtVerifier.ReadUnverified(token));
        }

        // * a one-byte signature is readable here: only the verifier judges its signature.
        var read = JwtVerifier.ReadUnverified($"{header}.{claims}.AA");

        Assert.NotNull(read);
        Assert.True(JsonElement.DeepEquals(ElementOf(Encoding.UTF8.GetString(Base64Url.DecodeFromChars(header))), read.Value.Header));
        Assert.True(JsonElement.DeepEquals(ElementOf(Encoding.UTF8.GetString(Base64Url.DecodeFromChars(claims))), read.Value.Claims));
    }

    [Fact]
    public async Task Gives_the_claims_set_of_a_token_that_holds_whole_past_its_document()
    {
        var vector = Vectors.Of("jwtVerdicts", Holding);
        var token = vector.GetProperty("token").GetString()!;
        var claims = JsonNode.Parse(Base64Url.DecodeFromChars(token.Split('.')[1]))!.AsObject();

        claims["realm"] = new JsonObject { ["roles"] = new JsonArray("reader") };

        var verdict = await JwtVerifier.VerifyJwt(Signed(claims), PropsOf(vector));

        Assert.True(verdict.Holds, $"the token does not hold: {verdict.Reason}");
        Assert.True(JsonElement.DeepEquals(ElementOf(claims.ToJsonString()), verdict.Claims), verdict.Claims.GetRawText());
        Assert.Equal("reader", verdict.Claims.GetProperty("realm").GetProperty("roles")[0].GetString());
    }

    // RFC 8259 §8.2: a `JsonElement` keeps a surrogate alone as its JSON text wrote it, where the
    // TypeScript side keeps its string of one unit and the Rust side, whose `String` holds none, reads
    // null; a row of docs/support.md
    [Fact]
    public async Task Keeps_a_claim_holding_a_surrogate_alone_as_its_JsonElement_and_refuses_at_sub_a_token_whose_sub_holds_one()
    {
        var vector = Vectors.Of("jwtVerdicts", Holding);
        var token = vector.GetProperty("token").GetString()!;
        var claims = Encoding.UTF8.GetString(Base64Url.DecodeFromChars(token.Split('.')[1]));
        var alone = SignedText(Header, $"{claims[..^1]},\"name\":\"\\ud800\"}}");

        var verdict = await JwtVerifier.VerifyJwt(alone, PropsOf(vector));
        var name = verdict.Claims.GetProperty("name");

        Assert.True(verdict.Holds, $"the token does not hold: {verdict.Reason}");
        Assert.Equal((JsonValueKind.String, "\"\\ud800\""), (name.ValueKind, name.GetRawText()));

        // its subject a surrogate alone
        Assert.Contains("\"sub\":\"bob\"", claims, StringComparison.Ordinal);

        var unnamed = await JwtVerifier.VerifyJwt(SignedText(Header, claims.Replace("\"sub\":\"bob\"", "\"sub\":\"\\ud800\"", StringComparison.Ordinal)), PropsOf(vector));

        Assert.Equal<(bool, JwtRefusal?)>((false, JwtRefusal.Sub), (unnamed.Holds, unnamed.Reason));
    }

    [Fact]
    public async Task Reads_a_token_s_parts_as_section_17_5_bounds_a_payload_no_number_past_the_largest_double_nested_64_deep_at_most()
    {
        var vector = Vectors.Of("jwtVerdicts", Holding);
        var token = vector.GetProperty("token").GetString()!;
        var claims = Encoding.UTF8.GetString(Base64Url.DecodeFromChars(token.Split('.')[1]));
        var exp = $"\"exp\":{ElementOf(claims).GetProperty("exp").GetRawText()}";

        // a member added to a JSON object's text, its value written as it is
        var beside = (string text, string member) =>
        {
            return $"{text[..^1]},{member}}}";
        };

        // arrays nested levels deep, below the object that holds them
        var nested = (int levels) =>
        {
            return new string('[', levels) + new string(']', levels);
        };
        var refused = new[]
        {
            SignedText(Header, claims.Replace(exp, "\"exp\":1e400", StringComparison.Ordinal)),
            SignedText(Header, beside(claims, "\"nbf\":-1e400")),
            SignedText(Header, beside(claims, "\"x\":[[{\"y\":1e400}]]")),
            SignedText(beside(Header, "\"x\":-1e400"), claims),
            SignedText(Header, beside(claims, $"\"x\":{nested(64)}")),
            SignedText(beside(Header, $"\"x\":{nested(64)}"), claims),
        };
        var holds = new[]
        {
            SignedText(Header, beside(claims, $"\"x\":{nested(63)}")),
            SignedText(beside(Header, $"\"x\":{nested(63)}"), claims),

            // * a bracket within a string opens nothing, and a number below the least double reads as 0
            SignedText(Header, beside(claims, $"\"x\":\"{nested(64)}\",\"y\":1e-400")),
        };

        Assert.Contains(exp, claims, StringComparison.Ordinal);

        foreach (var each in refused)
        {
            var verdict = await JwtVerifier.VerifyJwt(each, PropsOf(vector));

            Assert.Null(JwtVerifier.ReadUnverified(each));
            Assert.Equal<(bool, JwtRefusal?)>((false, JwtRefusal.Token), (verdict.Holds, verdict.Reason));
        }

        foreach (var each in holds)
        {
            var verdict = await JwtVerifier.VerifyJwt(each, PropsOf(vector));

            Assert.NotNull(JwtVerifier.ReadUnverified(each));
            Assert.True(verdict.Holds, $"the token does not hold: {verdict.Reason}");
        }
    }

    [Fact]
    public async Task Reads_the_wall_clock_once_the_signature_verifies_so_a_verification_that_waits_past_a_token_s_end_refuses_it_at_exp()
    {
        var vector = Vectors.Of("jwtVerdicts", Holding);
        var token = vector.GetProperty("token").GetString()!;
        var end = vector.GetProperty("verdict").GetProperty("end").GetInt64();
        var reads = 0;

        // .NET's crypto waits for nothing: the reading taken as the signature verified stands for
        // a wall clock that went past the token's end meanwhile
        var props = PropsOf(vector) with
        {
            Now = () =>
            {
                reads += 1;

                return end;
            },
        };

        Assert.Equal((JwtRefusal.Exp, 1), ((await JwtVerifier.VerifyJwt(token, props)).Reason, reads));

        // one refused before its signature verified reads none
        var forged = $"{token[..token.LastIndexOf('.')]}.{new string('A', 43)}";

        Assert.Equal((JwtRefusal.Signature, 1), ((await JwtVerifier.VerifyJwt(forged, props)).Reason, reads));
    }

    [Theory]
    [MemberData(nameof(UnshapedNames))]
    public async Task Throws_for_a_key_not_shaped_for_its_algorithm_whatever_the_token(string name)
    {
        var vector = Vectors.Of("jwtVerdicts", Holding);
        var (algorithm, jwk) = Unshaped[name];
        var key = new JwtKey { Issuer = "https://issuer.example", Algorithm = algorithm, Jwk = ElementOf(jwk) };
        var props = PropsOf(vector) with
        {
            Keys = [.. KeysOf(vector), key],
            Now = () =>
            {
                return 0;
            },
        };

        await Assert.ThrowsAsync<ArgumentException>(async () =>
        {
            await JwtVerifier.VerifyJwt("", props);
        });
    }

    [Fact]
    public async Task Refuses_at_key_a_key_whose_key_ops_holds_verify_with_a_lone_surrogate()
    {
        var vector = Vectors.Of("jwtVerdicts", Holding);
        var key = KeysOf(vector)[0];

        // the escape reaches the JWK through its JSON text alone, as a key set's answer brings it
        var jwk = ElementOf($$"""{"k":"{{key.Jwk.GetProperty("k").GetString()}}","key_ops":["verify\ud800"],"kty":"oct"}""");
        var props = PropsOf(vector) with { Keys = [key with { Jwk = jwk }] };

        var verdict = await JwtVerifier.VerifyJwt(vector.GetProperty("token").GetString()!, props);

        Assert.Equal<(bool, JwtRefusal?)>((false, JwtRefusal.Key), (verdict.Holds, verdict.Reason));
    }

    [Fact]
    public async Task Refuses_at_crit_a_token_whose_header_names_crit_with_an_escape_whatever_a_token_of_its_shape_held_before()
    {
        var vector = Vectors.Of("jwtVerdicts", Holding);
        var parts = vector.GetProperty("token").GetString()!.Split('.');

        // * the TypeScript twin's shape, its first name drawn for this run
        var first = $"onTheLedge{Convert.ToHexString(RandomNumberGenerator.GetBytes(8))}";
        var headed = (string header) =>
        {
            return $"{Base64Url.EncodeToString(Encoding.UTF8.GetBytes(header))}.{parts[1]}.{parts[2]}";
        };

        // V8's JSON.parse can read the second header's last name as the first's, each of four
        // characters once read, the first holding a backslash
        await JwtVerifier.VerifyJwt(headed($$"""{"{{first}}":0,"alg":"HS256","typ":"at+jwt","\\u00":1}"""), PropsOf(vector));

        var verdict = await JwtVerifier.VerifyJwt(headed($$"""{"{{first}}":0,"alg":"HS256","typ":"at+jwt","\u0063rit":["exp"]}"""), PropsOf(vector));

        Assert.Equal<(bool, JwtRefusal?)>((false, JwtRefusal.Crit), (verdict.Holds, verdict.Reason));
    }

    [Fact]
    public async Task Throws_for_an_audience_that_is_not_well_formed_Unicode()
    {
        var vector = Vectors.Of("jwtVerdicts", Holding);
        var props = PropsOf(vector) with { Audiences = ["\ud83d\ude00", "\ud800a"] };

        await Assert.ThrowsAsync<ArgumentException>(async () =>
        {
            await JwtVerifier.VerifyJwt(vector.GetProperty("token").GetString()!, props);
        });
    }
}
