using System.Globalization;
using Bead.Transport.WebSockets;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary>
/// <see cref="ServerBounds"/> and <see cref="SendPace"/>: what every server's transport bounds alike
/// (spec 15.12), the counts it holds as it is built, and the pace it holds what waits for a socket
/// to, on a clock the test moves.
/// </summary>
public sealed class ServerBoundsTests
{
    // helpers

    // what hears a pace that should never be late: nothing waited, or no pace was held
    private static void Never()
    {
        throw new InvalidOperationException("nothing waited, or no pace was held");
    }

    // nothing waits
    private static long None()
    {
        return 0;
    }

    // a byte waits
    private static long One()
    {
        return 1;
    }

    // a pace on a clock the test moves, of 1,000 bytes a second past the grace given, its lates heard
    private static (SendPace Pace, FakeTimeProvider Clock) PaceOf((TimeSpan Grace, Action Late, Func<long> Unsent) given)
    {
        var clock = new FakeTimeProvider();

        return (new SendPace((given.Late, given.Unsent), new SendPaceOptions { MinimumSendBytesPerSecond = 1_000, SendGracePeriod = given.Grace, Clock = clock }), clock);
    }

    // definition

    [Fact]
    public void Holds_what_waits_to_its_pace_a_deadline_the_longer_of_its_grace_and_its_bytes_at_its_rate_judged_each_second_late_once_past_it()
    {
        long unsent = 0;
        var lates = new List<long>();

        void Late()
        {
            lates.Add(unsent);
        }

        long Unsent()
        {
            return unsent;
        }

        var (pace, clock) = PaceOf((TimeSpan.FromMilliseconds(1_500), Late, Unsent));

        // 10 bytes take 10 ms at its rate: its grace stands, judged a second on
        unsent = 10;
        pace.Hand(10);
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Empty(lates);

        // past its grace at the next second's judgement: late once, and judged no more
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal([10], lates);
        clock.Advance(TimeSpan.FromSeconds(5));
        Assert.Equal([10], lates);
    }

