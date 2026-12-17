using System.Globalization;
using System.Text.Json;

namespace Bead.Tests;

/// <summary>
/// A connect target that a transport client over HTTP or over a WebSocket refuses before anything of
/// its connect moves (spec 13.4, 15.15), as <c>spec/vectors.json</c> gives it.
/// </summary>
internal sealed record ConnectTargetRefusal
{
    /// <summary>The entry's name.</summary>
    public required string Name { get; init; }

    /// <summary>The host the connect is given.</summary>
    public required string Host { get; init; }

    /// <summary>The port the connect is given.</summary>
    public required int Port { get; init; }

    /// <summary>Whether it is refused for its port; otherwise for its host.</summary>
    public required bool IsPort { get; init; }

    /// <summary>The words it is refused in, a port's followed by .NET's parameter suffix.</summary>
    public string Words
    {
        get
        {
            return IsPort
                ? string.Create(CultureInfo.InvariantCulture, $"a connect's port is a whole number from 0 to 65535, not {Port}")
                : "the host given is no host a URL can name";
        }
    }
}

/// <summary>
/// The connect targets of <c>spec/vectors.json</c> this side refuses: each entry of
/// <c>connectTargetRefusals</c> no row of the support matrix excuses it from, then each entry of
/// <c>connectTargets</c> its row says this side refuses, a host .NET's <c>Uri</c> cannot hold and
/// one <c>IdnMapping</c> refuses under ICU among them.
/// </summary>
internal static class ConnectTargetRefusals
{
    // the language a differs names to excuse this side
    private const string Language = "C#";

    // whether an entry's differs names this side
    private static bool IsExcused(JsonElement entry)
    {
        return entry.TryGetProperty("differs", out var differs) && differs.EnumerateArray().Any((difference) =>
        {
            return difference.GetProperty("language").GetString() == Language;
        });
    }

    private static List<ConnectTargetRefusal> Load()
    {
        using var document = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "vectors.json")), new JsonDocumentOptions { MaxDepth = 128 });
        var root = document.RootElement;
        var refusals = new List<ConnectTargetRefusal>();

        // ! its differs read before its port: an int holds no fraction, and the port 1.5 is never
        // given to this side
        foreach (var entry in root.GetProperty("connectTargetRefusals").EnumerateArray().Where((entry) =>
        {
            return !IsExcused(entry);
        }))
        {
            refusals.Add(new ConnectTargetRefusal
            {
                Name = entry.GetProperty("name").GetString()!,
                Host = entry.GetProperty("host").GetString()!,
                Port = entry.GetProperty("port").GetInt32(),
                IsPort = entry.GetProperty("refused").GetString() == "port",
            });
        }

        foreach (var entry in root.GetProperty("connectTargets").EnumerateArray().Where(IsExcused))
        {
            refusals.Add(new ConnectTargetRefusal
            {
                Name = entry.GetProperty("name").GetString()!,
                Host = entry.GetProperty("host").GetString()!,
                Port = entry.GetProperty("port").GetInt32(),
                IsPort = false,
            });
        }

        return refusals;
    }

    /// <summary>Every connect target this side refuses.</summary>
    public static IReadOnlyList<ConnectTargetRefusal> All { get; } = Load();
}
