using System.Buffers.Text;
using System.Globalization;
using System.Text.Json;

namespace Bead.Tests;

/// <summary>
/// <c>spec/limits.json</c>'s cases as the C# side plays them: a case's limits, whether a row of the
/// support matrix excuses this side, the side's credentials when it takes or presents a JWT, and the
/// refusal a case meets on this side, its type and its whole sentence. Each player reads the file
/// itself, and judges a refusal through this helper alone.
/// </summary>
internal static class LimitCases
{
    // constants

    // the audience and the issuer of a side that takes a JWT
    private const string Audience = "https://bead.example";

    private const string Issuer = "https://issuer.example";

    // the words before the rule a router's limits break
    private const string Hold = "the router's limits do not hold together: ";

    // each rule's own words, by the file's name for it
    private static readonly Dictionary<string, string> Rules = new(StringComparer.Ordinal)
    {
        ["chunkWithinEnvelope"] = "a chunk's envelope is an envelope at most",
        ["jwtFloor"] = "a side that takes or presents a JWT holds a chunk's envelope and an envelope of 1,024 bytes at least",
        ["payloadWithinBudget"] = "a payload fits in the budget of the transfers received",
        ["windowOfTwoChunks"] = "a window holds two chunks at least, so a sender waits for no credit it is owed",
    };

    // the builders whose limits carry each envelope whole, and no transfer (spec 15.11)
    private static readonly HashSet<string> WholeEnvelope = new(StringComparer.Ordinal) { "httpClient", "httpServer", "wholeEnvelope" };

    /// <summary>The credentials of a side that takes a JWT: an HS256 key of 32 bytes, and its audience.</summary>
    public static Credentials JwtCredentials { get; } = new()
    {
        Audiences = [Audience],
        Keys =
        [
            new JwtKey
            {
                Algorithm = JwtAlgorithm.Hs256,
                Issuer = Issuer,
                Jwk = JsonSerializer.SerializeToElement(new Dictionary<string, string>
                {
                    ["k"] = Base64Url.EncodeToString([.. Enumerable.Repeat((byte)7, 32)]),
                    ["kty"] = "oct",
                }),
            },
        ],
    };

    /// <summary>The JWT a client that presents one by default presents.</summary>
    public static Credential Jwt { get; } = Credential.Jwt("a.b.c");

    // helpers

    /// <summary>Whether a row of the support matrix excuses the C# side from <paramref name="entry"/>.</summary>
    public static bool IsExcused(JsonElement entry)
    {
        return entry.TryGetProperty("differs", out var differs) && differs.EnumerateArray().Any((difference) =>
        {
            return difference.GetProperty("language").GetString() == "C#";
        });
    }

    /// <summary>Whether <paramref name="entry"/>'s side takes or presents a JWT: a gateway under bearer-jwt among them.</summary>
    public static bool TakesJwt(JsonElement entry)
    {
        return entry.TryGetProperty("takesJwt", out var takesJwt) && takesJwt.GetBoolean();
    }

    /// <summary>The limits <paramref name="entry"/> gives, over the defaults.</summary>
    public static RouterLimits LimitsOf(JsonElement entry)
    {
        var limits = RouterLimits.Default;

        foreach (var given in entry.GetProperty("given").EnumerateObject())
        {
            var value = given.Value.GetInt64();

            limits = given.Name switch
            {
                "bufferedBytesBudget" => limits with { BufferedBytesBudget = value },
                "chunkBytes" => limits with { ChunkBytes = checked((int)value) },
                "maximumAnsweringCalls" => limits with { MaximumAnsweringCalls = checked((int)value) },
                "maximumChunkRuns" => limits with { MaximumChunkRuns = checked((int)value) },
                "maximumDetailBytes" => limits with { MaximumDetailBytes = checked((int)value) },
                "maximumEnvelopeBytes" => limits with { MaximumEnvelopeBytes = checked((int)value) },
                "maximumPayloadBytes" => limits with { MaximumPayloadBytes = checked((int)value) },
                "maximumTransfers" => limits with { MaximumTransfers = checked((int)value) },
                "windowBytes" => limits with { WindowBytes = checked((int)value) },
                "transferInactivityTimeout" => limits with { TransferInactivityTimeout = TimeSpan.FromMilliseconds(value) },
                _ => throw new InvalidOperationException(given.Name),
            };
        }

        return limits;
    }

