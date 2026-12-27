namespace Bead.Tests;

/// <summary>The shared vectors for the protocol's authentication procedure.</summary>
public sealed class AuthenticationTests
{
    [Fact]
    public void Reads_and_writes_each_authentication_of_spec_vectors_json_and_each_of_its_answers()
    {
        foreach (var name in Vectors.NamesOf("authentications"))
        {
            var entry = Vectors.Of("authentications", name);
            var bytes = Vectors.BytesOf(entry, "bytes");
            var token = entry.GetProperty("token").GetString();

            Assert.Equal(token, Authentication.TokenOf(bytes));

            if (token is not null && !entry.TryGetProperty("written", out _))
            {
                Assert.Equal(bytes, Authentication.PayloadOf(token));
            }
        }

        foreach (var name in Vectors.NamesOf("authenticationAnswers"))
        {
            var entry = Vectors.Of("authenticationAnswers", name);
            var bytes = Vectors.BytesOf(entry, "bytes");

            if (entry.TryGetProperty("refused", out _))
            {
                Assert.Null(Authentication.TimeLeftOf(bytes));
            }
            else
            {
                var end = entry.GetProperty("endsIn").GetInt64();

                Assert.Equal(bytes, Authentication.TimeLeftBytesOf(end, 0));
                Assert.Equal(Math.Clamp(end, 0, int.MaxValue), Authentication.TimeLeftOf(bytes));
            }
        }
    }
}
