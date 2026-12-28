using System.Buffers;
using System.Buffers.Binary;
using System.Text;
using System.Text.Json;

namespace Bead;

/// <summary>
/// The protocol's authentication (spec 13.13): its request's payload is a credential as an
/// <c>Authorization</c> field writes one, its answer's the time its session has left.
/// </summary>
internal static class Authentication
{
    /// <summary>The protocol's own service (spec 16.3).</summary>
    internal const ushort ProtocolService = 0;

    internal static readonly Procedure Procedure = new()
    {
        ServiceId = ProtocolService,
        ProcedureId = 1,
        ProcedureName = "authenticate",
        ServiceRevision = 1,
        MaximumPayloadBytes = 65_535,
    };

    private const string Prefix = "Bearer ";

    // RFC 6750 section 2.1's b64token, its padding aside
    private static readonly SearchValues<char> TokenCharacters =
        SearchValues.Create("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~+/-");

    // 2⁵³ − 1 (spec 1.2)
    private const double MaximumSafeInteger = 9_007_199_254_740_991;

    internal static bool IsAccessToken(string token)
    {
        var bare = token.AsSpan().TrimEnd('=');

        return bare.Length > 0 && !bare.ContainsAnyExcept(TokenCharacters);
    }

    internal static byte[] PayloadOf(string token)
    {
        return Encoding.ASCII.GetBytes(Prefix + token);
    }

    internal static string? TokenOf(ReadOnlySpan<byte> payload)
    {
        var value = Encoding.Latin1.GetString(payload);

        return value.StartsWith(Prefix, StringComparison.OrdinalIgnoreCase) && IsAccessToken(value[Prefix.Length..]) ? value[Prefix.Length..] : null;
    }

    internal static byte[] TimeLeftBytesOf(long end, long now)
    {
        var bytes = new byte[4];

        BinaryPrimitives.WriteUInt32BigEndian(bytes, (uint)Math.Clamp(end - now, 0, int.MaxValue));

        return bytes;
    }

    internal static long? TimeLeftOf(ReadOnlySpan<byte> payload)
    {
        return payload.Length == 4 && BinaryPrimitives.ReadUInt32BigEndian(payload) is <= int.MaxValue and var left ? left : null;
    }

    /// <summary>What an access token's claims say (spec 13.11); none when its audience is another's.</summary>
    internal static (SessionIdentifier Identifier, long End)? Read(JsonElement claims, IReadOnlyCollection<string> audiences)
    {
        if (claims.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidOperationException("an access token's verifier settled with what is no claims set");
        }

        var issuer = StringOf(claims, "iss") ?? throw Faulted("iss");
        var sid = StringOf(claims, "sid");
        // beside a sid, a sub of another type names no one, and is no fault
        var sub = sid is null || (claims.TryGetProperty("sub", out var named) && named.ValueKind == JsonValueKind.String) ? StringOf(claims, "sub") : null;

        if (sid is null && sub is null)
        {
            throw Faulted("sid or sub");
        }

        // ! as the token says it: a library's leeway is its verdict's alone
        var exp = claims.TryGetProperty("exp", out var given) && given.ValueKind == JsonValueKind.Number && given.TryGetDouble(out var seconds)
            && Math.Abs(Math.Ceiling(seconds * 1_000)) <= MaximumSafeInteger
            ? seconds
            : throw Faulted("exp");

        if (claims.TryGetProperty("aud", out _))
        {
            if (audiences.Count == 0)
            {
                throw new InvalidOperationException("an access token names an audience, and its side was given none to hold it to");
            }

            if (!JwtVerifier.NamesAudience(claims, audiences))
            {
                return null;
            }
        }

        return (new SessionIdentifier { Issuer = issuer, Sid = sid, Sub = sid is null ? sub : null }, (long)Math.Ceiling(exp * 1_000));
    }

    private static string? StringOf(JsonElement claims, string name)
    {
        return !claims.TryGetProperty(name, out var given)
            ? null
            : given.ValueKind == JsonValueKind.String
                ? given.GetString()
                : throw Faulted(name);
    }

    private static InvalidOperationException Faulted(string claim)
    {
        return new InvalidOperationException($"an access token's verifier settled with claims whose {claim} is missing or of another type");
    }
}
