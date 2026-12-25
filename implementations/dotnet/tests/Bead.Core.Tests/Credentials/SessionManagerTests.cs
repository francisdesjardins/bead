using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary><see cref="SessionManager{TData}"/>: its tokens, its events, and its two timers.</summary>
public sealed class SessionManagerTests
{
    // constants

    private const string Handle = "type=WS;ip=127.0.0.1;port=50001;ordinal=1";
    private const string Other = "type=WS;ip=127.0.0.1;port=50002;ordinal=1";

    // helpers

    private static SessionToken TokenOf(byte value)
    {
        var bytes = new byte[SessionToken.Bytes];

        Array.Fill(bytes, value);

        return SessionToken.FromBytes(bytes);
    }

    private static SessionToken?[] SessionTokensOfBoth(SessionManager<string> sessions)
    {
        return [sessions.SessionTokenOf(Handle), sessions.SessionTokenOf(Other)];
    }

    // definition

    [Fact]
    public void A_session_s_timer_that_fired_behind_the_touch_that_restarted_it_reaches_nothing()
    {
        var clock = new RefusingTimerClock();
        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = clock });
        var reached = new List<string>();

        sessions.SessionInactivityTimeoutReached += (session) =>
        {
            reached.Add(session.ConnectionHandle);
        };
        sessions.Set(sessions.Create(Handle) with { SessionInactivityTimeout = TimeSpan.FromSeconds(1) });

        var fired = Assert.Single(clock.Callbacks);

        Assert.True(sessions.Touch(Handle));
        Assert.Equal(2, clock.Callbacks.Count);
        fired();

        Assert.Empty(reached);
        clock.Callbacks[1]();

        Assert.Equal([Handle], reached);
    }


    private sealed class RefusingTimerClock : TimeProvider
    {
        private readonly FakeTimeProvider _clock = new();
        private int _calls;

        internal int RefuseAt { get; set; } = -1;

        internal List<ObservedTimer> Timers { get; } = [];

        internal List<Action> Callbacks { get; } = [];

        public override DateTimeOffset GetUtcNow()
        {
            return _clock.GetUtcNow();
        }

        public override long GetTimestamp()
        {
            return _clock.GetTimestamp();
        }

        public override long TimestampFrequency
        {
            get
            {
                return _clock.TimestampFrequency;
            }
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            if (_calls++ == RefuseAt)
            {
                throw new InvalidOperationException("the clock refuses this timer");
            }

            var timer = new ObservedTimer(_clock.CreateTimer(callback, state, dueTime, period), dueTime);

            Timers.Add(timer);
            Callbacks.Add(() =>
            {
                callback(state);
            });

            return timer;
        }
    }

    private sealed class ObservedTimer : ITimer
    {
        private readonly ITimer _timer;

        internal ObservedTimer(ITimer timer, TimeSpan due)
        {
            _timer = timer;
            Due = due;
        }

        internal TimeSpan Due { get; }

        internal bool IsDisposed { get; private set; }

        public bool Change(TimeSpan dueTime, TimeSpan period)
        {
            return _timer.Change(dueTime, period);
        }

        public void Dispose()
        {
            IsDisposed = true;
            _timer.Dispose();
        }

        public async ValueTask DisposeAsync()
        {
            IsDisposed = true;
            await _timer.DisposeAsync();
        }
    }

    [Fact]
    public void A_timer_refusal_stores_no_session_and_cancels_every_timer_prepared_for_it()
    {
        foreach (var refuseAt in new[] { 0, 1 })
        {
            var clock = new RefusingTimerClock { RefuseAt = refuseAt };
            using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = clock });
            var told = new List<string>();

            sessions.Created += (_) =>
            {
                told.Add("created");
            };
            Assert.Equal("the clock refuses this timer", Assert.Throws<InvalidOperationException>(() =>
            {
                return sessions.Set(sessions.Create(Handle) with
                {
                    ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(10),
                    SessionInactivityTimeout = TimeSpan.FromMilliseconds(20),
                });
            }).Message);
            Assert.False(sessions.Has(Handle));
            Assert.Empty(sessions.GetAll());
            Assert.Empty(told);
            Assert.All(clock.Timers, (timer) =>
            {
                Assert.True(timer.IsDisposed);
            });
        }
    }

    [Fact]
    public void A_timer_refusal_keeps_a_stored_timeout_and_its_live_timer_and_tells_nothing()
    {
        foreach (var connection in new[] { true, false })
        {
            var clock = new RefusingTimerClock();
            using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = clock });
            var stored = sessions.Set(sessions.Create(Handle) with
            {
                ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(10),
                SessionInactivityTimeout = TimeSpan.FromMilliseconds(20),
            });
            var live = clock.Timers.ToArray();
            var told = new List<string>();

            sessions.ConnectionInactivityTimeoutChanged += (_) =>
            {
                told.Add("connection");
            };
            sessions.SessionInactivityTimeoutChanged += (_) =>
            {
                told.Add("session");
            };
            clock.RefuseAt = 2;

            Assert.Equal("the clock refuses this timer", Assert.Throws<InvalidOperationException>(() =>
            {
                if (connection)
                {
                    return sessions.UpdateConnectionInactivityTimeout(stored with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(30) });
                }

                return sessions.UpdateSessionInactivityTimeout(stored with { SessionInactivityTimeout = TimeSpan.FromMilliseconds(30) });
            }).Message);
            Assert.Equal(stored, sessions.Get(Handle));
            Assert.Equal(live, clock.Timers);
            Assert.All(live, (timer) =>
            {
                Assert.False(timer.IsDisposed);
            });
            Assert.Equal([TimeSpan.FromMilliseconds(10), TimeSpan.FromMilliseconds(20)], live.Select((timer) =>
            {
                return timer.Due;
            }));
            Assert.Empty(told);
        }
    }

    [Fact]
    public void Draws_a_token_none_holds_and_tells_one_from_another()
    {
        using var sessions = new SessionManager<string>();
        var held = TokenOf(7);

        sessions.Set(sessions.Create(Handle) with { SessionToken = held });

        var drawn = sessions.Set(sessions.Create(Other)).SessionToken!.Value;
        var bytes = new byte[16];

        drawn.CopyTo(bytes);
        Assert.False(drawn.FixedTimeEquals(held));
        Assert.True(drawn.FixedTimeEquals(drawn));
        Assert.Contains(bytes, (value) =>
        {
            return value != 0;
        });
    }

    [Fact]
    public void Draws_a_token_for_a_session_without_one_anew_each_time_and_keeps_one_given()
    {
        using var sessions = new SessionManager<string>();

        var first = sessions.Set(sessions.Create(Handle) with { Data = "ada" });
        var kept = sessions.Set(first with { Data = "bob" });
        var drawn = sessions.Set(sessions.Create(Handle) with { Data = "eve" });

        Assert.NotNull(first.SessionToken);
        Assert.Equal(first.SessionToken, kept.SessionToken);
        Assert.NotEqual(first.SessionToken, drawn.SessionToken);
        Assert.Equal(drawn.SessionToken, sessions.SessionTokenOf(Handle));
        Assert.Single(sessions.GetAll());
        Assert.Equal([Handle], sessions.ConnectionHandles());
    }

    [Fact]
    public void Gives_a_timeout_left_out_the_default()
    {
        using var sessions = new SessionManager<string>(new SessionManagerOptions { SessionInactivityTimeout = TimeSpan.FromSeconds(7) });

        var session = sessions.Set(sessions.Create(Handle) with { SessionInactivityTimeout = null });

        Assert.Equal(TimeSpan.FromSeconds(7), session.SessionInactivityTimeout);
        Assert.Equal(Timeout.InfiniteTimeSpan, session.ConnectionInactivityTimeout);
    }

    [Fact]
    public void Says_what_it_created_updated_changed_and_deleted()
    {
        using var sessions = new SessionManager<string>();

        var told = new List<string>();

        sessions.Created += (session) =>
        {
            told.Add($"created {session.Data}");
        };
        sessions.Updated += (session) =>
        {
            told.Add($"updated {session.Data}");
        };
        sessions.DataChanged += (change) =>
        {
            told.Add($"data {change.OldValue} to {change.NewValue}");
        };
        sessions.Deleted += (session) =>
        {
            told.Add($"deleted {session.Data}");
        };

        var session = sessions.Set(sessions.Create(Handle) with { Data = "ada" });

        sessions.Set(session);
        sessions.UpdateData(session with { Data = "bob" });
        sessions.Set(sessions.Create(Handle) with { Data = "eve" });

        Assert.True(sessions.Delete(Handle));
        Assert.False(sessions.Delete(Handle));
        Assert.Equal(["created ada", "data ada to bob", "updated eve", "deleted eve"], told);
    }

    [Fact]
    public void What_a_session_listener_throws_on_a_manager_no_server_holds_is_unseen_the_listeners_after_it_told_and_the_operation_and_its_timers_go_on()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var told = new List<string>();
        Action<Session<string>> throwing = (_) =>
        {
            throw new InvalidOperationException("a session listener that throws");
        };

        sessions.Created += throwing;
        sessions.Created += (_) =>
        {
            told.Add("created");
        };
        sessions.ConnectionInactivityTimeoutReached += throwing;
        sessions.ConnectionInactivityTimeoutReached += (_) =>
        {
            told.Add("connection");
        };
        sessions.SessionInactivityTimeoutReached += throwing;
        sessions.SessionInactivityTimeoutReached += (_) =>
        {
            told.Add("session");
        };

        var stored = sessions.Set(sessions.Create(Handle) with
        {
            ConnectionInactivityTimeout = TimeSpan.FromSeconds(1),
            SessionInactivityTimeout = TimeSpan.FromSeconds(2),
        });

        Assert.Equal(stored, sessions.Get(Handle));
        time.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(["created", "connection"], told);

        // each timer goes on past the throw of the other's listener, and starts anew
        Assert.True(sessions.Touch(Handle));
        time.Advance(TimeSpan.FromSeconds(1));
        time.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(["created", "connection", "connection", "session"], told);
    }

    // debugging 2.2's cost, held for the sessions' events: a change nobody hears builds nothing
    [Fact]
    public void Allocates_nothing_for_a_change_nobody_listens_to()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        // the least a touch that moves the millisecond allocates, over 16 rounds: the runtime's own
        // allocations come and go
        long Allocated()
        {
            var least = long.MaxValue;

            for (var round = 0; round < 16; round += 1)
            {
                time.Advance(TimeSpan.FromMilliseconds(1));

                var before = GC.GetAllocatedBytesForCurrentThread();

                sessions.Touch(Handle);
                least = Math.Min(least, GC.GetAllocatedBytesForCurrentThread() - before);
            }

            return least;
        }

        var told = 0;
        Action<SessionChange<string, DateTimeOffset>> listener = (_) =>
        {
            told += 1;
        };

        sessions.Set(sessions.Create(Handle));

        var unheard = Allocated();

        sessions.LastActivityChanged += listener;

        var heard = Allocated();

        sessions.LastActivityChanged -= listener;
        Assert.Equal(unheard, Allocated());
        Assert.True(unheard < heard, $"{unheard} bytes unheard, {heard} heard");
        Assert.Equal(16, told);
    }

    [Fact]
    public void Reaches_its_timeouts_unless_its_connection_speaks_which_starts_both_anew()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var reached = new List<string>();

        sessions.ConnectionInactivityTimeoutReached += (_) =>
        {
            reached.Add("connection");
        };
        sessions.SessionInactivityTimeoutReached += (_) =>
        {
            reached.Add("session");
        };
        sessions.Set(sessions.Create(Handle) with
        {
            ConnectionInactivityTimeout = TimeSpan.FromSeconds(5),
            SessionInactivityTimeout = TimeSpan.FromSeconds(2),
        });

        time.Advance(TimeSpan.FromSeconds(1));
        Assert.True(sessions.Touch(Handle));
        time.Advance(TimeSpan.FromSeconds(1.5));
        Assert.Empty(reached);
        time.Advance(TimeSpan.FromSeconds(0.5));
        Assert.Equal(["session"], reached);

        // past the connection's first due, nothing more: its timer started anew too
        time.Advance(TimeSpan.FromSeconds(2.5));
        Assert.Equal(["session"], reached);
        time.Advance(TimeSpan.FromSeconds(0.5));
        Assert.Equal(["session", "connection"], reached);
        Assert.False(sessions.Touch(Other));
    }

    [Fact]
    public void Says_what_each_timeout_changed_to_and_from_and_reaches_it()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var changed = new List<(string Timer, Session<string> Session, TimeSpan Timeout, TimeSpan Old)>();
        var reached = new List<string>();

        sessions.ConnectionInactivityTimeoutChanged += (change) =>
        {
            changed.Add(("connection", change.Session, change.NewValue, change.OldValue));
        };
        sessions.SessionInactivityTimeoutChanged += (change) =>
        {
            changed.Add(("session", change.Session, change.NewValue, change.OldValue));
        };
        sessions.ConnectionInactivityTimeoutReached += (_) =>
        {
            reached.Add("connection");
        };
        sessions.SessionInactivityTimeoutReached += (_) =>
        {
            reached.Add("session");
        };

        var session = sessions.Set(sessions.Create(Handle));
        var connection = sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = TimeSpan.FromSeconds(3) });

        // the same timeout again says nothing
        sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = TimeSpan.FromSeconds(3) });

        var stored = sessions.UpdateSessionInactivityTimeout(session with { SessionInactivityTimeout = TimeSpan.FromSeconds(2) });

        Assert.Equal(
            [
                ("connection", connection!, TimeSpan.FromSeconds(3), Timeout.InfiniteTimeSpan),
                ("session", stored!, TimeSpan.FromSeconds(2), Timeout.InfiniteTimeSpan),
            ],
            changed);
        Assert.Equal(TimeSpan.FromSeconds(3), stored!.ConnectionInactivityTimeout);
        time.Advance(TimeSpan.FromSeconds(2));
        Assert.Equal(["session"], reached);
        time.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(["session", "connection"], reached);
        Assert.Null(sessions.UpdateConnectionInactivityTimeout(sessions.Create(Other)));
        Assert.Null(sessions.UpdateSessionInactivityTimeout(sessions.Create(Other)));
    }

    [Fact]
    public void Stamps_activity_as_a_touch_does_and_says_so_once_a_millisecond()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var changed = new List<(Session<string> Session, DateTimeOffset LastActivity, DateTimeOffset Old)>();

        sessions.LastActivityChanged += (change) =>
        {
            changed.Add((change.Session, change.NewValue, change.OldValue));
        };

        var session = sessions.Set(sessions.Create(Handle));

        time.Advance(TimeSpan.FromMilliseconds(1));

        var stamped = sessions.UpdateLastActivity(session);

        // half a millisecond later, stamped but not said; a millisecond later, said from that stamp
        time.Advance(TimeSpan.FromMilliseconds(0.5));
        Assert.True(sessions.Touch(Handle));

        var unsaid = sessions.Get(Handle)!.LastActivity;

        time.Advance(TimeSpan.FromMilliseconds(1));
        Assert.True(sessions.Touch(Handle));

        Assert.Equal(
            [
                (stamped!, session.LastActivity + TimeSpan.FromMilliseconds(1), session.LastActivity),
                (sessions.Get(Handle)!, time.GetUtcNow(), unsaid),
            ],
            changed);
        Assert.Equal(session.LastActivity + TimeSpan.FromMilliseconds(1.5), unsaid);
        Assert.Null(sessions.UpdateLastActivity(sessions.Create(Other)));
    }

    [Fact]
    public void UpdateData_stores_a_copy_and_emits_dataChanged_with_the_new_and_old_values()
    {
        using var sessions = new SessionManager<string>();

        var changed = new List<SessionChange<string, string?>>();

        sessions.DataChanged += (change) =>
        {
            changed.Add(change);
        };

        var session = sessions.GetOrElseSet(Handle);
        var given = session with { Data = "guest" };
        var stored = sessions.UpdateData(given);

        // * a record of its own, its data the one given, as the TypeScript side stores a clone
        Assert.NotSame(given, stored);
        Assert.Equal("guest", sessions.Get(Handle)!.Data);
        Assert.Equal("guest", stored!.Data);
        Assert.Equal([new SessionChange<string, string?> { Session = stored, NewValue = "guest", OldValue = null }], changed);
    }

    [Fact]
    public void UpdateConnectionInactivityTimeout_stores_the_timeout_emits_its_change_and_arms_the_timer()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var changed = new List<SessionChange<string, TimeSpan>>();
        var reached = new List<Session<string>>();

        sessions.ConnectionInactivityTimeoutChanged += (change) =>
        {
            changed.Add(change);
        };

        var session = sessions.GetOrElseSet(Handle);
        var stored = sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(30) });

        sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(30) });

        Assert.Equal(
            [new SessionChange<string, TimeSpan> { Session = stored!, NewValue = TimeSpan.FromMilliseconds(30), OldValue = Timeout.InfiniteTimeSpan }],
            changed);
        Assert.Equal(Timeout.InfiniteTimeSpan, stored!.SessionInactivityTimeout);

        sessions.ConnectionInactivityTimeoutReached += (reaching) =>
        {
            reached.Add(reaching);
        };
        time.Advance(TimeSpan.FromMilliseconds(29));
        Assert.Empty(reached);
        time.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal([session.SessionToken], reached.Select((reaching) =>
        {
            return reaching.SessionToken;
        }));
    }

    [Fact]
    public void UpdateSessionInactivityTimeout_stores_the_timeout_emits_its_change_and_arms_the_timer()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var changed = new List<SessionChange<string, TimeSpan>>();
        var reached = new List<Session<string>>();

        sessions.SessionInactivityTimeoutChanged += (change) =>
        {
            changed.Add(change);
        };

        var session = sessions.GetOrElseSet(Handle);
        var stored = sessions.UpdateSessionInactivityTimeout(session with { SessionInactivityTimeout = TimeSpan.FromMilliseconds(30) });

        Assert.Equal(
            [new SessionChange<string, TimeSpan> { Session = stored!, NewValue = TimeSpan.FromMilliseconds(30), OldValue = Timeout.InfiniteTimeSpan }],
            changed);
        Assert.Equal(Timeout.InfiniteTimeSpan, stored!.ConnectionInactivityTimeout);

        sessions.SessionInactivityTimeoutReached += (reaching) =>
        {
            reached.Add(reaching);
        };
        time.Advance(TimeSpan.FromMilliseconds(29));
        Assert.Empty(reached);
        time.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal([session.SessionToken], reached.Select((reaching) =>
        {
            return reaching.SessionToken;
        }));
    }

    [Fact]
    public void Activity_restarts_both_timers_on_its_clock_and_emits_lastActivityChanged()
    {
        var start = new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
        var time = new FakeTimeProvider(start);
        var clock = new RecordingClock(time);

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = clock });

        var changed = new List<SessionChange<string, DateTimeOffset>>();
        var connectionReached = 0;
        var sessionReached = 0;

        sessions.LastActivityChanged += (change) =>
        {
            changed.Add(change);
        };
        sessions.ConnectionInactivityTimeoutReached += (_) =>
        {
            connectionReached += 1;
        };
        sessions.SessionInactivityTimeoutReached += (_) =>
        {
            sessionReached += 1;
        };

        var session = sessions.GetOrElseSet(Handle);
        var delay = TimeSpan.FromMilliseconds(200);

        sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = delay });
        sessions.UpdateSessionInactivityTimeout(session with { SessionInactivityTimeout = delay });

        // a later millisecond, so the activity is a change
        time.Advance(TimeSpan.FromMilliseconds(5));

        var stored = sessions.UpdateLastActivity(session);

        Assert.Equal(
            [new SessionChange<string, DateTimeOffset> { Session = stored!, NewValue = start + TimeSpan.FromMilliseconds(5), OldValue = start }],
            changed);
        Assert.Equal(start + TimeSpan.FromMilliseconds(5), stored!.LastActivity);

        // the first two armed by the timeouts, two more of the same delay by the activity
        Assert.Equal(Enumerable.Repeat(delay, 4), clock.Armed);
        time.Advance(TimeSpan.FromMilliseconds(199));
        Assert.Equal((0, 0), (connectionReached, sessionReached));
        time.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal((1, 1), (connectionReached, sessionReached));
    }

    [Fact]
    public void Activity_within_the_same_millisecond_restarts_both_timers_and_emits_nothing()
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero));
        var clock = new RecordingClock(time);
        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = clock });
        var changed = 0;
        var connectionReached = 0;
        var sessionReached = 0;

        sessions.LastActivityChanged += (_) =>
        {
            changed += 1;
        };
        sessions.ConnectionInactivityTimeoutReached += (_) =>
        {
            connectionReached += 1;
        };
        sessions.SessionInactivityTimeoutReached += (_) =>
        {
            sessionReached += 1;
        };
        var session = sessions.GetOrElseSet(Handle);
        var delay = TimeSpan.FromMilliseconds(200);

        sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = delay });
        sessions.UpdateSessionInactivityTimeout(session with { SessionInactivityTimeout = delay });
        time.Advance(TimeSpan.FromMilliseconds(1));
        Assert.True(sessions.Touch(Handle));
        Assert.True(sessions.Touch(Handle));
        Assert.Equal(Enumerable.Repeat(delay, 6), clock.Armed);
        Assert.Equal(1, changed);
        time.Advance(TimeSpan.FromMilliseconds(199));
        Assert.Equal((0, 0), (connectionReached, sessionReached));
        time.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal((1, 1), (connectionReached, sessionReached));
    }

    [Fact]
    public void Takes_an_infinite_default_for_never_and_finds_data_alike_by_the_comparer_given()
    {
        using var sessions = new SessionManager<List<string>>(new SessionManagerOptions
        {
            DataComparer = new SequenceComparer(),
            SessionInactivityTimeout = Timeout.InfiniteTimeSpan,
        });

        var told = new List<string>();

        sessions.Updated += (_) =>
        {
            told.Add("updated");
        };
        sessions.DataChanged += (_) =>
        {
            told.Add("data");
        };

        var session = sessions.Set(sessions.Create(Handle) with { Data = ["ada"], SessionInactivityTimeout = null });

        Assert.Equal(Timeout.InfiniteTimeSpan, session.SessionInactivityTimeout);

        // a list of the same names is alike, though another list: nothing changed
        sessions.Set(session with { Data = ["ada"] });
        sessions.UpdateData(session with { Data = ["ada"] });
        Assert.Empty(told);
        sessions.UpdateData(session with { Data = ["bob"] });
        Assert.Equal(["data"], told);
    }

    [Fact]
    public void Says_nothing_of_a_session_timeout_given_the_one_it_has()
    {
        using var sessions = new SessionManager<string>();

        var changed = 0;

        sessions.SessionInactivityTimeoutChanged += (_) =>
        {
            changed += 1;
        };

        var session = sessions.Set(sessions.Create(Handle) with { SessionInactivityTimeout = TimeSpan.FromSeconds(2) });

        Assert.Equal(session, sessions.UpdateSessionInactivityTimeout(session));
        Assert.Equal(0, changed);
    }

    [Fact]
    public void Stops_its_timers_with_a_session_deleted_and_stores_nothing_once_disposed()
    {
        var time = new FakeTimeProvider();
        var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });
        var reached = 0;
        var deleted = new List<Session<string>>();

        sessions.Deleted += (session) =>
        {
            deleted.Add(session);
        };

        sessions.SessionInactivityTimeoutReached += (_) =>
        {
            reached += 1;
        };
        var stored = sessions.Set(sessions.Create(Handle) with { SessionInactivityTimeout = TimeSpan.FromSeconds(1) });
        Assert.True(sessions.Delete(Handle));
        Assert.Equal([stored], deleted);
        Assert.False(sessions.Delete(Other));
        Assert.Equal(0, sessions.Gauges().Counts["timedConnections"]);
        time.Advance(TimeSpan.FromSeconds(2));
        Assert.Equal(0, reached);
        sessions.Dispose();
        Assert.Throws<DisconnectException>(() =>
        {
            return sessions.Set(sessions.Create(Handle));
        });
    }

    [Fact]
    public void Create_makes_a_session_without_storing_it_no_token_no_timeout_no_data()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        Assert.Equal(
            new Session<string>
            {
                ConnectionHandle = Handle,
                ConnectionInactivityTimeout = Timeout.InfiniteTimeSpan,
                Data = null,
                LastActivity = time.GetUtcNow(),
                SessionInactivityTimeout = Timeout.InfiniteTimeSpan,
                SessionToken = null,
            },
            sessions.Create(Handle));
        Assert.False(sessions.Has(Handle));
    }

    [Fact]
    public void Set_draws_a_token_emits_created_and_leaves_the_session_it_was_given_alone()
    {
        using var sessions = new SessionManager<string>();

        var created = new List<Session<string>>();

        sessions.Created += (session) =>
        {
            created.Add(session);
        };

        var draft = sessions.Create(Handle);
        var stored = sessions.Set(draft);

        Assert.True(SessionToken.IsSessionToken(stored.SessionToken.ToString()));
        Assert.Null(draft.SessionToken);
        Assert.Equal([stored], created);
        Assert.True(sessions.Has(Handle));
    }

    [Fact]
    public void Set_emits_updated_when_it_replaces_a_different_session_and_nothing_for_the_same()
    {
        using var sessions = new SessionManager<string>();

        var updated = new List<Session<string>>();

        sessions.Updated += (session) =>
        {
            updated.Add(session);
        };

        var stored = sessions.Set(sessions.Create(Handle));

        sessions.Set(stored);
        Assert.Empty(updated);

        var changed = sessions.Set(stored with { Data = "guest" });

        Assert.Equal([changed], updated);
        Assert.Equal(stored.SessionToken, changed.SessionToken);
    }

    [Fact]
    public void Draws_tokens_the_wire_can_carry_each_its_own()
    {
        using var sessions = new SessionManager<string>();

        var drawn = new HashSet<SessionToken?>();

        for (var connection = 0; connection < 200; connection += 1)
        {
            drawn.Add(sessions.Set(sessions.Create($"type=WS;ip=127.0.0.1;port={connection};ordinal=1")).SessionToken);
        }

        Assert.Equal(200, drawn.Count);
        Assert.All(drawn, (token) =>
        {
            Assert.True(SessionToken.IsSessionToken(token.ToString()));
        });
    }

    [Fact]
    public void A_token_given_to_set_must_be_one_and_belong_to_no_other_connection_or_nothing_is_stored()
    {
        using var sessions = new SessionManager<string>();

        var first = sessions.GetOrElseSet(Handle);

        // a SessionToken spells no malformed text, which SessionTokenTests refuses as it parses: the
        // default, which is no token, is what is left to refuse here
        Assert.Throws<ArgumentException>(() =>
        {
            return sessions.Set(sessions.Create(Other) with { SessionToken = default(SessionToken) });
        });
        Assert.Throws<ArgumentException>(() =>
        {
            return sessions.Set(sessions.Create(Other) with { SessionToken = first.SessionToken });
        });
        Assert.False(sessions.Has(Other));
        Assert.Equal([first.SessionToken, null], SessionTokensOfBoth(sessions));

        // its own token, stored again, is still its own
        Assert.Equal(first.SessionToken, sessions.Set(first with { Data = "x" }).SessionToken);
        Assert.Equal(TokenOf(3), sessions.Set(sessions.Create(Other) with { SessionToken = TokenOf(3) }).SessionToken);
    }

    [Fact]
    public void A_token_is_free_again_once_its_session_is_deleted_or_replaced()
    {
        using var sessions = new SessionManager<string>();

        var deleted = sessions.GetOrElseSet(Handle);

        sessions.Delete(Handle);
        Assert.Equal(
            deleted.SessionToken,
            sessions.Set(sessions.Create(Other) with { SessionToken = deleted.SessionToken }).SessionToken);

        var replaced = sessions.GetOrElseSet(Handle);

        sessions.Set(sessions.Create(Handle));
        sessions.Delete(Other);
        Assert.Equal(
            replaced.SessionToken,
            sessions.Set(sessions.Create(Other) with { SessionToken = replaced.SessionToken }).SessionToken);
    }

    [Fact]
    public void Keeps_each_connection_to_its_token_through_every_change_and_no_update_changes_it()
    {
        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = new FakeTimeProvider() });

        var session = sessions.Set(sessions.Create(Handle) with { SessionToken = TokenOf(1) });

        sessions.UpdateData(session with { Data = "guest" });
        sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = TimeSpan.FromSeconds(5) });
        sessions.UpdateSessionInactivityTimeout(session with { SessionInactivityTimeout = TimeSpan.FromSeconds(5) });
        sessions.UpdateLastActivity(session);
        sessions.Touch(Handle);
        Assert.Equal([TokenOf(1), null], SessionTokensOfBoth(sessions));
        Assert.Equal(TokenOf(1), sessions.Get(Handle)!.SessionToken);

        // what an update is handed says nothing of the token
        sessions.UpdateData(session with { SessionToken = TokenOf(2) });
        Assert.Equal(TokenOf(1), sessions.Get(Handle)!.SessionToken);

        sessions.Set(sessions.Get(Handle)! with { SessionToken = TokenOf(2) });
        Assert.Equal([TokenOf(2), null], SessionTokensOfBoth(sessions));

        // the token it let go of is free for another
        sessions.Set(sessions.Create(Other) with { SessionToken = TokenOf(1) });
        Assert.Equal([TokenOf(2), TokenOf(1)], SessionTokensOfBoth(sessions));
    }

    [Fact]
    public void GetOrElseSet_stores_a_session_once_then_returns_it()
    {
        using var sessions = new SessionManager<string>();

        var created = 0;

        sessions.Created += (_) =>
        {
            created += 1;
        };

        var session = sessions.GetOrElseSet(Handle);

        Assert.Equal(session.SessionToken, sessions.GetOrElseSet(Handle).SessionToken);
        Assert.Equal(1, created);
    }

    [Fact]
    public void GetAll_ConnectionHandles_and_Has_list_what_is_stored()
    {
        using var sessions = new SessionManager<string>();

        sessions.GetOrElseSet(Handle);
        sessions.GetOrElseSet(Other);

        // kept by dictionaries, which promise no order
        Assert.Equal([Handle, Other], sessions.ConnectionHandles().Order(StringComparer.Ordinal));
        Assert.Equal(
            [Handle, Other],
            sessions.GetAll().Select((session) =>
            {
                return session.ConnectionHandle;
            }).Order(StringComparer.Ordinal));
        Assert.True(sessions.Has(Other));
        Assert.Null(sessions.Get("type=WS;ip=127.0.0.1;port=1;ordinal=1"));
    }

    [Fact]
    public void Every_update_of_a_connection_with_no_session_is_null()
    {
        using var sessions = new SessionManager<string>();

        var session = sessions.Create(Handle);

        Assert.Null(sessions.UpdateConnectionInactivityTimeout(session));
        Assert.Null(sessions.UpdateData(session));
        Assert.Null(sessions.UpdateLastActivity(session));
        Assert.Null(sessions.UpdateSessionInactivityTimeout(session));
    }

    [Fact]
    public void UpdateData_emits_nothing_for_equal_data()
    {
        using var sessions = new SessionManager<string>();

        var changed = 0;

        sessions.DataChanged += (_) =>
        {
            changed += 1;
        };

        var session = sessions.GetOrElseSet(Handle);

        // the TypeScript side compares data deep; this side by its equality, a record's by value
        sessions.UpdateData(session with { Data = "guest" });
        sessions.UpdateData(session with { Data = "guest" });
        Assert.Equal(1, changed);
    }

    [Fact]
    public void A_timeout_left_out_takes_the_default_the_manager_s_own_or_its_options()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });
        using var tuned = new SessionManager<string>(new SessionManagerOptions
        {
            ConnectionInactivityTimeout = TimeSpan.FromSeconds(1),
            SessionInactivityTimeout = TimeSpan.FromSeconds(2),
            Clock = time,
        });

        var session = sessions.GetOrElseSet(Handle);
        var tunedSession = tuned.GetOrElseSet(Handle);

        Assert.Equal(
            Timeout.InfiniteTimeSpan,
            sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = null })!.ConnectionInactivityTimeout);
        Assert.Equal(
            Timeout.InfiniteTimeSpan,
            sessions.UpdateSessionInactivityTimeout(session with { SessionInactivityTimeout = null })!.SessionInactivityTimeout);
        Assert.Equal(
            TimeSpan.FromSeconds(1),
            tuned.UpdateConnectionInactivityTimeout(tunedSession with { ConnectionInactivityTimeout = null })!.ConnectionInactivityTimeout);
        Assert.Equal(
            TimeSpan.FromSeconds(2),
            tuned.UpdateSessionInactivityTimeout(tunedSession with { SessionInactivityTimeout = null })!.SessionInactivityTimeout);
    }

    [Fact]
    public void Set_takes_the_default_for_a_timeout_left_out_never_which_arms_no_timer()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var reached = 0;

        sessions.ConnectionInactivityTimeoutReached += (_) =>
        {
            reached += 1;
        };

        var stored = sessions.Set(sessions.Create(Handle) with { ConnectionInactivityTimeout = null });

        time.Advance(Clocks.LongestTimer);
        Assert.Equal(
            (Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan),
            (stored.ConnectionInactivityTimeout, new SessionManagerOptions().ConnectionInactivityTimeout));
        Assert.Equal(0, reached);
    }

    [Fact]
    public void A_session_built_without_naming_its_timeouts_holds_both_without_end_as_one_made_by_create_does()
    {
        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = new FakeTimeProvider() });

        var built = sessions.Set(new Session<string> { ConnectionHandle = Handle });
        var created = sessions.Set(sessions.Create(Other));
        var defaults = new SessionManagerOptions();

        Assert.Equal<(TimeSpan?, TimeSpan?)>(
            (Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan),
            (built.ConnectionInactivityTimeout, built.SessionInactivityTimeout));
        Assert.Equal<(TimeSpan?, TimeSpan?)>(
            (Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan),
            (created.ConnectionInactivityTimeout, created.SessionInactivityTimeout));
        Assert.Equal(
            (Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan),
            (defaults.ConnectionInactivityTimeout, defaults.SessionInactivityTimeout));
    }

    // not -1 ms, which is .NET's infinite timeout; 2³¹ ms, one past what JavaScript's timers hold
    [Theory]
    [InlineData(0)]
    [InlineData(-5)]
    [InlineData(0.5)]
    [InlineData(2_147_483_648)]
    public void A_default_that_is_not_a_timeout_is_refused(double milliseconds)
    {
        var timeout = TimeSpan.FromMilliseconds(milliseconds);

        Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return new SessionManager<string>(new SessionManagerOptions { ConnectionInactivityTimeout = timeout });
        });
        Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return new SessionManager<string>(new SessionManagerOptions { SessionInactivityTimeout = timeout });
        });
    }

    [Fact]
    public void A_negative_timeout_is_refused_and_nothing_is_stored()
    {
        using var sessions = new SessionManager<string>();

        var session = sessions.GetOrElseSet(Handle);

        // not -1 ms, which is .NET's infinite timeout
        var negative = TimeSpan.FromMilliseconds(-5);

        Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return sessions.Set(sessions.Create(Other) with { SessionInactivityTimeout = negative });
        });
        Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = negative });
        });
        Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return sessions.UpdateSessionInactivityTimeout(session with { SessionInactivityTimeout = negative });
        });
        Assert.False(sessions.Has(Other));
        Assert.Equal(session, sessions.Get(Handle));
    }

    [Fact]
    public void The_session_a_timer_reaches_is_the_one_stored_when_it_fires()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var reached = new List<string?>();

        sessions.SessionInactivityTimeoutReached += (session) =>
        {
            reached.Add(session.Data);
        };

        var session = sessions.GetOrElseSet(Handle);

        sessions.UpdateSessionInactivityTimeout(session with { SessionInactivityTimeout = TimeSpan.FromMilliseconds(30) });
        sessions.UpdateData(session with { Data = "later" });
        time.Advance(TimeSpan.FromMilliseconds(30));
        Assert.Equal(["later"], reached);
    }

    [Fact]
    public void Infinite_stops_a_running_timer()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var reached = 0;

        sessions.ConnectionInactivityTimeoutReached += (_) =>
        {
            reached += 1;
        };

        var session = sessions.GetOrElseSet(Handle);

        sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(20) });
        sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = Timeout.InfiniteTimeSpan });
        time.Advance(TimeSpan.FromMilliseconds(60));
        Assert.Equal(0, reached);
    }

    [Fact]
    public async Task A_timeout_longer_than_a_timer_holds_is_refused_and_nothing_is_stored_the_longest_one_fires_at_its_due()
    {
        var time = new SteppingClock(DateTimeOffset.UnixEpoch);

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var reached = 0;

        sessions.ConnectionInactivityTimeoutReached += (_) =>
        {
            reached += 1;
        };

        var session = sessions.Set(sessions.Create(Handle) with { SessionInactivityTimeout = TimeSpan.FromMilliseconds(1_000) });

        // 2³¹ ms, one past what JavaScript's timers hold
        var longer = Clocks.LongestTimer + TimeSpan.FromMilliseconds(1);

        Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return sessions.Set(sessions.Create(Other) with { ConnectionInactivityTimeout = longer });
        });
        Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = longer });
        });
        Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return sessions.UpdateSessionInactivityTimeout(session with { SessionInactivityTimeout = longer });
        });
        Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            sessions.ResetConnectionInactivityTimeout(session, longer);
        });
        Assert.Equal(
            "a session inactivity timeout is a number of milliseconds from 1 to 2147483647, or infinite for never, not 2147483648 (Parameter 'timeout')",
            Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                sessions.ResetSessionInactivityTimeout(session, longer);
            }).Message);
        Assert.False(sessions.Has(Other));
        Assert.Equal(session, sessions.Get(Handle));
        Assert.Equal([TimeSpan.FromMilliseconds(1_000)], time.Dues());

        sessions.ResetConnectionInactivityTimeout(session, Clocks.LongestTimer);
        sessions.ResetSessionInactivityTimeout(session, Timeout.InfiniteTimeSpan);
        Assert.Equal([Clocks.LongestTimer], time.Dues());
        await time.Advance(Clocks.LongestTimer - TimeSpan.FromMilliseconds(1));
        Assert.Equal(0, reached);
        await time.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal(1, reached);
    }

    [Fact]
    public void A_reset_for_a_connection_with_no_session_arms_nothing()
    {
        var time = new SteppingClock(DateTimeOffset.UnixEpoch);

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        sessions.ResetConnectionInactivityTimeout(sessions.Create(Handle), TimeSpan.FromMilliseconds(10));
        sessions.ResetSessionInactivityTimeout(sessions.Create(Handle), TimeSpan.FromMilliseconds(10));

        Assert.Empty(time.Dues());
        Assert.Equal(0, sessions.Gauges().Counts["timedConnections"]);
    }

    [Fact]
    public void Runs_on_the_clock_its_options_give_the_platform_s_when_none()
    {
        var time = new FakeTimeProvider();

        using var given = new SessionManager<string>(new SessionManagerOptions { Clock = time });
        using var none = new SessionManager<string>();

        Assert.Same(time, given.Clock);
        Assert.Same(TimeProvider.System, none.Clock);
        Assert.Equal(time.GetUtcNow(), given.Create(Handle).LastActivity);
    }

    [Fact]
    public void The_activity_it_reports_reads_the_wall_clock_which_a_clock_set_by_hand_moves_alone()
    {
        var start = new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
        var time = new SteppingClock(start);

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var changed = new List<(DateTimeOffset LastActivity, DateTimeOffset Old)>();

        sessions.LastActivityChanged += (change) =>
        {
            changed.Add((change.NewValue, change.OldValue));
        };
        sessions.Set(sessions.Create(Handle) with { SessionInactivityTimeout = TimeSpan.FromMilliseconds(200) });
        time.Wall(TimeSpan.FromDays(-1));
        Assert.True(sessions.Touch(Handle));

        // back a day, the instant reported with it; the timer counts its 200 ms all the same
        Assert.Equal([(start - TimeSpan.FromDays(1), start)], changed);
        Assert.Equal([TimeSpan.FromMilliseconds(200)], time.Dues());
        Assert.Same(time, sessions.Clock);
    }

    [Fact]
    public void SessionTokenOf_gives_the_token_the_router_announces_to_a_connection_none_without_a_session()
    {
        using var sessions = new SessionManager<string>();

        var stored = sessions.Set(sessions.Create(Handle) with { SessionToken = TokenOf(42) });

        Assert.Equal([TokenOf(42), null], SessionTokensOfBoth(sessions));
        sessions.Delete(stored.ConnectionHandle);
        Assert.Equal([null, null], SessionTokensOfBoth(sessions));
    }

    [Fact]
    public void A_session_stored_with_a_token_of_its_own_gets_its_timers_all_the_same()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var reached = new List<SessionToken?>();

        sessions.ConnectionInactivityTimeoutReached += (session) =>
        {
            reached.Add(session.SessionToken);
        };

        var session = sessions.Set(sessions.Create(Other) with { SessionToken = TokenOf(7) });

        sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(20) });
        time.Advance(TimeSpan.FromMilliseconds(20));
        Assert.Equal([TokenOf(7)], reached);
    }

    [Fact]
    public void A_new_session_set_on_a_connection_stops_the_timers_of_the_one_it_replaces()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var reached = 0;

        sessions.ConnectionInactivityTimeoutReached += (_) =>
        {
            reached += 1;
        };

        var session = sessions.GetOrElseSet(Handle);

        sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(20) });
        sessions.Set(sessions.Create(Handle));
        time.Advance(TimeSpan.FromMilliseconds(60));
        Assert.Equal(0, reached);
    }

    [Fact]
    public void Set_keeps_the_timers_in_step_with_the_timeouts_it_stores()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var reached = new List<Session<string>>();

        sessions.ConnectionInactivityTimeoutReached += (session) =>
        {
            reached.Add(session);
        };

        var running = sessions.GetOrElseSet(Handle);

        // a timeout set to infinite stops the timer that was running
        sessions.UpdateConnectionInactivityTimeout(running with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(20) });
        sessions.Set(sessions.Get(Handle)! with { ConnectionInactivityTimeout = Timeout.InfiniteTimeSpan });

        // a new session with a timeout of its own is armed with it
        var armed = sessions.Set(sessions.Create(Other) with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(20) });

        time.Advance(TimeSpan.FromMilliseconds(80));
        Assert.Equal([armed], reached);
    }

    [Fact]
    public void A_new_session_with_the_timeout_of_the_one_it_replaces_is_armed_anew()
    {
        var time = new FakeTimeProvider();

        using var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });

        var reached = new List<SessionToken?>();

        sessions.ConnectionInactivityTimeoutReached += (session) =>
        {
            reached.Add(session.SessionToken);
        };

        var session = sessions.GetOrElseSet(Handle);

        sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(30) });
        time.Advance(TimeSpan.FromMilliseconds(20));

        var replacing = sessions.Set(sessions.Create(Handle) with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(30) });

        // past the deadline of the timer it replaced, short of its own
        time.Advance(TimeSpan.FromMilliseconds(10));
        Assert.Empty(reached);
        time.Advance(TimeSpan.FromMilliseconds(20));
        Assert.Equal([replacing.SessionToken], reached);
    }

    [Fact]
    public void Dispose_stops_every_timer_and_forgets_every_session_without_events()
    {
        var time = new FakeTimeProvider();
        var sessions = new SessionManager<string>(new SessionManagerOptions { Clock = time });
        var told = new List<string>();

        sessions.Deleted += (_) =>
        {
            told.Add("deleted");
        };
        sessions.SessionInactivityTimeoutReached += (_) =>
        {
            told.Add("reached");
        };

        var session = sessions.GetOrElseSet(Handle);

        sessions.UpdateSessionInactivityTimeout(session with { SessionInactivityTimeout = TimeSpan.FromMilliseconds(20) });
        sessions.Dispose();
        Assert.Empty(sessions.ConnectionHandles());
        Assert.Equal(0, sessions.Gauges().Counts["timedConnections"]);
        time.Advance(TimeSpan.FromMilliseconds(60));
        Assert.Empty(told);
    }

    [Fact]
    public void Draws_a_token_again_when_all_zero_or_in_use()
    {
        // its TypeScript twin, identifiers.test.ts's "are drawn again when all zero, or in use", draws
        // through the shared identifiers, a module this side does not have: its draw is the session
        // manager's own
        var fills = new Queue<byte>([0, 0, 1, 1, 2]);

        using var sessions = new SessionManager<string>(new SessionManagerOptions
        {
            Fill = (bytes) =>
            {
                bytes.Fill(fills.TryDequeue(out var value) ? value : (byte)3);
            },
        });

        sessions.Set(sessions.Create(Other) with { SessionToken = TokenOf(1) });
        Assert.Equal(TokenOf(2), sessions.Set(sessions.Create(Handle)).SessionToken);
        Assert.Empty(fills);
    }

    // the TypeScript side's timers are public, so a timer set by hand can outlive its session and be
    // told as an anomaly; this side's are its own, and cannot
    [Fact]
    public void Count_the_sessions_and_the_connections_timed()
    {
        using var sessions = new SessionManager<string>();

        sessions.Set(sessions.Create(Handle) with { SessionInactivityTimeout = TimeSpan.FromSeconds(1) });

        var gauges = sessions.Gauges();

        Assert.Empty(gauges.Anomalies);
        Assert.Empty(gauges.Ceilings);
        Assert.Equal([Handle], gauges.ConnectionHandles);
        Assert.Equal(new Dictionary<string, long> { ["sessions"] = 1, ["timedConnections"] = 1 }, gauges.Counts);
        sessions.Delete(Handle);
        Assert.Empty(sessions.Gauges().ConnectionHandles);
        Assert.Equal(new Dictionary<string, long> { ["sessions"] = 0, ["timedConnections"] = 0 }, sessions.Gauges().Counts);

        // one stored with a token of its own, and no timeout, is timed as one drawn is
        sessions.Set(sessions.Create(Handle) with { SessionToken = TokenOf(7) });
        Assert.Equal(new Dictionary<string, long> { ["sessions"] = 1, ["timedConnections"] = 1 }, sessions.Gauges().Counts);
    }

    // the fake's timer creations, including a re-arm on the same millisecond
    private sealed class RecordingClock(FakeTimeProvider time) : TimeProvider
    {
        public List<TimeSpan> Armed { get; } = [];

        public override DateTimeOffset GetUtcNow()
        {
            return time.GetUtcNow();
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            Armed.Add(dueTime);

            return time.CreateTimer(callback, state, dueTime, period);
        }
    }

    // two lists of names alike when their names are, in order, as the TypeScript side's structure
    private sealed class SequenceComparer : System.Collections.IEqualityComparer
    {
        public new bool Equals(object? data, object? other)
        {
            return data is IEnumerable<string> names && other is IEnumerable<string> others ? names.SequenceEqual(others) : Object.Equals(data, other);
        }

        public int GetHashCode(object data)
        {
            return 0;
        }
    }
}
