namespace Bead.Tests;

/// <summary>
/// A request over HTTP/2 that names no host (spec 15.12): its name, and the fields that name its
/// authority, or none, besides what its test adds.
/// </summary>
internal sealed record NoHostForm(string Name, IReadOnlyList<(string Name, string Value)> Fields);

/// <summary>
/// The forms each side's server and gateway reset over HTTP/2, <c>PROTOCOL_ERROR</c>, whatever their
/// hosts, <c>*</c> among them: the same forms in the same order on every side.
/// </summary>
internal static class NoHostForms
{
    /// <summary>The twenty-three forms, in their order.</summary>
    public static IReadOnlyList<NoHostForm> All { get; } = Build();

    private static NoHostForm[] Build()
    {
        string[] authorities = ["a%41.test", "a*b.test", "a;b=c", "a+b.test", "[v1.bead]", "[abcd]", "[::1.2.3]", "[::1.2.3.04]", "localhost:", "[::1]:", "bad host", ":8080", ":0", ""];
        var forms = authorities.Select((authority) =>
        {
            return new NoHostForm($":authority \"{authority}\"", [(":authority", authority)]);
        }).ToList();

        forms.AddRange(
        [
            new(":authority \"\", host \"\"", [(":authority", ""), ("host", "")]),
            new("host \"a*b.test\"", [("host", "a*b.test")]),
            new("host \"\"", [("host", "")]),
            new("host \"localhost\", host \"localhost\"", [("host", "localhost"), ("host", "localhost")]),
            new("host \"localhost\", host \"\"", [("host", "localhost"), ("host", "")]),
            new("neither", []),
            new(":authority \"\", expect \"foo\"", [(":authority", ""), ("expect", "foo")]),
            new("host \"\", expect \"foo\"", [("host", ""), ("expect", "foo")]),
            new("neither, expect \"foo\"", [("expect", "foo")]),
        ]);

        return [.. forms];
    }
}
