using System.Text.RegularExpressions;

namespace Bead;

/// <summary>Why a connect opened no connection, which a transport's client says in its own error.</summary>
internal static partial class ConnectFailure
{
    /// <summary>
    /// The words of <paramref name="reason"/>, which name the address or the host where no socket opened,
    /// and its innermost cause's for any other failure, where the platform says to look within,
    /// without the user and the password of a URL they name.
    /// </summary>
    public static string CauseOf(HttpRequestException reason)
    {
        var words = reason.HttpRequestError is HttpRequestError.ConnectionError or HttpRequestError.NameResolutionError
            ? reason.Message
            : reason.GetBaseException().Message;

        // ! a proxy that refuses is named by its whole URL, its password in it (RFC 3986 §3.2.1)
        return UserInformation().Replace(words, "://");
    }

    [GeneratedRegex(@"://[^\s/?#]*@")]
    private static partial Regex UserInformation();
}
