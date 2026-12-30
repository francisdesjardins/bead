using System.Text.Json.Nodes;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Transport.WebSockets.Tests;

/// <summary><see cref="DebugWatches"/>: what a point holds for each tool, its bounds and its lapse.</summary>
public sealed class DebugWatchesTests
{
    // helpers

    // an error whose message throws, as an application's own may
    private sealed class UnreadableException : Exception
    {
        public override string Message
        {
            get
            {
                throw new InvalidOperationException("unreadable");
            }
        }
    }

    private sealed class Watched
    {
        public Watched()
        {
            Withdrawal = Sources.Register(Told.Source());
            Watches = new DebugWatches(Sources, Clock);
        }

        public FakeTimeProvider Clock { get; } = new();

        public DebugSources Sources { get; } = new();

        public HandSource Told { get; } = new();

        public DebugWatches Watches { get; }

        public IDisposable Withdrawal { get; }

        public PulledRecords Pull(string connection)
        {
            var pulled = Watches.Pull(connection);

            Assert.NotNull(pulled);

            return pulled;
        }
    }

    private static long? AtOf(JsonObject record)
    {
        return record["at"]?.GetValue<long>();
    }

    private static (int Dropped, int Records, int Watch) CountedOf(PulledRecords pulled)
    {
        return (pulled.Dropped, pulled.Records.Count, pulled.Watch);
    }

    // definition

    // debugging 14.9
    [Fact]
    public void A_watch_starts_at_its_first_pull_and_gives_what_it_held_in_order_a_thousand_records_a_pull()
    {
        var watched = new Watched();

        watched.Told.Tell(1);
        Assert.Equal(0, watched.Told.Listening);
        Assert.Equal((0, 0, 1), CountedOf(watched.Pull("a")));
        Assert.Equal(1, watched.Told.Listening);

        watched.Told.Tell(1_500);

        var first = watched.Pull("a").Records;
        var second = watched.Pull("a").Records;

        Assert.Equal((1_000, 500), (first.Count, second.Count));
        Assert.Equal([0, 999, 1_000, 1_499], new[] { AtOf(first[0]), AtOf(first[999]), AtOf(second[0]), AtOf(second[499]) });
        Assert.Equal((0, 0, 1), CountedOf(watched.Pull("a")));
    }

    // debugging 14.9
    [Fact]
    public void A_watch_holds_5_000_records_and_counts_once_those_it_let_go_past_them()
    {
        var watched = new Watched();

        watched.Pull("a");
        watched.Told.Tell(5_010);

        Assert.Equal(10, watched.Pull("a").Dropped);
        Assert.Equal(0, watched.Pull("a").Dropped);
    }

    // debugging 14.9
    [Fact]
    public void A_record_that_cannot_be_made_is_counted_and_throws_nothing_into_the_call_it_tells()
    {
        var watched = new Watched();

        watched.Pull("a");
        watched.Told.Tell(new ToldCall
        {
            Error = new UnreadableException(),
            Event = new DebugEvent
            {
                Direction = DebugDirection.Rx,
                ProcedureId = 1,
                ProcedureName = "echo",
                ServiceId = 1,
                ServiceRevision = 1,
                StartedAt = DateTimeOffset.UnixEpoch,
                Type = DebugType.Request,
            },
        });

        Assert.Equal((1, 0, 1), CountedOf(watched.Pull("a")));
    }

    // debugging 14.10
    [Fact]
    public void A_watch_no_pull_reads_for_10_seconds_ends_and_the_next_pull_starts_another()
    {
        var watched = new Watched();

        watched.Pull("a");
        watched.Clock.Advance(TimeSpan.FromMilliseconds(9_999));
        watched.Pull("a");
        watched.Told.Tell(1);
        watched.Clock.Advance(TimeSpan.FromMilliseconds(5_000));
        watched.Clock.Advance(TimeSpan.FromMilliseconds(4_999));
        Assert.Equal(1, watched.Told.Listening);

        watched.Clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal(0, watched.Told.Listening);
        watched.Told.Tell(1);
        Assert.Equal((0, 0, 2), CountedOf(watched.Pull("a")));
    }

    // debugging 14.10
    [Fact]
    public void A_watch_goes_on_in_a_process_held_past_its_lapse_which_reads_its_pull_after_its_timer()
    {
        var watched = new Watched();

        watched.Pull("a");
        watched.Told.Tell(1);

        // held an hour: its timers due fire once, before anything else is read
        watched.Clock.Advance(TimeSpan.FromHours(1));
        Assert.Equal(1, watched.Told.Listening);
        Assert.Equal((0, 1, 1), CountedOf(watched.Pull("a")));
    }

    // debugging 14.10
    [Fact]
    public void A_point_holds_4_watches_refuses_a_fifth_and_takes_it_once_one_ends()
    {
        var watched = new Watched();

        foreach (var connection in new[] { "a", "b", "c", "d" })
        {
            watched.Pull(connection);
        }

        Assert.Null(watched.Watches.Pull("e"));
        Assert.Equal(1, watched.Pull("a").Watch);
        Assert.Equal(4, watched.Told.Listening);
        watched.Watches.End("b");
        watched.Watches.End("b");
        Assert.Equal(5, watched.Pull("e").Watch);
    }

    // debugging 14.2 and 14.9
    [Fact]
    public void A_watch_hears_a_source_registered_later_by_its_number_and_one_withdrawn_no_more()
    {
        var watched = new Watched();
        var later = new HandSource();

        watched.Pull("a");
        watched.Sources.Register(later.Source());
        later.Tell(1);
        watched.Withdrawal.Dispose();
        watched.Told.Tell(1);

        var record = Assert.Single(watched.Pull("a").Records);

        Assert.Equal(2, record["source"]?.GetValue<int>());
        Assert.Equal(0, watched.Told.Listening);
    }
}
