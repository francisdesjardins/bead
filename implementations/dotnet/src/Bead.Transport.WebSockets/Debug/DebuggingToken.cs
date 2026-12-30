using System.Buffers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Bead.Transport.WebSockets;

/// <summary>
/// Who reads a debugging point (debugging 14.11; decision 0065): the token its application gives, as
/// the credentials any server of Bead's takes. It knows no source, no record and no transport.
/// </summary>
internal static class DebuggingToken
{
    // constants

    // the least a point's token holds (debugging 14.11)
    private const int LeastLength = 32;

    // who the point's sessions are of, and for: names of its own, since it alone reads them
    private const string Audience = "bead-debugging";
    private const string Subject = "tool";

    // how long the session a token opens lasts: a day
    private static readonly TimeSpan SessionLife = TimeSpan.FromDays(1);

    // RFC 6750 §2.1: the characters of a b64token before its padding, as spec 13.13 reads one
    private static readonly SearchValues<char> Characters = SearchValues.Create(
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~+/");

    // helpers

    private static bool IsToken(string token)
    {
        var body = token.AsSpan().TrimEnd('=');

        return token.Length >= LeastLength && !body.IsEmpty && !body.ContainsAnyExcept(Characters);
    }

    private static byte[] DigestOf(string text)
    {
        return SHA256.HashData(Encoding.UTF8.GetBytes(text));
    }

    // definition

    /// <summary>
    /// The credentials of a point read with <paramref name="token"/> alone. An
    /// <see cref="ArgumentException"/> for one too short or off its grammar, whose words never hold it.
    /// </summary>
    public static Credentials CredentialsOf(string token, TimeProvider clock)
    {
        if (!IsToken(token))
        {
            throw new ArgumentException($"a debugging point's token is {LeastLength} characters at least, of an access token's grammar", nameof(token));
        }

        // ! digests, compared in constant time: neither the token's text nor its length shows in how
        // long a refusal takes
        var expected = DigestOf(token);

        return new Credentials
        {
            Audiences = [Audience],
            VerifyAccessToken = (given, _) =>
            {
                return ValueTask.FromResult<JsonElement?>(
                    CryptographicOperations.FixedTimeEquals(DigestOf(given), expected)
                        ? JsonSerializer.SerializeToElement(new
                        {
                            aud = Audience,
                            exp = clock.GetUtcNow().Add(SessionLife).ToUnixTimeSeconds(),
                            iss = Audience,
                            sub = Subject,
                        })
                        : null);
            },
        };
    }
}