    [Fact]
    public void Moves_its_deadline_by_the_time_each_envelope_takes_the_later_of_now_and_the_deadline_before_and_runs_none_while_nothing_waits()
    {
        long unsent = 0;
        var isLate = false;

        void Late()
        {
            isLate = true;
        }

        long Unsent()
        {
            return unsent;
        }

        var (pace, clock) = PaceOf((TimeSpan.FromMilliseconds(200), Late, Unsent));

        // two envelopes of 600 bytes: 600 ms each, the second after the first, 1.2 s in all
        unsent = 1_200;
        pace.Hand(600);
        pace.Hand(600);
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.False(isLate);
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.True(isLate);

        // nothing waiting, its check stops, and the next envelope starts from now
        var (next, nextClock) = PaceOf((TimeSpan.FromMilliseconds(200), Never, None));

        next.Hand(10);
        nextClock.Advance(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task Ends_a_pace_once_the_drop_it_began_is_done_and_at_once_where_it_began_none()
    {
        var clock = new FakeTimeProvider();
        using var isDropping = new ManualResetEventSlim();
        using var mayGo = new ManualResetEventSlim();

        SendPace Paced()
        {
            var pace = new SendPace((() =>
            {
                isDropping.Set();
                mayGo.Wait(TimeSpan.FromSeconds(10), TestContext.Current.CancellationToken);
            }, () =>
            {
                return 1;
            }
            ), new SendPaceOptions { MinimumSendBytesPerSecond = 1_000, SendGracePeriod = TimeSpan.FromMilliseconds(200), Clock = clock });

            pace.Hand(10);

            return pace;
        }

        Assert.True(Paced().End().IsCompletedSuccessfully);

        // its timer's own thread is in the drop as it ends
        var late = Paced();
        var ticking = Task.Run(() =>
        {
            clock.Advance(TimeSpan.FromSeconds(1));
        }, TestContext.Current.CancellationToken);

        Assert.True(isDropping.Wait(TimeSpan.FromSeconds(10), TestContext.Current.CancellationToken));

        var ended = late.End();

        Assert.False(ended.IsCompleted);
        mayGo.Set();
        await ended.WaitAsync(TimeSpan.FromSeconds(10), TestContext.Current.CancellationToken);
        await ticking;
    }

    [Fact]
    public void Begins_one_drop_where_another_tick_of_its_timer_comes_before_it_stopped()
    {
        var clock = new LateTickClock();
        var drops = 0;
        var pace = new SendPace((() =>
        {
            drops++;
        }, One), new SendPaceOptions { MinimumSendBytesPerSecond = 1_000, SendGracePeriod = TimeSpan.FromMilliseconds(200), Clock = clock });

        pace.Hand(10);
        clock.Advance(TimeSpan.FromSeconds(1));

        Assert.Equal(1, drops);
        Assert.True(pace.End().IsCompletedSuccessfully);
    }

    // spec 15.7
    [Fact]
    public void Loses_what_waits_with_another_once_and_nothing_where_none_waits_or_its_pace_stopped()
    {
        var clock = new FakeTimeProvider();
        var lates = new List<string>();

        SendPace Handed(string name, Func<long> unsent)
        {
            var pace = new SendPace((() =>
            {
                lates.Add(name);
            }, unsent), new SendPaceOptions { MinimumSendBytesPerSecond = 1_000, SendGracePeriod = TimeSpan.FromMilliseconds(1_500), Clock = clock });

            pace.Hand(10);

            return pace;
        }

        var waiting = Handed("waiting", One);
        var taken = Handed("taken", None);
        var stopped = Handed("stopped", One);

        stopped.Stop();

        foreach (var pace in new[] { waiting, taken, stopped, waiting })
        {
            pace.Lose();
        }

        // ! before any time passes, so that no deadline of its own says so
        Assert.Equal(["waiting"], lates);

        // judged no more, past its own deadline
        clock.Advance(TimeSpan.FromSeconds(3));
        Assert.Equal(["waiting"], lates);
    }

    [Fact]
    public void Judges_what_is_handed_as_a_tick_of_its_timer_finds_nothing_waiting()
    {
        var unsent = 0L;
        var lates = 0;
        SendPace? handing = null;

        long Unsent()
        {
            var read = unsent;

            // * a WebSocket's next message, handed as this one was read
            if (handing is { } next)
            {
                handing = null;
                unsent = 10;
                next.Hand(10);
            }

            return read;
        }

        var (pace, clock) = PaceOf((TimeSpan.FromMilliseconds(1_500), () =>
        {
            lates++;
        }, Unsent));

        pace.Hand(10);
        handing = pace;
        clock.Advance(TimeSpan.FromSeconds(1));
        clock.Advance(TimeSpan.FromSeconds(4));

        Assert.Equal(1, lates);
    }

    [Fact]
    public void Gives_every_answer_of_a_connection_its_one_queue_those_that_ask_at_once_among_them_and_another_connection_another()
    {
        var connection = new object();
        var queues = new SendQueue[64];

        Parallel.For(0, queues.Length, (index) =>
        {
            queues[index] = SendQueue.Of(connection);
        });

        Assert.Single(queues.Distinct());
        Assert.NotSame(queues[0], SendQueue.Of(new object()));
    }

    [Fact]
    public void Counts_none_of_the_time_what_it_judges_waits_behind_another_of_its_queue_and_judges_it_by_its_own_once_that_one_ends()
    {
        var clock = new FakeTimeProvider();
        var queue = new SendQueue();
        var lates = new List<string>();
        var isTaken = false;

        SendPace Paced(string name)
        {
            return new SendPace((() =>
            {
                lates.Add(name);
            }, () =>
            {
                return isTaken ? 0 : 1;
            }
            ), new SendPaceOptions { MinimumSendBytesPerSecond = 1_000, SendGracePeriod = TimeSpan.FromMilliseconds(1_500), Clock = clock, Queue = queue });
        }

        // 4,500 bytes take 4.5 s at the rate, and the two behind them have the grace alone
        Paced("first").Hand(4_500);
        Paced("second").Hand(10);
        Paced("third").Hand(10);
        clock.Advance(TimeSpan.FromSeconds(4));
        Assert.Empty(lates);
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(["first"], lates);

        // the second has its own 1.5 s from there, then the third its own
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(["first"], lates);
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(["first", "second"], lates);
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(["first", "second"], lates);

        // taken, it leaves its queue, and one handed then waits behind none
        isTaken = true;
        clock.Advance(TimeSpan.FromSeconds(1));
        isTaken = false;
        Paced("fourth").Hand(10);
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(["first", "second"], lates);
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(["first", "second", "fourth"], lates);
    }

    [Fact]
    public void Holds_none_at_a_rate_of_0_and_its_defaults_are_Kestrel_s_240_bytes_a_second_past_5_s()
    {
        var clock = new FakeTimeProvider();
        var pace = new SendPace((Never, One), new SendPaceOptions { MinimumSendBytesPerSecond = 0, SendGracePeriod = TimeSpan.FromMilliseconds(1), Clock = clock });

        pace.Hand(1_000_000);
        clock.Advance(TimeSpan.FromMinutes(1));
        Assert.Equal(
            (240, TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(30), 240, TimeSpan.FromSeconds(5)),
            (ServerBounds.MinimumSendBytesPerSecond, ServerBounds.SendGracePeriod, ServerBounds.HeadersTimeout, ServerBounds.MinimumBodyBytesPerSecond, ServerBounds.BodyGracePeriod));
    }

    [Fact]
    public void Holds_a_whole_number_above_0_or_from_0_where_0_holds_none_and_refuses_any_other_naming_its_option()
    {
        Assert.Equal((1L, 0L), (ServerBounds.AssertCount(("n", 1)), ServerBounds.AssertCountOrNone(("n", 0))));

        foreach (var (value, mayBeNone, refusal) in new (long, bool, string)[]
        {
            (0, false, "n is a whole number above 0, not 0"),
            (long.MinValue, false, $"n is a whole number above 0, not {long.MinValue}"),
            (-1, true, "n is a whole number, not -1"),
        })
        {
            var refused = Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return mayBeNone ? ServerBounds.AssertCountOrNone(("n", value)) : ServerBounds.AssertCount(("n", value));
            });

            Assert.Equal(("n", refusal), (refused.ParamName, refused.Message[..refusal.Length]));
        }
    }

