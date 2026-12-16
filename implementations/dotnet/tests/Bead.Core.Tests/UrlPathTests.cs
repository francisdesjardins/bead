namespace Bead.Tests;

/// <summary>
/// <see cref="UrlPath"/>: a transport's path as spec 15.40 writes its <c>pathname</c>, by the
/// <c>pathnames</c> and <c>pathnameRefusals</c> groups of <c>spec/vectors.json</c>, which every
/// side plays; the twins of the TypeScript side's <c>url-path.test.ts</c>.
/// </summary>
public sealed class UrlPathTests
{
    /// <summary>The names of every vector of the <c>pathnames</c> group.</summary>
    public static TheoryData<string> Pathnames { get; } = Vectors.NamesOf("pathnames");

    /// <summary>The names of every vector of the <c>pathnameRefusals</c> group.</summary>
    public static TheoryData<string> PathnameRefusals { get; } = Vectors.NamesOf("pathnameRefusals");

    // spec 15.40
    [Theory]
    [MemberData(nameof(Pathnames))]
    public void The_pathnames(string name)
    {
        var vector = Vectors.Of("pathnames", name);

        Assert.Equal(vector.GetProperty("path").GetString(), UrlPath.PathnameOf(vector.GetProperty("pathname").GetString()!));
    }

    // spec 15.40, 7.7
    [Theory]
    [MemberData(nameof(PathnameRefusals))]
    public void The_pathname_refusals(string name)
    {
        var pathname = Vectors.Of("pathnameRefusals", name).GetProperty("pathname").GetString()!;

        Assert.Null(UrlPath.PathnameOf(pathname));
        Assert.Equal($"the pathname \"{Escaped.Of(pathname)}\" writes a path that holds %00, which no Bead server takes", UrlPath.PathnameRefusalOf(pathname));
    }

    // spec 15.40; a Rust str holds no lone surrogate
    [Fact]
    public void Writes_a_lone_surrogate_in_a_pathname_as_U_FFFDs_octets()
    {
        Assert.Equal("/bead%EF%BF%BD", UrlPath.PathnameOf("bead\uD800"));
    }
}
