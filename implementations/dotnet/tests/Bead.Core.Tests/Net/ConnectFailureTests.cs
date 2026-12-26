using System.Net.Sockets;
using System.Security.Authentication;

namespace Bead.Tests;

public sealed class ConnectFailureTests
{
    [Fact]
    public void Ends_what_a_connect_says_on_its_innermost_cause_said_once()
    {
        var socket = new SocketException((int)SocketError.ConnectionRefused, "Connection refused");
        var untrusted = new AuthenticationException("The remote certificate is invalid");

        Assert.Equal(
            ["Connection refused (127.0.0.1:59987)", "Name or service not known (nowhere.invalid:80)", "The remote certificate is invalid", "reset", "alone"],
            [
                // * the platform's own words name the address, which the socket's do not
                ConnectFailure.CauseOf(new HttpRequestException(HttpRequestError.ConnectionError, "Connection refused (127.0.0.1:59987)", socket)),
                ConnectFailure.CauseOf(new HttpRequestException(HttpRequestError.NameResolutionError, "Name or service not known (nowhere.invalid:80)", socket)),
                ConnectFailure.CauseOf(new HttpRequestException(HttpRequestError.SecureConnectionError, "see inner exception.", untrusted)),
                ConnectFailure.CauseOf(new HttpRequestException("An error occurred", new IOException("within", new IOException("reset")))),
                ConnectFailure.CauseOf(new HttpRequestException("alone")),
            ]);
    }

    [Fact]
    public void Names_no_user_nor_password_of_a_URL_in_what_a_connect_says()
    {
        string[] given =
        [
            "The proxy tunnel request to proxy 'http://robot:planted@127.0.0.1:3128/' failed with status code '407'.",
            // * a raw @ in the password, a second URL
            "http://robot:p@ss@127.0.0.1:1/ and wss://robot@[::1]:2/",
            // an @ that is no URL's user information
            "connect to http://proxy refused by admin@example.org",
            "http://127.0.0.1:1/a@b?c@d",
        ];

        Assert.Equal(
            [
                "The proxy tunnel request to proxy 'http://127.0.0.1:3128/' failed with status code '407'.",
                "http://127.0.0.1:1/ and wss://[::1]:2/",
                "connect to http://proxy refused by admin@example.org",
                "http://127.0.0.1:1/a@b?c@d",
            ],
            given.Select(static (words) => { return ConnectFailure.CauseOf(new HttpRequestException("within", new IOException(words))); }));
    }
}
