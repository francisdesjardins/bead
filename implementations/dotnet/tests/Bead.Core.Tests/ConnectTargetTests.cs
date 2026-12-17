using System.Text.Json;

namespace Bead.Tests;

/// <summary>
/// <see cref="ConnectTarget"/>: the host and the port a transport client over HTTP or over a
/// WebSocket connects to, read once (spec 13.4, 15.15), by the <c>connectTargets</c> and
/// <c>connectTargetRefusals</c> groups of <c>spec/vectors.json</c>, which every side plays; the
/// twins of the TypeScript side's <c>connect-target.test.ts</c>. An entry whose <c>differs</c> names
/// this side is played as its row of the support matrix states.
/// </summary>
public sealed class ConnectTargetTests
{
    // constants

    // the language a differs names to excuse this side
    private const string Language = "C#";

    // the rows of docs/support.md an entry's differs names this side under
    private const string UriRow = "A host .NET's `Uri` refuses";
    private const string IdnaRow = "A host's IDNA reading";
    private const string PortRow = "A port outside 0 to 65,535, or not a whole number";

    // the words of every host's refusal (spec 13.4)
    private const string NoHost = "the host given is no host a URL can name";

    // helpers

    // the row of docs/support.md an entry's differs names this side under; none when it names none
    private static string? RowOf(JsonElement entry)
    {
        if (!entry.TryGetProperty("differs", out var differs))
        {
            return null;
        }

        return differs.EnumerateArray()
            .Where((difference) =>
            {
                return difference.GetProperty("language").GetString() == Language;
            })
            .Select((difference) =>
            {
                return difference.GetProperty("row").GetString();
            })
            .FirstOrDefault();
    }

    // the words of a port's refusal, the port written as this side writes a number
    private static string PortWordsOf(int port)
    {
        return FormattableString.Invariant($"a connect's port is a whole number from 0 to 65535, not {port}");
    }

    // that host and port are refused for the host, in its words, naming nothing of it and carrying
    // no reading of it as its cause
    private static void AssertNoHost(string host, int port)
    {
        var refused = Assert.Throws<ConnectException>(() =>
        {
            return ConnectTarget.Of(host, port);
        });

        Assert.Equal((NoHost, null), (refused.Message, refused.InnerException));
    }

    // that host and port are refused for the port, in its words, its parameter the connect's option
    private static void AssertPortRefused(string host, int port)
    {
        var refused = Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return ConnectTarget.Of(host, port);
        });

        Assert.Equal("Port", refused.ParamName);
        Assert.StartsWith(PortWordsOf(port), refused.Message, StringComparison.Ordinal);
    }

    // definition

    /// <summary>The names of every vector of the <c>connectTargets</c> group.</summary>
    public static TheoryData<string> Targets { get; } = Vectors.NamesOf("connectTargets");

    /// <summary>The names of every vector of the <c>connectTargetRefusals</c> group.</summary>
    public static TheoryData<string> Refusals { get; } = Vectors.NamesOf("connectTargetRefusals");

    // spec 13.4, 15.15
    [Theory]
    [MemberData(nameof(Targets))]
    public void The_connect_targets(string name)
    {
        var entry = Vectors.Of("connectTargets", name);
        var host = entry.GetProperty("host").GetString()!;
        var port = entry.GetProperty("port").GetInt32();
        var row = RowOf(entry);

        // * a host .NET's Uri cannot hold, and one IdnMapping refuses under ICU, are refused in the
        // host's words, before anything moves
        if (row is UriRow or IdnaRow)
        {
            AssertNoHost(host, port);
            return;
        }

        Assert.True(row is null, $"{name}: no reading of the row {row} on this side");

        var read = entry.GetProperty("read").GetString()!;
        var target = ConnectTarget.Of(host, port);

        Assert.Equal(
            (read, read.StartsWith('[') ? read[1..^1] : read, port, entry.GetProperty("loopback").GetBoolean(), entry.GetProperty("localhostName").GetBoolean()),
            (target.Host, target.Bare, target.Port, target.IsLoopback, target.IsLocalhostName));
    }

    // spec 13.4, 15.15
    [Theory]
    [MemberData(nameof(Refusals))]
    public void The_connect_target_refusals(string name)
    {
        var entry = Vectors.Of("connectTargetRefusals", name);
        var host = entry.GetProperty("host").GetString()!;
        var row = RowOf(entry);

        // ! its differs read before its port: an int holds no fraction, and the port 1.5 is never
        // given to this side
        if (row is PortRow)
        {
            return;
        }

        // * IdnMapping does not check bidi under ICU: a host it maps is read, on the loopback
        if (row is IdnaRow)
        {
            var target = ConnectTarget.Of(host, entry.GetProperty("port").GetInt32());

            Assert.Equal((true, true), (target.IsLoopback, target.IsLocalhostName));
            return;
        }

        Assert.True(row is null, $"{name}: no reading of the row {row} on this side");

        var port = entry.GetProperty("port").GetInt32();

        if (entry.GetProperty("refused").GetString() == "port")
        {
            AssertPortRefused(host, port);
        }
        else
        {
            AssertNoHost(host, port);
        }
    }

    // spec 15.15; a C# int holds no fraction, and a Rust u16 no port outside 0 to 65,535
    [Fact]
    public void Refuses_a_port_outside_0_to_65_535_or_not_a_whole_number_in_the_ports_words()
    {
        foreach (var port in new[] { -1, 65_536, int.MinValue, int.MaxValue })
        {
            AssertPortRefused("localhost", port);
        }

        // * the port before the host
        AssertPortRefused("x y", -1);
    }

    // spec 13.4; the URL Standard reads each of these hosts, as the TypeScript and Rust sides do
    [Fact]
    public void Refuses_a_host_whose_label_holds_a_code_point_NET_s_Uri_refuses_a_b_localhost_among_them_in_the_hosts_words()
    {
        AssertNoHost("a*b.localhost", 8_080);

        foreach (var held in "{}\"'`!$&()+,;=~")
        {
            AssertNoHost($"a{held}b.localhost", 8_080);
        }
    }
}
