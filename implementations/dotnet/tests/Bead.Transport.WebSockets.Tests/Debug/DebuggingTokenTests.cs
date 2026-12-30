using Microsoft.Extensions.Time.Testing;

namespace Bead.Transport.WebSockets.Tests;

/// <summary><see cref="DebuggingToken"/>: who reads a debugging point.</summary>
public sealed class DebuggingTokenTests
{
    // constants

    private const string Token = "a-token-that-only-this-test-knows";

    // definition

    // debugging 14.11
    [Fact]
    public async Task A_token_opens_a_session_of_a_day_by_the_clock_it_is_given_and_any_other_opens_none()
    {
        var verify = DebuggingToken.CredentialsOf(Token, new FakeTimeProvider(DateTimeOffset.FromUnixTimeSeconds(5))).VerifyAccessToken;

        Assert.NotNull(verify);

        var opened = await verify(Token, TestContext.Current.CancellationToken);

        Assert.Equal("""{"aud":"bead-debugging","exp":86405,"iss":"bead-debugging","sub":"tool"}""", opened?.GetRawText());

        foreach (var other in new[] { "", Token[1..], $"{Token}=", Token.ToUpperInvariant() })
        {
            Assert.Null(await verify(other, TestContext.Current.CancellationToken));
        }
    }
}
