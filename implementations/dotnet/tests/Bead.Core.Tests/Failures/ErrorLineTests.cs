namespace Bead.Tests;

/// <summary>
/// <see cref="ErrorLine"/>: an error as one line a terminal takes, the twin of the TypeScript side's
/// <c>error-line.test.ts</c>.
/// </summary>
public sealed class ErrorLineTests
{
    [Fact]
    public void Gives_an_error_s_line_a_text_escaped_already_as_it_is_and_any_other_with_its_quotes_and_backslashes_left()
    {
        const string Detail = "{\"bounds\":{\"lte\":10},\"fieldPath\":\"from\",\"message\":\"must be less than or equal to 10\",\"ruleId\":\"int32.lte\"}\n{\"more\":0}";
        var refused = FailureException.OfReceived(Failure.OfProtocol(ProtocolCode.PayloadInvalid, Detail), RouterSide.Client);
        var pathname = new ArgumentException(UrlPath.PathnameRefusalOf("/a\"b\0"), "pathname");

        Assert.Equal("server protocol failure 52 PAYLOAD_INVALID: from: must be less than or equal to 10 (int32.lte)", ErrorLine.Of(refused));
        Assert.Equal("the pathname \"/a\\\"b\\u0000\" writes a path that holds %00, which no Bead server takes (Parameter 'pathname')", ErrorLine.Of(pathname));
        Assert.Equal("one\\ntwo \\u001b[31m \\u202e \"three\" \\ four", ErrorLine.Of(new InvalidOperationException("one\ntwo \u001b[31m \u202e \"three\" \\ four")));

        foreach (var name in FailureExceptionTests.EscapedDetails)
        {
            var escaped = Vectors.Of("escapedDetails", name.Data).GetProperty("escaped").GetString()!;

            Assert.Equal(escaped, ErrorLine.Of(new InvalidOperationException(escaped)));
        }
    }
}
