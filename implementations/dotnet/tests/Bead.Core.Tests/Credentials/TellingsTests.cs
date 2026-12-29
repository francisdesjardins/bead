namespace Bead.Tests;

/// <summary>
/// <see cref="Tellings"/>: the line a connection's session events wait in, told by several threads, so
/// this class has no twin.
/// </summary>
public sealed class TellingsTests
{
    private const string Handle = "a";

    [Fact]
    public async Task What_waits_for_half_of_a_line_is_passed_by_nothing_that_comes_meanwhile()
    {
        var tellings = new Tellings((_) => { throw new InvalidOperationException("no other thread tells here"); });
        var places = Enumerable.Range(0, 4).Select((_) =>
        {
            return tellings.Reserve(Handle, null);
        }).ToArray();

        // two may wait: four do, then three, then two, which is no more than two and still not half
        var half = tellings.ShortOf(Handle, 2);

        Assert.NotNull(half);
        tellings.Open(places[0]);
        tellings.Open(places[1]);
        Assert.Same(half, tellings.ShortOf(Handle, 2));
        Assert.False(half.IsCompleted);

        tellings.Open(places[2]);
        await half.WaitAsync(TimeSpan.FromSeconds(10), TestContext.Current.CancellationToken);
        Assert.Null(tellings.ShortOf(Handle, 2));
    }
}