    /// <summary>A limit's value on <paramref name="limits"/>, by the file's name for it.</summary>
    public static long ValueOf(RouterLimits limits, string name)
    {
        ArgumentNullException.ThrowIfNull(name);

        return Convert.ToInt64(typeof(RouterLimits).GetProperty(PropertyOf(name))!.GetValue(limits), CultureInfo.InvariantCulture);
    }

    /// <summary>
    /// What <paramref name="entry"/> is refused with on this side, its type and its whole sentence: a
    /// rule's, the JWT floor's, a transfer asked of whole envelopes, a transfer's inactivity by the
    /// durations' helper, the message bound's from the envelope given, and a range's from
    /// <paramref name="file"/>'s ranges, each naming the value as given, in plain digits.
    /// </summary>
    public static ArgumentException RefusalOf(JsonElement file, JsonElement entry)
    {
        var limits = LimitsOf(entry);

        if (entry.TryGetProperty("rule", out var rule))
        {
            return new ArgumentException(Hold + Rules[rule.GetString()!]);
        }

        var names = entry.GetProperty("names").GetString()!;

        if (names == "transferInactivityTimeout")
        {
            var words = Durations.RefusalOf(("a transfer's inactivity", Durations.PlaceOf("router.transferInactivityTimeout")), limits.TransferInactivityTimeout);

#pragma warning disable CA2208 // the refusal expected names the limit, as the router's own names it
            return new ArgumentOutOfRangeException(nameof(RouterLimits.TransferInactivityTimeout), words);
#pragma warning restore CA2208
        }

        if (names == "maximumTransfers" && WholeEnvelope.Contains(entry.GetProperty("builder").GetString()!))
        {
            return new ArgumentException(string.Create(CultureInfo.InvariantCulture,
                $"a transport of whole envelopes carries no transfer: MaximumTransfers is 0, not {limits.MaximumTransfers}"));
        }

        if (names == "maximumMessageBytes")
        {
            var maximum = file.GetProperty("messageBytes").GetProperty("maximum").GetInt64();

            return new ArgumentException(string.Create(CultureInfo.InvariantCulture,
                $"MaximumMessageBytes is a whole number from {limits.MaximumEnvelopeBytes} to {maximum}, not {entry.GetProperty("messageBytes").GetInt64()}"));
        }

        var range = file.GetProperty("ranges").EnumerateArray().Single((each) =>
        {
            return each.GetProperty("limit").GetString() == names;
        });

        return new ArgumentException(string.Create(CultureInfo.InvariantCulture,
            $"{PropertyOf(names)} is a whole number from {range.GetProperty("minimum").GetInt64()} to {range.GetProperty("maximum").GetInt64()}, not {ValueOf(limits, names)}"));
    }

    /// <summary>
    /// Asserts that a case's reason is its refusal on this side, its type and its words whole, naming
    /// the case.
    /// </summary>
    public static void AssertRefused(JsonElement file, (JsonElement Entry, Exception? Reason) refused)
    {
        var expected = RefusalOf(file, refused.Entry);
        var name = refused.Entry.GetProperty("name").GetString();

        Assert.Equal((name, expected.GetType(), expected.Message), (name, refused.Reason?.GetType(), refused.Reason?.Message));
    }

    // a limit's C# property, by the file's name for it
    private static string PropertyOf(string name)
    {
        return char.ToUpperInvariant(name[0]) + name[1..];
    }
}
