namespace Bead.Tests;

/// <summary><see cref="BrokerStopRecord"/>: one stop of a broker's participant, and what it ends.</summary>
public sealed class BrokerStopRecordTests
{
    // spec 15.21
    [Fact]
    public async Task Reads_as_marked_from_what_the_first_end_it_told_cancels()
    {
        using var record = new BrokerStopRecord();
        var stopped = BrokerStopRecord.CauseOf("ada");
        var read = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        // * enough of them that the first is cancelled well before the last is told
        var ends = Enumerable.Range(0, 50_000).Select((_) =>
        {
            return new ConnectEnd(static (words) => { return new ConnectException(words); }, CancellationToken.None);
        }).ToList();

        await using var registration = ends[0].Token.Register(() =>
        {
            read.SetResult(record.IsMarked);
        });

        foreach (var end in ends)
        {
            record.Tell(end, stopped);
        }

        record.Mark();

        Assert.True(await read.Task.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken));
        Assert.Same(stopped, ends[0].Failure);

        foreach (var end in ends)
        {
            end.Dispose();
        }
    }
}