    [Fact]
    public void Writes_a_refused_count_alike_in_every_culture()
    {
        var culture = CultureInfo.CurrentCulture;

        try
        {
            // * sv-SE writes a number under zero with its own minus sign, U+2212
            CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo("sv-SE");

            Assert.Equal("MaximumConnections is a whole number above 0, not -1 (Parameter 'MaximumConnections')", Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return new WebSocketTransportServer(new WebSocketTransportServerOptions { MaximumConnections = -1 });
            }).Message);
            Assert.Equal("MinimumSendBytesPerSecond is a whole number, not -1 (Parameter 'MinimumSendBytesPerSecond')", Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return new WebSocketTransportServer(new WebSocketTransportServerOptions { MinimumSendBytesPerSecond = -1 });
            }).Message);
        }
        finally
        {
            CultureInfo.CurrentCulture = culture;
        }
    }

    // spec 15.1, 15.12
    [Fact]
    public void Reports_a_connection_dropped_behind_its_pace_by_its_handle_naming_minimumSendBytesPerSecond_and_sendGracePeriod_with_their_values()
    {
        var dropped = ServerBounds.DroppedOf("type=HTTP;ip=192.0.2.9;ordinal=1", ServerBounds.LateOf((240, TimeSpan.FromSeconds(5))));

        Assert.IsType<IOException>(dropped);
        Assert.Equal(
            "type=HTTP;ip=192.0.2.9;ordinal=1 is dropped: what waits for its socket was not taken by its deadline, at minimumSendBytesPerSecond 240 past sendGracePeriod 5000 ms",
            dropped.Message);
    }

    // a clock whose timer ticks once more as it is disposed of, as a tick held up would come then
    private sealed class LateTickClock : FakeTimeProvider
    {
        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            return new LateTickTimer(base.CreateTimer(callback, state, dueTime, period), () =>
            {
                callback(state);
            });
        }
    }

    private sealed class LateTickTimer(ITimer timer, Action tick) : ITimer
    {
        private int _disposals;

        public bool Change(TimeSpan dueTime, TimeSpan period)
        {
            return timer.Change(dueTime, period);
        }

        public void Dispose()
        {
            timer.Dispose();

            if (Interlocked.Increment(ref _disposals) == 1)
            {
                tick();
            }
        }

        public ValueTask DisposeAsync()
        {
            Dispose();

            return ValueTask.CompletedTask;
        }
    }
}
