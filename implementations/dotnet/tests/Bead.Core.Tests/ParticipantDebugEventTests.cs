using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;

namespace Bead.Tests;

public sealed class ParticipantDebugEventTests
{
    private sealed class NameControl
    {
        public bool ConnectInitially { get; init; } = true;
        public bool Lose { get; set; }
        public bool AtOnce { get; init; }
        public int Calls { get; set; }
        public TaskCompletionSource? Refusal { get; set; }
        public TaskCompletionSource? Holding { get; set; }
        public bool Asked { get; set; }
        public bool Ordered { get; set; }
        public TaskCompletionSource Joined { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private sealed class ControlledNames(MemoryBrokerAdapter inner, NameControl control) : IBrokerAdapter
    {
        public event Action<BrokerMessage>? Message
        {
            add { inner.Message += value; }
            remove { inner.Message -= value; }
        }
        public event Action<BrokerDown>? Down
        {
            add { inner.Down += value; }
            remove { inner.Down -= value; }
        }
        public string Type { get { return inner.Type; } }
        public string Id { get { return inner.Id; } }
        public BrokerCapabilities Capabilities { get { return inner.Capabilities; } }
        public BrokerDelivery Delivery { get { return inner.Delivery; } }
        public bool IsSecure { get { return inner.IsSecure; } }
        public long ReceiveBound(IReadOnlyList<string> topic) { return inner.ReceiveBound(topic); }
        public long MaximumPayloadBytes(IReadOnlyList<string> topic) { return inner.MaximumPayloadBytes(topic); }
        public Task Start(BrokerStart? start = null) { return inner.Start(start); }
        public Task Stop() { return inner.Stop(); }
        public Task<BrokerPublished> Publish(BrokerPublication publication) { return inner.Publish(publication); }
        public Task Subscribe(IReadOnlyList<string> topic, BrokerSubscription? subscription = null)
        {
            var subscribing = inner.Subscribe(topic, subscription);
            if (topic[1] != "s" || control.Holding is not { } holding) { return subscribing; }
            control.Holding = null;
            control.Asked = true;
            return Held();
            async Task Held()
            {
                await holding.Task;
                await subscribing;
                control.Joined.TrySetResult();
            }
        }
        public Task Unsubscribe(IReadOnlyList<string> topic)
        {
            var leaving = inner.Unsubscribe(topic);
            if (topic[1] != "s") { return leaving; }
            control.Calls += 1;
            if (control.Lose) { control.Lose = false; inner.Lose(); }
            if (control.Refusal is { } refusing)
            {
                control.Refusal = null;
                Observe(leaving);
                return refusing.Task;
            }
            if (control.Ordered) { return After(control.Joined.Task, leaving); }
            if (control.AtOnce) { Observe(leaving); return Task.CompletedTask; }
            return leaving;
        }
        private static async Task After(Task before, Task operation) { await before; await operation; }
        private static void Observe(Task operation)
        {
            _ = operation.ContinueWith((failed) => { _ = failed.Exception; }, CancellationToken.None,
                TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        }
    }

    private static string[] TransitionSteps(IEnumerable<ParticipantDebugEvent> events)
    {
        var result = new List<string>();
        foreach (var item in events)
        {
            if (item.Event == "names") { result.Add(item.IsHeld == true ? "held" : "let-go"); }
            else if (item.Event == "link") { result.Add(item.State ?? "unknown"); }
            else if (item.Event == "report") { result.Add("report"); }
            else if (item.Direction == "tx" && item.Kind == "CLOSE") { result.Add("close"); }
        }
        return result.ToArray();
    }

    [Fact]
    public async Task Orders_a_served_name_against_link_up_on_a_server_start_and_a_participant_restart()
    {
        await using var pair = await TracePair.Of();
        Assert.Equal(["held", "up"], TransitionSteps(pair.ServerEvents));
        await pair.Server.Stop();
        await pair.ServerParticipant.Stop();
        var from = pair.ServerEvents.Count;
        await pair.Server.Start();
        await pair.Scheduler.WhenIdle();
        Assert.Equal(["held", "up"], TransitionSteps(pair.ServerEvents.Skip(from)));
        await pair.ServerParticipant.Stop();
        from = pair.ServerEvents.Count;
        await pair.ServerParticipant.Start();
        await pair.Scheduler.WhenIdle();
        Assert.Equal(["held", "up"], TransitionSteps(pair.ServerEvents.Skip(from)));
        Assert.Equal(["interop"], pair.ServerParticipant.Names);
    }

    [Fact]
    public async Task Orders_a_server_let_go_against_a_participant_link_lost_at_stop_and_at_capacity()
    {
        foreach (var atOnce in new[] { false, true })
        {
            foreach (var atCapacity in new[] { false, true })
            {
                var control = new NameControl { AtOnce = atOnce, ConnectInitially = !atCapacity };
                await using var pair = await TracePair.ForMatrix(control, atCapacity ? 1 : null);
                if (atCapacity)
                {
                    Assert.Equal(["interop"], pair.ServerParticipant.Names);
                }
                var from = pair.ServerEvents.Count;
                control.Lose = true;
                if (atCapacity)
                {
                    var refused = await Record.ExceptionAsync(() =>
                    {
                        return pair.Client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = TestContext.Current.CancellationToken });
                    });
                    if (refused is not null)
                    {
                        Assert.Equal("the server closed the connection as it opened", Assert.IsType<ConnectException>(refused).Message);
                    }
                }
                else { await pair.Server.Stop(); }
                await pair.Scheduler.WhenIdle();
                // * a let-go answered once its adapter told the loss its call made is judged on the
                // lost link, whether or not that loss's turn came: no let-go told
                string[] expected = atCapacity ? ["down", "held", "up"] : ["close", "down", "up"];
                var steps = TransitionSteps(pair.ServerEvents.Skip(from));
                Assert.True(steps.SequenceEqual(expected), string.Join(",", steps));
                string[] heldNames = atCapacity ? ["interop"] : [];
                Assert.Equal(heldNames, pair.ServerParticipant.Names);
                Assert.Equal(atCapacity ? 1 : 0, pair.Server.Gauges().Counts["names"]);
            }
        }
    }

    [Fact]
    public async Task Counts_a_name_let_go_by_a_server_stop_and_a_participant_stop_called_together()
    {
        foreach (var atOnce in new[] { false, true })
        {
            await using var pair = await TracePair.ForMatrix(new NameControl { AtOnce = atOnce });
            var from = pair.ServerEvents.Count;
            var server = pair.Server.Stop();
            var participant = pair.ServerParticipant.Stop();
            await Task.WhenAll(server, participant);
            await pair.Scheduler.WhenIdle();
            var steps = TransitionSteps(pair.ServerEvents.Skip(from));
            Assert.Equal("close", steps[0]);
            Assert.Equal("stopped", steps[^1]);
            Assert.Equal(1, steps.Count((step) => { return step == "let-go"; }));
            Assert.All(steps[1..^1], (step) => { Assert.Equal("let-go", step); });
            Assert.Empty(pair.ServerParticipant.Names);
            Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
        }
    }

    [Fact]
    public async Task Reports_a_refused_server_let_go_after_its_participant_loses_and_regains_its_link()
    {
        var control = new NameControl();
        await using var pair = await TracePair.ForMatrix(control);
        var refusal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var from = pair.ServerEvents.Count;
        control.Refusal = refusal;
        control.Lose = true;
        var stopping = pair.Server.Stop();
        try
        {
            // * its next link up before its lost link's refusal comes: nothing of that link holds it
            // back, and that refusal is reported by none (spec 15.21)
            await WaitUntil(() => { return TransitionSteps(pair.ServerEvents.Skip(from)).Contains("up", StringComparer.Ordinal); });
            Assert.True(pair.ServerParticipant.IsLinked);
            refusal.SetException(new IOException("the broker refuses to let the name go"));
            await stopping;
            await pair.Scheduler.WhenIdle();
            Assert.Equal("close,down,up", string.Join(",", TransitionSteps(pair.ServerEvents.Skip(from))));
            Assert.Empty(pair.ServerParticipant.Names);
            Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
        }
        finally { refusal.TrySetResult(); }
    }

    [Fact]
    public async Task Counts_a_refused_server_let_go_and_its_names_with_and_without_an_open_connection()
    {
        foreach (var connected in new[] { false, true })
        {
            var control = new NameControl();
            await using var pair = await TracePair.ForMatrix(control);
            if (!connected)
            {
                await pair.Client.CloseConnection();
                await WaitUntil(() => { return pair.Server.Gauges().Counts["connections"] == 0; });
            }
            var refusal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var from = pair.ServerEvents.Count;
            var before = control.Calls;
            control.Refusal = refusal;
            var stopping = pair.Server.Stop();
            try
            {
                await WaitUntil(() => { return control.Calls == before + 1 && (!connected || TransitionSteps(pair.ServerEvents.Skip(from)).Contains("close", StringComparer.Ordinal)); });
                refusal.SetException(new IOException("the broker refuses to let the name go"));
                await stopping;
                await pair.Scheduler.WhenIdle();
                Assert.Equal(1, control.Calls - before);
                Assert.Equal(["interop"], pair.ServerParticipant.Names);
                Assert.Equal(1, pair.Server.Gauges().Counts["names"]);
                string[] expected = connected ? ["close", "report"] : ["report"];
                Assert.Equal(string.Join(",", expected), string.Join(",", TransitionSteps(pair.ServerEvents.Skip(from))));
            }
            finally { refusal.TrySetResult(); }
        }
    }

    [Fact]
    public async Task Orders_a_pending_capacity_rejoin_against_a_server_stop()
    {
        foreach (var inOrder in new[] { false, true })
        {
            var control = new NameControl();
            await using var pair = await TracePair.ForMatrix(control, 1);
            Assert.Empty(pair.ServerParticipant.Names);
            var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            control.Holding = held;
            control.Ordered = inOrder;
            await pair.ClientParticipant.Stop();
            await WaitUntil(() => { return control.Asked; });
            Assert.True(control.Asked);
            var from = pair.ServerEvents.Count;
            var before = control.Calls;
            var stopping = pair.Server.Stop();
            try
            {
                // * its unsubscription handed at once, never behind its subscription's answer, which
                // then holds nothing
                await WaitUntil(() => { return control.Calls == before + 1; });
                Assert.Equal(before + 1, control.Calls);
                held.SetResult();
                await stopping;
                await pair.Scheduler.WhenIdle();
                Assert.Equal(before + 1, control.Calls);
                Assert.Empty(TransitionSteps(pair.ServerEvents.Skip(from)));
                Assert.Empty(pair.ServerParticipant.Names);
                Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
            }
            finally { held.TrySetResult(); }
        }
    }

    private const string NameSubscribed = "subscribe bead/s/interop";
    private const string NameLetGo = "unsubscribe bead/s/interop";
    private const string LetGoRefused = "its broker refused to let bead/s/interop go: 0x80";

    // the steps its server's participant told since `from`
    private static string[] StepsSince(TracePair pair, int from)
    {
        return TransitionSteps(pair.ServerEvents.Skip(from));
    }

    // each `names` event its server's participant told since `from`: its name, whether held, its group
    private static List<(string?, bool?, string?)> NamesSince(TracePair pair, int from)
    {
        return [.. pair.ServerEvents.Skip(from).Where((item) => { return item.Event == "names"; }).Select((item) => { return (item.Name, item.IsHeld, item.Group); })];
    }

    // how many times its adapter was asked `call`
    private static int CallsOf(CallingAdapter calling, string call)
    {
        return calling.Calls.Count((each) => { return each == call; });
    }

    // what its server's participant and its server's transport report, in the order they come
    private static ConcurrentQueue<string> ErrorsOf(TracePair pair)
    {
        var reported = new ConcurrentQueue<string>();
        pair.ServerParticipant.Error += (reason) => { reported.Enqueue($"participant: {reason.Message}"); };
        pair.Server.Error += (reason, _) => { reported.Enqueue($"server: {reason.Message}"); };
        return reported;
    }

    // a held subscription answered, granted or refused
    private static void AnswerName(CallingAdapter calling, bool isGranted)
    {
        Assert.True(isGranted ? calling.GrantName() : calling.RefuseName(new IOException("its broker refused bead/s/interop: 0x80")));
    }

    // a pair whose server's participant goes through a calling adapter, that one letting a name go
    // at once where told, as `made` says beside it
    private static async Task<(TracePair Pair, CallingAdapter Calling)> CallingPair(TracePair.Made made, bool isAtOnce = false)
    {
        CallingAdapter calling = null!;
        var pair = await TracePair.Over(made with
        {
            ServerAdapterOf = (inner) =>
            {
                calling = new CallingAdapter(inner);
                return isAtOnce ? new AtOnceAdapter(calling) : calling;
            },
        });
        pair.Disposing = calling.Unhold;
        return (pair, calling);
    }

    // * a pair whose server's transport serves its name in a group of one connection, its name let
    // go at that bound, then its connection ended: its rejoin's subscription asked of its broker
    // and its answer held, each let-go from then on held too
    private static async Task<(TracePair Pair, CallingAdapter Calling)> RejoiningPair()
    {
        var (pair, calling) = await CallingPair(new TracePair.Made { MaximumConnections = 1 });
        await BrokerPair.Until(() => { return pair.ServerParticipant.Names.Count == 0 && NamesSince(pair, 0).Count == 2; }, "its name let go at its bound");
        calling.HoldsNames = true;
        calling.HoldsUnsubscribes = true;
        await pair.Client.CloseConnection();
        await BrokerPair.Until(() => { return calling.Naming == 1; }, "its rejoin asked of its broker");
        return (pair, calling);
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_nothing_of_a_name_its_server_s_transport_lets_go_as_it_stops_once_its_link_was_lost()
    {
        // * by its broker: its let-go answered once its link was lost, and linked again
        {
            var (pair, calling) = await CallingPair(new TracePair.Made());
            await using var owned = pair;
            calling.HoldsUnsubscribes = true;
            var from = pair.ServerEvents.Count;
            var stopping = pair.Server.Stop();
            await BrokerPair.Until(() => { return calling.Unsubscribing == 1; }, "its name let go of");
            pair.ServerAdapter.Lose();
            await BrokerPair.Until(() => { return StepsSince(pair, from).Contains("up", StringComparer.Ordinal); }, "its link up again");
            Assert.True(calling.SettleUnsubscribe());
            await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
            await stopping.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            Assert.Equal(["close", "down", "up"], StepsSince(pair, from));
            Assert.Empty(pair.ServerParticipant.Names);
            Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
        }

        // * at once, its link lost in that call: a let-go told before its loss was heard stands, and
        // none comes after it
        {
            await using var pair = await TracePair.Over(new TracePair.Made { Control = new NameControl { AtOnce = true, Lose = true } });
            var from = pair.ServerEvents.Count;
            await pair.Server.Stop();
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            var steps = StepsSince(pair, from);
            Assert.Equal(["close", "down", "up"], steps.Where((step) => { return step != "let-go"; }));
            Assert.InRange(steps.Count((step) => { return step == "let-go"; }), 0, 1);
            Assert.True(Array.IndexOf(steps, "let-go") < Array.IndexOf(steps, "down"), string.Join(",", steps));
            Assert.Empty(pair.ServerParticipant.Names);
            Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
        }

        // * let go at once, then its link lost: that let-go stands
        {
            await using var pair = await TracePair.Over(new TracePair.Made { Control = new NameControl { AtOnce = true } });
            var from = pair.ServerEvents.Count;
            await pair.Server.Stop();
            await pair.Scheduler.WhenIdle();
            pair.ServerAdapter.Lose();
            await BrokerPair.Until(() => { return StepsSince(pair, from).Contains("up", StringComparer.Ordinal); }, "its link up again");
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            Assert.Equal(["close", "let-go", "down", "up"], StepsSince(pair, from));
            Assert.Empty(pair.ServerParticipant.Names);
        }
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_nothing_of_a_name_its_server_s_transport_leaves_at_maximumConnections_once_its_link_was_lost()
    {
        // * by its broker: its let-go at its bound answered once its link was lost, and linked again
        {
            var (pair, calling) = await CallingPair(new TracePair.Made { MaximumConnections = 1, IsConnected = false });
            await using var owned = pair;
            calling.HoldsUnsubscribes = true;
            await pair.Client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = TestContext.Current.CancellationToken });
            await BrokerPair.Until(() => { return calling.Unsubscribing == 1; }, "its name left at its bound");
            var from = pair.ServerEvents.Count;
            pair.ServerAdapter.Lose();
            await BrokerPair.Until(() => { return StepsSince(pair, from).Contains("up", StringComparer.Ordinal); }, "its link up again");
            Assert.True(calling.SettleUnsubscribe());
            await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
            Assert.Equal(["down", "held", "up"], StepsSince(pair, from));
            Assert.Equal(["interop"], pair.ServerParticipant.Names);
            Assert.Equal(1, pair.Server.Gauges().Counts["names"]);
        }

        // * at once, its link lost in that call
        {
            var control = new NameControl { AtOnce = true, Lose = true, ConnectInitially = false };
            await using var pair = await TracePair.Over(new TracePair.Made { Control = control, MaximumConnections = 1 });
            var from = pair.ServerEvents.Count;
            var refused = await Record.ExceptionAsync(() =>
            {
                return pair.Client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = TestContext.Current.CancellationToken });
            });
            if (refused is not null)
            {
                Assert.Equal("the server closed the connection as it opened", Assert.IsType<ConnectException>(refused).Message);
            }
            await BrokerPair.Until(() => { return StepsSince(pair, from).Contains("up", StringComparer.Ordinal); }, "its link up again");
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            var steps = StepsSince(pair, from);
            Assert.Equal(["down", "held", "up"], steps.Where((step) => { return step != "let-go"; }));
            Assert.InRange(steps.Count((step) => { return step == "let-go"; }), 0, 1);
            Assert.True(Array.IndexOf(steps, "let-go") < Array.IndexOf(steps, "down"), string.Join(",", steps));
            Assert.Equal(["interop"], pair.ServerParticipant.Names);
            Assert.Equal(1, pair.Server.Gauges().Counts["names"]);
        }

        // * no loss: let go at its bound, then held again below it
        {
            await using var pair = await TracePair.Over(new TracePair.Made { MaximumConnections = 1 });
            await BrokerPair.Until(() => { return NamesSince(pair, 0).Count == 2; }, "its name let go at its bound");
            var from = pair.ServerEvents.Count;
            await pair.Client.CloseConnection();
            await BrokerPair.Until(() => { return NamesSince(pair, from).Count == 1; }, "its name held again");
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            Assert.Equal([("interop", (bool?)true, (string?)"interop"), ("interop", (bool?)false, (string?)"interop")], NamesSince(pair, 0).Take(2));
            Assert.Equal(["held"], StepsSince(pair, from));
            Assert.Equal(["interop"], pair.ServerParticipant.Names);
        }
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_once_a_name_its_server_s_transport_and_its_participant_both_let_go_as_they_stop_after_its_CLOSEs_and_before_its_stopped_its_broker_asked_once()
    {
        foreach (var isServerFirst in new[] { true, false })
        {
            // * by its broker, and by its adapter at once
            foreach (var isAtOnce in new[] { false, true })
            {
                var (pair, calling) = await CallingPair(new TracePair.Made(), isAtOnce);
                await using var owned = pair;
                var from = pair.ServerEvents.Count;
                var before = CallsOf(calling, NameLetGo);
                var first = isServerFirst ? pair.Server.Stop() : pair.ServerParticipant.Stop();
                var second = isServerFirst ? pair.ServerParticipant.Stop() : pair.Server.Stop();
                await Task.WhenAll(first, second).WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
                await pair.Scheduler.WhenIdle();
                Assert.Equal(1, CallsOf(calling, NameLetGo) - before);
                Assert.Equal(["close", "let-go", "stopped"], StepsSince(pair, from));
                Assert.Equal([("interop", (bool?)false, (string?)null)], NamesSince(pair, from));
                Assert.Empty(pair.ServerParticipant.Names);
            }

            // * its broker refuses: reported once, and both stops settle
            {
                var (pair, calling) = await CallingPair(new TracePair.Made());
                await using var owned = pair;
                var reported = ErrorsOf(pair);
                calling.HoldsUnsubscribes = true;
                var from = pair.ServerEvents.Count;
                var before = CallsOf(calling, NameLetGo);
                var first = isServerFirst ? pair.Server.Stop() : pair.ServerParticipant.Stop();
                var second = isServerFirst ? pair.ServerParticipant.Stop() : pair.Server.Stop();
                await BrokerPair.Until(() => { return calling.Unsubscribing == 1; }, "its name let go of");
                Assert.True(calling.SettleUnsubscribe(new IOException(LetGoRefused)));
                await Task.WhenAll(first, second).WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
                await pair.Scheduler.WhenIdle();
                Assert.Equal(1, CallsOf(calling, NameLetGo) - before);
                Assert.Equal([$"participant: {LetGoRefused}", $"server: {LetGoRefused}"], reported);
                Assert.Equal(["close", "report", "stopped"], StepsSince(pair, from));
                Assert.Empty(pair.ServerParticipant.Names);
            }
        }
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_nothing_of_a_name_its_stop_lets_go_before_its_broker_held_it()
    {
        foreach (var isGranted in new[] { true, false })
        {
            foreach (var isNameFirst in new[] { true, false })
            {
                var (pair, calling) = await CallingPair(new TracePair.Made { IsStarted = false });
                await using var owned = pair;
                var reported = ErrorsOf(pair);

                // * its participant linked first, then its server's start, its name's answer held
                await pair.ServerParticipant.Start();
                calling.HoldsNames = true;
                calling.HoldsUnsubscribes = true;
                var from = pair.ServerEvents.Count;
                var starting = pair.Server.Start();
                await BrokerPair.Until(() => { return calling.Naming == 1; }, "its name asked of its broker");
                var stopping = pair.ServerParticipant.Stop();
                await BrokerPair.Until(() => { return calling.Unsubscribing == 1; }, "its name let go of");
                if (isNameFirst)
                {
                    AnswerName(calling, isGranted);
                    await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
                    Assert.True(calling.SettleUnsubscribe());
                    await stopping.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
                }
                else
                {
                    Assert.True(calling.SettleUnsubscribe());
                    await stopping.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
                    AnswerName(calling, isGranted);
                    await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
                }

                // * its server's start settled started, whatever its broker answered
                await starting.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
                await pair.Scheduler.WhenIdle();
                Assert.Equal(ReadyState.Open, pair.Server.ReadyState);
                Assert.Equal(1, CallsOf(calling, NameLetGo));
                Assert.Equal(["stopped"], StepsSince(pair, from));
                Assert.Empty(reported);
                Assert.Empty(pair.ServerParticipant.Names);
                Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
            }
        }
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_and_reports_nothing_of_a_name_its_server_stop_lets_go_while_its_rejoin_awaits_its_broker()
    {
        foreach (var isGranted in new[] { true, false })
        {
            foreach (var isNameFirst in new[] { true, false })
            {
                var (pair, calling) = await RejoiningPair();
                await using var owned = pair;
                var reported = ErrorsOf(pair);
                var from = pair.ServerEvents.Count;
                var stopping = pair.Server.Stop();
                await BrokerPair.Until(() => { return calling.Unsubscribing == 1; }, "its name let go of");
                if (isNameFirst)
                {
                    AnswerName(calling, isGranted);
                    await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
                    Assert.True(calling.SettleUnsubscribe());
                    await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
                }
                else
                {
                    Assert.True(calling.SettleUnsubscribe());
                    await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
                    AnswerName(calling, isGranted);
                    await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
                }
                await stopping.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
                await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
                Assert.Empty(StepsSince(pair, from));
                Assert.Empty(reported);
                Assert.Empty(pair.ServerParticipant.Names);
                Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
            }
        }
    }

    // debugging 13.5
    [Fact]
    public async Task Hands_a_pending_rejoin_s_unsubscription_before_its_server_stop_s_CLOSEs_spec_15_21()
    {
        foreach (var isNameFirst in new[] { true, false })
        {
            // * a group of two connections, its name let go at that bound, then one of them ended:
            // its rejoin's subscription asked, its answer held, the other open
            var (pair, calling) = await CallingPair(new TracePair.Made { MaximumConnections = 2 });
            await using var owned = pair;
            var other = pair.ClientParticipant.Client();
            await other.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = TestContext.Current.CancellationToken });
            await BrokerPair.Until(() => { return pair.ServerParticipant.Names.Count == 0 && NamesSince(pair, 0).Count == 2; }, "its name let go at its bound");
            calling.HoldsNames = true;
            calling.HoldsUnsubscribes = true;
            await pair.Client.CloseConnection();
            await BrokerPair.Until(() => { return calling.Naming == 1; }, "its rejoin asked of its broker");
            var reported = ErrorsOf(pair);
            var from = pair.ServerEvents.Count;
            var mark = calling.Calls.Count;
            var stopping = pair.Server.Stop();

            // * read before any answer: its rejoin's SUBSCRIBE, its UNSUBSCRIBE, then its CLOSE
            await BrokerPair.Until(() => { return calling.Calls.Skip(mark).Contains("publish bead/i/client", StringComparer.Ordinal); }, "its CLOSE handed on");
            var calls = calling.Calls.Where((call) => { return !call.Contains("bead/d/", StringComparison.Ordinal); }).ToList();
            var asked = calling.Calls.Take(mark).Where((call) => { return !call.Contains("bead/d/", StringComparison.Ordinal); }).Count();
            Assert.Equal(NameSubscribed, calls[asked - 1]);
            Assert.Equal([NameLetGo, "publish bead/i/client"], calls.Skip(asked).Take(2));
            Assert.Equal(1, calling.Naming);
            if (isNameFirst)
            {
                AnswerName(calling, true);
                await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
                Assert.True(calling.SettleUnsubscribe());
                await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
            }
            else
            {
                Assert.True(calling.SettleUnsubscribe());
                await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
                AnswerName(calling, true);
                await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
            }
            await stopping.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            Assert.Equal(["close"], StepsSince(pair, from));
            Assert.Empty(reported);
            Assert.Empty(pair.ServerParticipant.Names);
            Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
        }
    }

    // debugging 13.5
    [Fact]
    public async Task Holds_a_name_once_at_its_next_link_its_lost_link_s_let_go_answered_after_it_spec_15_21()
    {
        var (pair, calling) = await CallingPair(new TracePair.Made { MaximumConnections = 1, IsConnected = false });
        await using var owned = pair;
        calling.HoldsUnsubscribes = true;
        await pair.Client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = TestContext.Current.CancellationToken });
        await BrokerPair.Until(() => { return calling.Unsubscribing == 1; }, "its name left at its bound");
        var from = pair.ServerEvents.Count;
        pair.ServerAdapter.Lose();
        await BrokerPair.Until(() => { return StepsSince(pair, from).Contains("up", StringComparer.Ordinal); }, "its link up again");
        var asked = CallsOf(calling, NameSubscribed);

        // * its lost link's let-go granted after the next link is up: no let-go told, and its name
        // not asked again
        Assert.True(calling.SettleUnsubscribe());
        await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
        Assert.Equal(asked, CallsOf(calling, NameSubscribed));
        Assert.Equal(["down", "held", "up"], StepsSince(pair, from));
        Assert.Equal(["interop"], pair.ServerParticipant.Names);
        Assert.Equal(1, pair.Server.Gauges().Counts["names"]);
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_held_once_and_reports_a_name_its_server_stop_cannot_let_go_while_its_rejoin_awaits_its_broker()
    {
        foreach (var (isGranted, isNameFirst) in new[] { (true, true), (true, false), (false, true) })
        {
            var (pair, calling) = await RejoiningPair();
            await using var owned = pair;
            var reported = ErrorsOf(pair);
            var from = pair.ServerEvents.Count;
            var stopping = pair.Server.Stop();
            await BrokerPair.Until(() => { return calling.Unsubscribing == 1; }, "its name let go of");
            if (isNameFirst)
            {
                AnswerName(calling, isGranted);
                await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
                Assert.True(calling.SettleUnsubscribe(new IOException(LetGoRefused)));
                await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
            }
            else
            {
                Assert.True(calling.SettleUnsubscribe(new IOException(LetGoRefused)));
                await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
                AnswerName(calling, isGranted);
                await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
            }
            await stopping.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            Assert.Equal([$"participant: {LetGoRefused}", $"server: {LetGoRefused}"], reported);
            if (isGranted)
            {
                // * its subscription held, its let-go refused: held, told once after the report
                Assert.Equal(["report", "held"], StepsSince(pair, from));
                Assert.Equal([("interop", (bool?)true, (string?)"interop")], NamesSince(pair, from));
                Assert.Equal(["interop"], pair.ServerParticipant.Names);
                Assert.Equal(1, pair.Server.Gauges().Counts["names"]);
            }
            else
            {
                Assert.Equal(["report"], StepsSince(pair, from));
                Assert.Empty(pair.ServerParticipant.Names);
                Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
            }
        }
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_nothing_of_a_name_its_server_s_transport_leaves_at_maximumConnections_while_its_rejoin_awaits_its_broker()
    {
        foreach (var isNameFirst in new[] { true, false })
        {
            var (pair, calling) = await RejoiningPair();
            await using var owned = pair;
            var from = pair.ServerEvents.Count;

            // * a new client's OPEN reaches the name its broker holds as it was asked, and its first
            // parcel fills the group again: its name let go while its subscription awaits its answer
            var late = pair.ClientParticipant.Client();
            await late.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = TestContext.Current.CancellationToken });
            await BrokerPair.Until(() => { return calling.Unsubscribing == 1; }, "its name left at its bound again");
            if (isNameFirst)
            {
                AnswerName(calling, true);
                await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
                Assert.True(calling.SettleUnsubscribe());
                await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
            }
            else
            {
                Assert.True(calling.SettleUnsubscribe());
                await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
                AnswerName(calling, true);
                await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
            }
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            Assert.Empty(StepsSince(pair, from));
            Assert.Empty(pair.ServerParticipant.Names);
            Assert.Equal(0, pair.Server.Gauges().Counts["names"]);

            // * its new connection ended: its name held again, told once
            await late.CloseConnection();
            await BrokerPair.Until(() => { return calling.Naming == 1; }, "its rejoin asked of its broker");
            AnswerName(calling, true);
            await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
            Assert.Equal(["held"], StepsSince(pair, from));
            Assert.Equal(["interop"], pair.ServerParticipant.Names);
            Assert.Equal(1, pair.Server.Gauges().Counts["names"]);
        }
    }

    // debugging 13.5
    [Fact]
    public async Task Cancels_a_rejoin_waiting_behind_its_let_go_once_its_group_fills_again_at_maximumConnections_spec_15_18()
    {
        // * its group full, its let-go held, its UNSUBSCRIBE not yet handed to its broker
        var (pair, calling) = await CallingPair(new TracePair.Made { MaximumConnections = 1, IsConnected = false });
        await using var owned = pair;
        calling.HoldsUnsubscribes = true;
        await pair.Client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = TestContext.Current.CancellationToken });
        await BrokerPair.Until(() => { return calling.Unsubscribing == 1; }, "its name left at its bound");
        var from = pair.ServerEvents.Count;
        var subscribed = CallsOf(calling, NameSubscribed);

        // * its connection ended, its rejoin waiting behind that let-go; a new client's OPEN reaches
        // the name, and its first parcel fills the group again
        await pair.Client.CloseConnection();
        await BrokerPair.Until(() => { return pair.Server.Gauges().Counts["connections"] == 0; }, "its connection ended");
        var late = pair.ClientParticipant.Client();
        await late.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = TestContext.Current.CancellationToken });
        await BrokerPair.Until(() => { return pair.Server.Gauges().Counts["connections"] == 1; }, "its group full again");
        Assert.True(calling.SettleUnsubscribe());
        await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
        await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
        Assert.Equal(1, CallsOf(calling, NameLetGo));
        Assert.Equal(subscribed, CallsOf(calling, NameSubscribed));
        Assert.Equal(["let-go"], StepsSince(pair, from));
        Assert.Empty(pair.ServerParticipant.Names);
        Assert.Equal(0, pair.Server.Gauges().Counts["names"]);

        // * its new connection ended: one subscription asked, its name told held once
        await late.CloseConnection();
        await BrokerPair.Until(() => { return NamesSince(pair, from).Count == 2; }, "its name held again");
        await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
        Assert.Equal(subscribed + 1, CallsOf(calling, NameSubscribed));
        Assert.Equal(["let-go", "held"], StepsSince(pair, from));
        Assert.Equal(["interop"], pair.ServerParticipant.Names);
    }

    // debugging 13.5
    [Fact]
    public async Task Meets_again_at_its_group_s_next_fill_a_rejoin_s_subscription_a_failed_let_go_met_and_holds_nothing_once_its_broker_lets_it_go_spec_15_18()
    {
        foreach (var isLetGoFirst in new[] { true, false })
        {
            var (pair, calling) = await RejoiningPair();
            await using var owned = pair;
            var reported = ErrorsOf(pair);
            var from = pair.ServerEvents.Count;
            var subscribed = CallsOf(calling, NameSubscribed);
            var letGo = CallsOf(calling, NameLetGo);

            // * a new client's OPEN reaches the name its broker holds as it was asked, and its first
            // parcel fills the group again: its let-go meets the rejoin's subscription, refused
            var second = pair.ClientParticipant.Client();
            await second.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = TestContext.Current.CancellationToken });
            await BrokerPair.Until(() => { return calling.Unsubscribing == 1; }, "its name left at its bound again");
            Assert.True(calling.SettleUnsubscribe(new IOException(LetGoRefused)));
            await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);

            // * below its bound, its rejoin waits behind that subscription, and its next fill meets
            // it again
            await second.CloseConnection();
            await BrokerPair.Until(() => { return pair.Server.Gauges().Counts["connections"] == 0; }, "its connection ended");
            var third = pair.ClientParticipant.Client();
            await third.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = TestContext.Current.CancellationToken });
            await BrokerPair.Until(() => { return calling.Unsubscribing == 1; }, "its name left at its bound once more");
            if (isLetGoFirst)
            {
                Assert.True(calling.SettleUnsubscribe());
                await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
                AnswerName(calling, true);
                await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
            }
            else
            {
                AnswerName(calling, true);
                await BrokerPair.Delivered(calling.NameAnswers.Last(), pair.Scheduler);
                Assert.True(calling.SettleUnsubscribe());
                await BrokerPair.Delivered(calling.LetGoAnswers.Last(), pair.Scheduler);
            }
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            Assert.Equal(subscribed, CallsOf(calling, NameSubscribed));
            Assert.Equal(letGo + 2, CallsOf(calling, NameLetGo));
            Assert.Equal(["report"], StepsSince(pair, from));
            Assert.Equal([$"participant: {LetGoRefused}", $"server: {LetGoRefused}"], reported);
            Assert.Empty(pair.ServerParticipant.Names);
            Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
        }
    }

    private static async Task WaitUntil(Func<bool> condition)
    {
        using var patience = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        patience.CancelAfter(TimeSpan.FromSeconds(5));
        while (!condition()) { await Task.Delay(1, patience.Token); }
    }

    // debugging 2.1
    [Fact]
    public async Task Publishes_the_same_parcels_whether_it_is_traced_or_nobody_listens()
    {
        await using var traced = await TracePair.Recorded(isTraced: true);
        await using var unheard = await TracePair.Recorded(isTraced: false);

        // a data parcel, then a close, after the open each pair made
        static async Task Play(TracePair pair)
        {
            await pair.Client.Send(new TransportMessage(new byte[] { 0xDE, 0xAD, 0xBE, 0xEF }, false));
            await pair.Scheduler.WhenIdle();
            await pair.Client.CloseConnection();
            await pair.Scheduler.WhenIdle();
        }

        await Play(traced);
        await Play(unheard);

        Assert.NotEmpty(traced.Events);
        Assert.NotEmpty(traced.ServerEvents);
        Assert.Empty(unheard.Events);
        Assert.Empty(unheard.ServerEvents);
        Assert.Equal(PublishedOf(unheard.ClientRecording), PublishedOf(traced.ClientRecording));
        Assert.Equal(PublishedOf(unheard.ServerRecording), PublishedOf(traced.ServerRecording));
        // the client's OPEN, PING, DATA and CLOSE, the server's ACCEPT and PONG
        Assert.Equal(
            [BrokerParcelKinds.Open, BrokerParcelKinds.Ping, BrokerParcelKinds.Data, BrokerParcelKinds.Close],
            unheard.ClientRecording.Publications.Select((publication) =>
            {
                return publication.Payload[1];
            }));
        Assert.Equal(
            [BrokerParcelKinds.Accept, BrokerParcelKinds.Pong],
            unheard.ServerRecording.Publications.Select((publication) =>
            {
                return publication.Payload[1];
            }));
    }

    // debugging 13.2, 13.4
    [Fact]
    public async Task Traces_each_incoming_verdict_once_after_judgment_and_names_a_loss_by_its_awaited_and_received_sequences()
    {
        await using var pair = await TracePair.Of();
        pair.Events.Clear();
        var parcel = pair.Accept with { Kind = BrokerParcelKinds.Pong, Answers = 2, Sequence = 3, Flags = 0 };
        await pair.Send(BrokerParcels.Write(parcel));
        await pair.Send(BrokerParcels.Write(parcel));
        await pair.Send(BrokerParcels.Encode(parcel with { Kind = 0x80, Flags = 0xFF, Sequence = 4 }));
        await pair.Send(BrokerParcels.Write(parcel with { Sequence = 6 }));
        Assert.Equal([ParcelVerdict.Taken, ParcelVerdict.Copy, ParcelVerdict.Advisory, ParcelVerdict.Loss], pair.Events.Where(IsIncoming).Select((item) => { return item.Verdict; }));
        Assert.Equal((byte)0xFF, Assert.Single(pair.Events, (item) => { return item.Verdict == ParcelVerdict.Advisory; }).Flags);
        var loss = Assert.Single(pair.Events, (item) => { return item.Verdict == ParcelVerdict.Loss; });
        Assert.Equal((5UL, 6UL, 1L, "server"), (loss.Awaited, loss.Came, loss.Connection, loss.ConnectionHandle));
        Assert.Contains("a parcel lost: 5 was awaited, and 6 came", Assert.Single(pair.Events, (item) => { return item.Event == "report"; }).Report, StringComparison.Ordinal);
        await pair.Send(BrokerParcels.Write(parcel with { Sequence = 6 }));
        await pair.Send(new byte[] { 0 });
        await pair.Send(BrokerParcels.Encode(parcel with { Kind = 0x0A, Sequence = 7 }));
        await pair.ServerAdapter.PublishRetained(new BrokerPublication { Topic = ["bead", "i", "client"], Payload = BrokerParcels.Write(parcel) });
        await pair.ClientAdapter.Subscribe(["other", "i", "client"]);
        await pair.ServerAdapter.Publish(new BrokerPublication { Topic = ["other", "i", "client"], Payload = BrokerParcels.Write(parcel) });
        await pair.Scheduler.WhenIdle();
        var received = pair.Events.Where(IsIncoming).ToArray();
        Assert.Equal([ParcelVerdict.Taken, ParcelVerdict.Copy, ParcelVerdict.Advisory, ParcelVerdict.Loss, ParcelVerdict.PairNotHeld, ParcelVerdict.NoParcel, ParcelVerdict.DoesNotRead, ParcelVerdict.Retained, ParcelVerdict.OffTopic], received.Select((item) => { return item.Verdict; }));
        foreach (var item in received.Where((item) => { return item.Verdict is ParcelVerdict.Retained or ParcelVerdict.OffTopic or ParcelVerdict.NoParcel; }))
        {
            Assert.Null(item.Layout);
            Assert.Null(item.Opener);
        }
    }

    // debugging 13.4
    [Fact]
    public async Task Traces_a_REFUSE_its_connect_awaited_as_taken_and_an_ACCEPT_no_connect_awaits_as_no_pair_held_the_RESET_it_draws_with_its_parcel()
    {
        await using var pair = await TracePair.Of();
        var peer = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" });

        // * a peer that holds a name and refuses each OPEN to it
        peer.Message += (message) =>
        {
            message.Settle();

            if (BrokerParcels.Read(message.Payload).Parcel is { Kind: BrokerParcelKinds.Open } open)
            {
                _ = peer.Publish(new BrokerPublication
                {
                    Topic = ["bead", "i", "client"],
                    Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Refuse, Opener = open.Opener, Sequence = 1, Status = 503 }),
                });
            }
        };
        await peer.Start();
        await peer.Subscribe(["bead", "s", "refusing"]);
        pair.Events.Clear();
        await Assert.ThrowsAnyAsync<Exception>(() =>
        {
            return pair.ClientParticipant.Client().Connect(new BrokerTransportClientConnectOptions { Server = "refusing", CancellationToken = TestContext.Current.CancellationToken });
        });
        await pair.Send(BrokerParcels.Write(pair.Accept with { Opener = 0xA1_00_00_00_00_00_00_09 }));
        Assert.Equal([("REFUSE", ParcelVerdict.Taken), ("ACCEPT", ParcelVerdict.PairNotHeld)], pair.Events.Where(IsIncoming).Select((item) => { return (item.Kind, item.Verdict); }));
        Assert.Single(pair.Events, (item) => { return item.Direction == "tx" && item.Kind == "RESET"; });
        await peer.Stop();
    }

    // debugging 13.3, 13.7
    [Fact]
    public async Task Traces_parcel_attempts_and_third_leg_handles_without_carried_bytes_credentials_or_an_acceptor_s_half()
    {
        await using var pair = await TracePair.Of();
        await pair.Client.Send(new TransportMessage(new byte[] { 0xDE, 0xAD, 0xBE, 0xEF }, false) { Credential = "trace-secret" });
        await pair.Scheduler.WhenIdle();
        var tx = Assert.Single(pair.Events, (item) => { return item.Direction == "tx" && item.Kind == "DATA"; });
        Assert.Equal((4, 1L, "server", true, false), (tx.CarriedBytes, tx.Connection, tx.ConnectionHandle, tx.HasCredential, tx.More));
        var rx = Assert.Single(pair.ServerEvents, (item) => { return item.Direction == "rx" && item.Kind == "DATA"; });
        Assert.Equal((4, 1L, pair.Handle, true, ParcelVerdict.Taken), (rx.CarriedBytes, rx.Connection, rx.ConnectionHandle, rx.HasCredential, rx.Verdict));
        Assert.Null(Assert.Single(pair.ServerEvents, (item) => { return item.Direction == "tx" && item.Kind == "ACCEPT"; }).ConnectionHandle);
        Assert.Equal(pair.Handle, Assert.Single(pair.ServerEvents, (item) => { return item.Direction == "rx" && item.Kind == "PING"; }).ConnectionHandle);
        var json = JsonSerializer.Serialize(pair.Events.Concat(pair.ServerEvents));
        Assert.DoesNotContain(pair.Accept.Acceptor.ToString("x16", CultureInfo.InvariantCulture), json, StringComparison.Ordinal);
        Assert.DoesNotContain("trace-secret", json, StringComparison.Ordinal);
        Assert.DoesNotContain("deadbeef", json, StringComparison.Ordinal);
        Assert.DoesNotContain("Acceptor", json, StringComparison.Ordinal);
        pair.ClientParticipant.TraceParcel(pair.Accept with { Kind = BrokerParcelKinds.Data, Flags = BrokerParcelFlags.Credential | BrokerParcelFlags.More, Carried = new byte[4], Credential = "trace-secret" }, new ParticipantDebugEvent { Event = "parcel" });
        Assert.Equal((4, true, true), (pair.Events.Last().CarriedBytes, pair.Events.Last().HasCredential, pair.Events.Last().More));
    }

    // debugging 13.1, 13.5, 13.8
    [Fact]
    public async Task Tells_completed_link_transitions_and_held_names_by_push_and_keeps_levels_available_by_pull()
    {
        await using var pair = await TracePair.Of();
        Assert.Equal(["interop"], pair.ServerParticipant.Names);
        Assert.Contains(pair.ServerEvents, (item) => { return item.Event == "names" && item.Name == "interop" && item.IsHeld == true && item.Group is null; });
        var before = pair.ClientParticipant.Incarnation;
        pair.ClientAdapter.Lose();
        await BrokerPair.Until(() => { return pair.Events.Count((item) => { return item.State == "up"; }) == 2; }, "its link connects again");
        var links = pair.Events.Where((item) => { return item.Event == "link"; }).ToArray();
        Assert.Equal(["up", "down", "up"], links.Select((item) => { return item.State; }));
        Assert.Equal([1L], links[1].Ended);
        Assert.NotEqual(before, pair.ClientParticipant.Incarnation);
        Assert.Equal(0, pair.ClientParticipant.Gauges().Counts["connections"]);
        await pair.Client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = TestContext.Current.CancellationToken });
        await pair.Scheduler.WhenIdle();
        Assert.Equal(2L, pair.Events.Last((item) => { return item.Kind == "PING" && item.Direction == "tx"; }).Connection);
        await pair.ClientParticipant.Stop();
        await pair.Server.Stop();
        Assert.Empty(pair.ServerParticipant.Names);
        Assert.False(pair.ServerEvents.Last((item) => { return item.Event == "names"; }).IsHeld);
        var stopped = pair.Events.Last((item) => { return item.Event == "link"; });
        Assert.Equal("stopped", stopped.State);
        Assert.Equal([2L], stopped.Ended);
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_a_stop_once_then_its_next_link_s_up_as_another_incarnation_and_nothing_after_a_dispose()
    {
        await using var pair = await TracePair.Of();
        var participant = pair.ClientParticipant;

        // * a stop, then another with no link between, which tells nothing
        await participant.Stop();
        await participant.Stop();
        await pair.Scheduler.WhenIdle();

        // * its next link, then its dispose, then nothing more: a stop, a dispose, a start refused
        await participant.Start();
        await pair.Scheduler.WhenIdle();
        await participant.DisposeAsync();
        await participant.Stop();
        await participant.DisposeAsync();
        await Assert.ThrowsAsync<ObjectDisposedException>(() => { return participant.Start(); });
        await pair.Scheduler.WhenIdle();
        var links = pair.Events.Where((item) => { return item.Event == "link"; }).ToArray();
        Assert.Equal(["up", "stopped", "up", "stopped"], links.Select((item) => { return item.State; }));
        Assert.Equal([1L], links[1].Ended);
        Assert.Equal(links[0].Incarnation, links[1].Incarnation);
        Assert.NotEqual(links[1].Incarnation, links[2].Incarnation);
        Assert.Equal(links[2].Incarnation, links[3].Incarnation);
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_each_name_its_stop_lets_go_once_its_broker_let_it_go_after_its_CLOSEs_and_before_its_stopped()
    {
        await using var pair = await TracePair.Of();
        var from = pair.ServerEvents.Count;

        await pair.ServerParticipant.Stop();

        var told = pair.ServerEvents.Skip(from).ToList();
        var close = told.FindIndex((item) => { return item.Kind == "CLOSE" && item.Direction == "tx"; });
        var names = told.FindIndex((item) => { return item.Event == "names"; });
        var stopped = told.FindIndex((item) => { return item.Event == "link" && item.State == "stopped"; });

        // * its CLOSE, then its name let go, once, then its stopped
        Assert.True(close >= 0 && close < names && names < stopped, $"its CLOSE at {close}, its name let go at {names}, its stopped at {stopped}");
        Assert.Equal([("interop", (bool?)false, (string?)null)], told.Where((item) => { return item.Event == "names"; }).Select((item) => { return (item.Name, item.IsHeld, item.Group); }));
        Assert.Empty(pair.ServerParticipant.Names);
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_each_name_its_stop_lets_go_once_its_adapter_let_it_go_at_once_after_its_CLOSEs_and_before_its_stopped()
    {
        await using var pair = await TracePair.LettingGoAtOnce();
        var from = pair.ServerEvents.Count;

        await pair.ServerParticipant.Stop();

        var told = pair.ServerEvents.Skip(from).ToList();
        var close = told.FindIndex((item) => { return item.Kind == "CLOSE" && item.Direction == "tx"; });
        var names = told.FindIndex((item) => { return item.Event == "names"; });
        var stopped = told.FindIndex((item) => { return item.Event == "link" && item.State == "stopped"; });

        // * its CLOSE, then its name let go, once, then its stopped
        Assert.True(close >= 0 && close < names && names < stopped, $"its CLOSE at {close}, its name let go at {names}, its stopped at {stopped}");
        Assert.Equal(1001, told[close].Code);
        Assert.Equal([("interop", (bool?)false, (string?)null)], told.Where((item) => { return item.Event == "names"; }).Select((item) => { return (item.Name, item.IsHeld, item.Group); }));
        Assert.Empty(pair.ServerParticipant.Names);
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_each_name_its_server_s_transport_lets_go_as_it_stops_once_its_adapter_let_it_go_at_once_after_its_CLOSEs_and_tells_no_link_event()
    {
        await using var pair = await TracePair.LettingGoAtOnce();
        var from = pair.ServerEvents.Count;

        // * a link event of its own would come in the stop's turns or the jobs they post: no timer
        // tells one later, the pair's heartbeats off and its clocks never stepped
        await pair.Server.Stop();
        await pair.Scheduler.WhenIdle();

        var told = pair.ServerEvents.Skip(from).ToList();
        var close = told.FindIndex((item) => { return item.Kind == "CLOSE" && item.Direction == "tx"; });
        var names = told.FindIndex((item) => { return item.Event == "names"; });

        // * its CLOSE, then its name let go, once, and its participant linked still
        Assert.True(close >= 0 && close < names, $"its CLOSE at {close}, its name let go at {names}");
        Assert.Equal(1001, told[close].Code);
        Assert.Equal([("interop", (bool?)false, (string?)null)], told.Where((item) => { return item.Event == "names"; }).Select((item) => { return (item.Name, item.IsHeld, item.Group); }));
        Assert.DoesNotContain(told, (item) => { return item.Event == "link"; });
        Assert.True(pair.ServerParticipant.IsLinked);
        Assert.Empty(pair.ServerParticipant.Names);
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_each_name_its_server_s_transport_lets_go_as_it_stops_once_its_broker_let_it_go_after_its_CLOSEs_and_tells_no_link_event()
    {
        await using var pair = await TracePair.Of();
        var from = pair.ServerEvents.Count;

        // * a link event of its own would come in the stop's turns or the jobs they post: no timer
        // tells one later, the pair's heartbeats off and its clocks never stepped
        await pair.Server.Stop();
        await pair.Scheduler.WhenIdle();

        var told = pair.ServerEvents.Skip(from).ToList();
        var close = told.FindIndex((item) => { return item.Kind == "CLOSE" && item.Direction == "tx"; });
        var names = told.FindIndex((item) => { return item.Event == "names"; });

        // * its CLOSE, then its name let go, once, and its participant linked still
        Assert.True(close >= 0 && close < names, $"its CLOSE at {close}, its name let go at {names}");
        Assert.Equal(1001, told[close].Code);
        Assert.Equal([("interop", (bool?)false, (string?)null)], told.Where((item) => { return item.Event == "names"; }).Select((item) => { return (item.Name, item.IsHeld, item.Group); }));
        Assert.DoesNotContain(told, (item) => { return item.Event == "link"; });
        Assert.True(pair.ServerParticipant.IsLinked);
        Assert.Empty(pair.ServerParticipant.Names);
    }

    // debugging 13.5
    [Fact]
    public async Task Tells_a_name_its_server_s_transport_lets_go_at_MaximumConnections_while_its_participant_stays_linked_then_tells_it_held_again_below_it()
    {
        // * the pair's client connects as the pair is built, so its name is let go then: its events
        // are read whole, from the first
        await using var pair = await TracePair.InGroupOf(1);
        static List<(string?, bool?, string?)> NamesOf(TracePair pair)
        {
            return [.. pair.ServerEvents.Where((item) => { return item.Event == "names"; }).Select((item) => { return (item.Name, item.IsHeld, item.Group); })];
        }

        // ! the let-go is told in a turn posted once its broker answered, which may be off the
        // scheduler and after an idle: waited for, never read at the pair's idle
        await WaitUntil(() => { return NamesOf(pair).Count >= 2; });

        // * held, then let go at its bound, its participant linked
        Assert.Equal([("interop", (bool?)true, (string?)"interop"), ("interop", (bool?)false, (string?)"interop")], NamesOf(pair));
        Assert.True(pair.ServerParticipant.IsLinked);
        Assert.Empty(pair.ServerParticipant.Names);

        // * held again once its one connection ended
        await pair.ClientParticipant.Stop();
        await pair.Scheduler.WhenIdle();
        Assert.Equal(("interop", (bool?)true, (string?)"interop"), NamesOf(pair)[^1]);
        Assert.True(pair.ServerParticipant.IsLinked);
        Assert.Equal(["interop"], pair.ServerParticipant.Names);
    }

    [Fact]
    public async Task Tells_a_takeover_once_after_clearing_names_and_connections_and_tells_no_later_link_transition()
    {
        await using var pair = await TracePair.Of();
        var completed = false;
        pair.ServerParticipant.Debug += (item) =>
        {
            if (item.State == "taken-over")
            {
                completed = pair.ServerParticipant.Names.Count == 0 && pair.ServerParticipant.Gauges().Counts["connections"] == 0;
            }
        };
        pair.ServerAdapter.TakeOver();
        await pair.Scheduler.WhenIdle();
        await pair.ServerParticipant.Stop();
        Assert.True(completed);
        Assert.Equal(["up", "taken-over"], pair.ServerEvents.Where((item) => { return item.Event == "link"; }).Select((item) => { return item.State; }));
    }

    [Fact]
    public async Task Tells_every_name_held_as_its_link_connects_to_a_listener_that_came_before_its_up_in_the_order_its_broker_acknowledged_them_and_no_let_go_of_a_name_it_was_not_told_held_debugging_13_5()
    {
        // * both held, b acknowledged first, the listener come between the two acknowledgements: one
        // server's transport serving both, so that both are asked at once
        {
            await using var served = await Served.Of([["a", "b"]]);

            await served.Relinked(2);
            Assert.True(served.Calling.GrantNameAt(1));
            await BrokerPair.Until(
                () =>
                {
                    return served.Participant.Names.Contains("b");
                },
                "b held");
            Assert.Equal(["b"], served.Participant.Names);

            var heard = served.Heard();

            Assert.True(served.Calling.GrantName());
            await BrokerPair.Until(
                () =>
                {
                    return heard.Contains("up");
                },
                "its link up");
            Assert.Equal(["names b held", "names a held", "up"], heard);
        }

        // * b let go before its up: never told, neither held nor let go. Its participant asks its
        // started servers' names together, b's server made first, so b is asked first (spec 15.21)
        {
            await using var served = await Served.Of([["b"], ["a"]]);

            await served.Relinked(2);
            Assert.True(served.Calling.GrantName());
            await BrokerPair.Until(
                () =>
                {
                    return served.Participant.Names.Contains("b") && served.Calling.Naming == 1;
                },
                "b held, a asked");

            var heard = served.Heard();
            var stopping = served.Servers[0].Stop();

            await BrokerPair.Until(
                () =>
                {
                    return !served.Participant.Names.Contains("b");
                },
                "b let go");
            Assert.True(served.Calling.GrantName());
            await stopping.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            await BrokerPair.Until(
                () =>
                {
                    return heard.Contains("up");
                },
                "its link up");
            Assert.Equal(["names a held", "up"], heard);
        }
    }

    // a participant whose server's transports serve the names given, each started, no listener of
    // its trace, linked anew at once once lost
    private sealed class Served : IAsyncDisposable
    {
        private Served(IReadOnlyList<IReadOnlyList<string>> servers)
        {
            var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = Scheduler });

            Inner = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
            Calling = new CallingAdapter(Inner);
            Participant = new BrokerParticipant(Calling, new BrokerParticipantOptions
            {
                Scheduler = Scheduler,
                Heartbeat = Timeout.InfiniteTimeSpan,
                Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.Zero) },
            });
            Servers = [.. servers.Select((names) =>
            {
                return Participant.Server(new BrokerTransportServerOptions { Names = names });
            })];
        }

        public SerialScheduler Scheduler { get; } = new();

        public MemoryBrokerAdapter Inner { get; }

        public CallingAdapter Calling { get; }

        public BrokerParticipant Participant { get; }

        public IReadOnlyList<BrokerTransportServer> Servers { get; }

        public static async Task<Served> Of(IReadOnlyList<IReadOnlyList<string>> servers)
        {
            var served = new Served(servers);

            foreach (var server in served.Servers)
            {
                await server.Start();
            }

            return served;
        }

        // its link lost, and `asked` subscriptions of its names held as it links anew
        public async Task Relinked(int asked)
        {
            Calling.HoldsNames = true;
            Inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return Calling.Naming == asked;
                },
                "its names asked anew");
        }

        // what a listener of its trace, come now, hears of its names and its link
        public ConcurrentQueue<string> Heard()
        {
            var heard = new ConcurrentQueue<string>();

            Participant.Debug += (debugEvent) =>
            {
                if (debugEvent.Event == "names")
                {
                    heard.Enqueue($"names {debugEvent.Name} {(debugEvent.IsHeld == true ? "held" : "let go")}");
                }
                else if (debugEvent.Event == "link")
                {
                    heard.Enqueue(debugEvent.State ?? "");
                }
            };

            return heard;
        }

        public async ValueTask DisposeAsync()
        {
            Calling.Unhold();
            await Participant.DisposeAsync();
        }
    }

    // debugging 13.6, 13.9
    [Fact]
    public async Task Reports_a_debug_listener_s_throw_and_calls_later_listeners_while_the_participant_carries_on()
    {
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }));
        var errors = new ConcurrentQueue<string>();
        var events = new ConcurrentQueue<ParticipantDebugEvent>();
        static void Throwing(ParticipantDebugEvent item)
        {
            throw new InvalidOperationException("debug listener");
        }
        participant.Error += (reason) => { errors.Enqueue(reason.Message); };
        Assert.False(participant.IsDebugging);
        participant.Debug += Throwing;
        participant.Debug += events.Enqueue;
        Assert.True(participant.IsDebugging);
        await participant.Start();
        Assert.True(participant.IsLinked);
        Assert.Equal(["link"], events.Select((item) => { return item.Event; }));
        Assert.Equal(["debug listener"], errors);
        participant.Debug -= Throwing;
        await participant.Stop();
        Assert.Equal(["up", "stopped"], events.Select((item) => { return item.State; }));
    }

    // debugging 13.10
    [Fact]
    public async Task Reads_no_clock_and_builds_no_trace_while_nobody_watches_a_parcel_taken_or_sent()
    {
        await using var pair = await TracePair.Of();
        pair.ClientParticipant.Debug -= pair.Events.Enqueue;
        Assert.False(pair.ClientParticipant.IsDebugging);
        var before = pair.Clock.Readings;
        var held = pair.Events.Count;
        await pair.Send(BrokerParcels.Write(pair.Accept with { Kind = BrokerParcelKinds.Pong, Flags = 0, Answers = 2, Sequence = 3 }));
        await pair.Client.Send(new TransportMessage(new byte[] { 1 }, false));
        await pair.Scheduler.WhenIdle();
        Assert.Equal(held, pair.Events.Count);
        Assert.Equal(before, pair.Clock.Readings);
        pair.ClientParticipant.Debug += pair.Events.Enqueue;
        await pair.Send(BrokerParcels.Write(pair.Accept with { Kind = BrokerParcelKinds.Pong, Flags = 0, Answers = 2, Sequence = 4 }));
        await pair.Client.Send(new TransportMessage(new byte[] { 2 }, false));
        await pair.Scheduler.WhenIdle();
        Assert.Equal(["rx", "tx"], pair.Events.Skip(held).Select((item) => { return item.Direction; }));
    }

    [Fact]
    public async Task Traces_malformed_held_parcels_copies_and_gaps_of_a_kind_to_come_and_a_layout_to_come_before_their_connection_ends()
    {
        foreach (var scenario in new[] { "malformed", "kind-zero", "next-kind", "gap-kind", "next-layout" })
        {
            await using var pair = await TracePair.Of();
            pair.Events.Clear();
            var parcel = pair.Accept with { Kind = BrokerParcelKinds.Ping, Flags = 0, Sequence = 3 };
            if (scenario == "next-kind")
            {
                await pair.Send(BrokerParcels.Encode(parcel with { Kind = 0x0A, Sequence = 1 }));
            }
            var payload = BrokerParcels.Encode(parcel with
            {
                Kind = scenario is "next-kind" or "gap-kind" ? (byte)0x0A : BrokerParcelKinds.Ping,
                Sequence = scenario == "gap-kind" ? 5UL : 3UL,
                Layout = scenario == "next-layout" ? (byte)0xB2 : (byte)0xB1,
                Flags = scenario == "next-layout" ? (byte)0xFF : (byte)0,
            });
            if (scenario == "malformed")
            {
                payload[3] = 1;
            }
            if (scenario == "kind-zero")
            {
                payload[1] = 0;
            }
            await pair.Send(payload);
            var rx = pair.Events.Where(IsIncoming).ToArray();
            ParcelVerdict?[] expected = scenario == "next-kind" ? [ParcelVerdict.Copy, ParcelVerdict.DoesNotRead] : [scenario == "gap-kind" ? ParcelVerdict.Loss : scenario == "next-layout" ? ParcelVerdict.Taken : ParcelVerdict.DoesNotRead];
            Assert.Equal(expected, rx.Select((item) => { return item.Verdict; }));
            Assert.Equal(scenario == "next-layout" ? (byte)0xFF : (byte)0, rx[^1].Flags);
            Assert.Equal(1L, rx[^1].Connection);
            if (scenario is "kind-zero" or "next-kind")
            {
                Assert.Equal(scenario == "kind-zero" ? "0x00" : "0x0A", rx[^1].Kind);
            }
            var close = Assert.Single(pair.Events, (item) => { return item.Direction == "tx" && item.Kind == "CLOSE"; });
            Assert.Equal(scenario == "gap-kind" ? 4000 : 1002, close.Code);
            Assert.Single(pair.Events, (item) => { return item.Event == "report"; });
            Assert.Equal(ReadyState.Closed, pair.Client.ReadyState);
        }
    }

    [Fact]
    public async Task Traces_held_names_and_departures_by_their_verdict_without_inventing_a_connection()
    {
        await using var pair = await TracePair.Of();
        pair.ServerEvents.Clear();
        async Task Publish(ReadOnlyMemory<byte> payload, string place)
        {
            await pair.ClientAdapter.Publish(new BrokerPublication { Payload = payload, Topic = ["bead", place, place == "s" ? "interop" : "client"] });
            await pair.Scheduler.WhenIdle();
        }
        await Publish(new byte[] { 0 }, "s");
        var open = new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = pair.Accept.Opener, Sequence = 1, Id = "client", Incarnation = pair.ClientParticipant.Incarnation, Bound = 1024 };
        var malformed = BrokerParcels.Encode(open);
        malformed[3] = 1;
        await Publish(malformed, "s");
        await Publish(BrokerParcels.Encode(open with { Kind = 0x80, Flags = 0xFF }), "s");
        await Publish(BrokerParcels.Encode(open with { Layout = 0xB2, Flags = 0xFF }), "s");
        await Publish(new byte[] { 0 }, "d");
        await Publish(BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Gone, Id = "client", Incarnation = ((UInt128)0x0101010101010101 << 64) | 0x0101010101010101 }), "d");
        var rx = pair.ServerEvents.Where(IsIncoming).ToArray();
        Assert.Equal([ParcelVerdict.NoParcel, ParcelVerdict.DoesNotRead, ParcelVerdict.Advisory, ParcelVerdict.Taken, ParcelVerdict.NoParcel, ParcelVerdict.Taken], rx.Select((item) => { return item.Verdict; }));
        Assert.Equal((byte)0xFF, rx[2].Flags);
        Assert.Equal((byte)0xFF, rx[3].Flags);
        Assert.All(rx, (item) => { Assert.Null(item.Connection); });
        Assert.Equal(2, pair.ServerEvents.Count((item) => { return item.Event == "report"; }));
        Assert.Equal(426, Assert.Single(pair.ServerEvents, (item) => { return item.Kind == "REFUSE"; }).Status);
        Assert.Equal(1, pair.Server.Gauges().Counts["connections"]);
    }

    [Fact]
    public async Task Keeps_only_each_parcel_kind_s_body_fields_and_the_prefix_when_no_body_reads()
    {
        await using var pair = await TracePair.Of();
        var sample = new BrokerParcel
        {
            Layout = 0xB1,
            Kind = BrokerParcelKinds.Open,
            Flags = 7,
            Opener = 0x0A0B0C0D0E0F1011,
            Acceptor = 0x0807060504030201,
            Sequence = 3,
            Id = "ada",
            Incarnation = ((UInt128)0x0101010101010101 << 64) | 0x0101010101010101,
            Bound = 1024,
            Status = 503,
            Carried = new byte[] { 1, 2 },
            Credential = "trace-secret",
            Answers = 2,
            Code = 1000,
        };
        foreach (var kind in new byte[] { 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0x0A, 0x7F, 0x80, 0xFF })
        {
            await pair.Scheduler.Run(() =>
            {
                pair.ClientParticipant.TraceParcel(sample with { Kind = kind }, new ParticipantDebugEvent { Event = "parcel" });
                return Task.CompletedTask;
            });
            var item = pair.Events.Last();
            Assert.Equal("0a0b0c0d0e0f1011", item.Opener);
            Assert.Equal(3UL, item.Sequence);
            Assert.Equal((byte)7, item.Flags);
            Assert.Equal(kind switch
            {
                0 => "0x00",
                1 => "OPEN",
                2 => "ACCEPT",
                3 => "REFUSE",
                4 => "DATA",
                5 => "PING",
                6 => "PONG",
                7 => "CLOSE",
                8 => "RESET",
                9 => "GONE",
                0x0A => "0x0A",
                0x7F => "0x7F",
                0x80 => "advisory 128",
                0xFF => "advisory 255",
                _ => null,
            }, item.Kind);
            Assert.Equal(kind is 1 or 2 or 9 ? "ada" : null, item.Id);
            Assert.Equal(kind is 1 or 2 or 9 ? string.Concat(Enumerable.Repeat("01", 16)) : null, item.Incarnation);
            Assert.Equal(kind is 1 or 2 ? 1024 : (long?)null, item.Bound);
            Assert.Equal(kind is 1 or 2 ? true : (bool?)null, item.Secure);
            Assert.Equal(kind == 3 ? 503 : (int?)null, item.Status);
            Assert.Equal(kind == 4 ? 2 : (int?)null, item.CarriedBytes);
            Assert.Equal(kind == 4 ? true : (bool?)null, item.More);
            Assert.Equal(kind == 4 ? true : (bool?)null, item.HasCredential);
            Assert.Equal(kind == 6 ? 2UL : (ulong?)null, item.Answers);
            Assert.Equal(kind == 7 ? 1000 : (int?)null, item.Code);
        }
        await pair.Scheduler.Run(() =>
        {
            pair.ClientParticipant.TraceParcel(sample with { Kind = BrokerParcelKinds.Open }, new ParticipantDebugEvent { Event = "parcel", Verdict = ParcelVerdict.DoesNotRead });
            return Task.CompletedTask;
        });
        Assert.Null(pair.Events.Last().Id);
        Assert.Null(pair.Events.Last().Secure);
    }

    [Fact]
    public async Task Pins_what_a_parcel_taken_and_sent_allocate_while_nobody_watches()
    {
        await using var pair = await TracePair.Of();
        pair.ClientParticipant.Debug -= pair.Events.Enqueue;
        var connection = new BrokerConnection(pair.ClientParticipant, new BrokerConnectionSetup
        {
            Owner = pair.Client,
            Opener = 1,
            Acceptor = 2,
            PeerId = "server",
            PeerIncarnation = 1,
            PeerBound = 65_536,
            IsPeerSecure = true,
            Sent = 1,
            Awaited = 1,
            MaximumUnsentBytes = long.MaxValue,
            IsHalfOpen = false,
        });
        var parcel = new BrokerParcel { Kind = BrokerParcelKinds.Pong, Answers = 2, Sequence = 1 };
        long[] Allocated()
        {
            var taken = long.MaxValue;
            var sent = long.MaxValue;
            for (var round = 0; round < 16; round += 1)
            {
                var next = parcel with { Sequence = parcel.Sequence + (ulong)round };
                var before = GC.GetAllocatedBytesForCurrentThread();
                connection.Take(next, (36, null));
                taken = Math.Min(taken, GC.GetAllocatedBytesForCurrentThread() - before);
                before = GC.GetAllocatedBytesForCurrentThread();
                connection.Publish(parcel);
                sent = Math.Min(sent, GC.GetAllocatedBytesForCurrentThread() - before);
            }
            parcel = parcel with { Sequence = parcel.Sequence + 16 };
            return [taken, sent];
        }
        await pair.Scheduler.Run(() =>
        {
            var unheard = Allocated();

            // * what is sent, pinned up to its broker's turn, which their one scheduler queues behind
            // this one and routes there (decision 0045)
            Assert.Equal(new long[] { 0, 1752 }, unheard);
            pair.ClientParticipant.Debug += pair.Events.Enqueue;
            var heard = Allocated();
            Assert.True(heard[0] > unheard[0]);
            Assert.True(heard[1] > unheard[1]);
            pair.ClientParticipant.Debug -= pair.Events.Enqueue;
            Assert.Equal(unheard, Allocated());
            return Task.CompletedTask;
        });
    }

    private static bool IsIncoming(ParticipantDebugEvent item)
    {
        return item.Direction == "rx";
    }

    // each publication as its topic, its length and its bytes, with what a participant draws zeroed
    // at its place in spec 15.17's layout: the opener's half, the acceptor's half, and an OPEN's or
    // an ACCEPT's incarnation, after its id
    private static List<string> PublishedOf(RecordingAdapter adapter)
    {
        return [.. adapter.Publications.Select((publication) =>
        {
            var bytes = publication.Payload.ToArray();

            Array.Clear(bytes, 4, 16);

            if (bytes[1] is BrokerParcelKinds.Open or BrokerParcelKinds.Accept)
            {
                Array.Clear(bytes, 28 + 1 + bytes[28], 16);
            }

            return $"{publication.Topic} {bytes.Length} {Convert.ToHexString(bytes)}";
        })];
    }

    private sealed class TracePair : IAsyncDisposable
    {
        private TracePair(Made made)
        {
            Broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = Scheduler });
            ClientAdapter = Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" });
            ServerAdapter = Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
            ClientRecording = new RecordingAdapter(ClientAdapter);
            ServerRecording = new RecordingAdapter(ServerAdapter);

            // ! a recording allocates as it publishes: a pair that pins allocations publishes bare
            ClientParticipant = new BrokerParticipant(made.IsRecorded ? ClientRecording : ClientAdapter, new BrokerParticipantOptions
            {
                Scheduler = Scheduler,
                Clock = Clock,
                Heartbeat = Timeout.InfiniteTimeSpan,
                Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.Zero) },
            });
            IBrokerAdapter serverAdapter = made switch
            {
                { ServerAdapterOf: { } adapterOf } => adapterOf(ServerAdapter),
                { Control: { } control } => new ControlledNames(ServerAdapter, control),
                { IsAtOnce: true } => new AtOnceAdapter(ServerAdapter),
                { IsRecorded: true } => ServerRecording,
                _ => ServerAdapter,
            };
            ServerParticipant = new BrokerParticipant(serverAdapter, new BrokerParticipantOptions
            {
                Scheduler = Scheduler,
                Heartbeat = Timeout.InfiniteTimeSpan,
                Reconnect = made.IsRelinkedAtOnce ? new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.Zero) } : null,
            });

            // a pair that nobody listens to leaves its events empty
            if (made.IsTraced)
            {
                ClientParticipant.Debug += Events.Enqueue;
                ServerParticipant.Debug += ServerEvents.Enqueue;
            }

            ClientAdapter.Message += (message) =>
            {
                if (BrokerParcels.Read(message.Payload).Parcel is { Kind: BrokerParcelKinds.Accept } accept)
                {
                    Accept = accept;
                }
            };
            var serving = new BrokerTransportServerOptions { Names = ["interop"] };
            if (made.MaximumConnections is { } maximumConnections)
            {
                serving = serving with { IsInGroup = true, MaximumConnections = maximumConnections };
            }
            Server = ServerParticipant.Server(serving);
            Server.Connection += (handle) => { Handle = handle; };
            Client = ClientParticipant.Client();
        }

        public SerialScheduler Scheduler { get; } = new();
        public ReadingClock Clock { get; } = new();
        public MemoryBroker Broker { get; }
        public MemoryBrokerAdapter ClientAdapter { get; }
        public MemoryBrokerAdapter ServerAdapter { get; }

        // what each participant published, through its adapter, on a pair made to record it
        public RecordingAdapter ClientRecording { get; }
        public RecordingAdapter ServerRecording { get; }
        public BrokerParticipant ClientParticipant { get; }
        public BrokerParticipant ServerParticipant { get; }
        public BrokerTransportClient Client { get; }
        public BrokerTransportServer Server { get; }
        public BrokerParcel Accept { get; private set; } = null!;
        public string Handle { get; private set; } = "";
        public ConcurrentQueue<ParticipantDebugEvent> Events { get; } = new();
        public ConcurrentQueue<ParticipantDebugEvent> ServerEvents { get; } = new();

        public static Task<TracePair> Of()
        {
            return Of(new Made { IsTraced = true });
        }

        public static Task<TracePair> ForMatrix(NameControl control, int? maximumConnections = null)
        {
            return Of(new Made { IsTraced = true, Control = control, MaximumConnections = maximumConnections });
        }

        // a pair that records what each participant publishes, listened to or not
        public static Task<TracePair> Recorded(bool isTraced)
        {
            return Of(new Made { IsTraced = isTraced, IsRecorded = true });
        }

        // a pair whose server participant's adapter lets a name go at once (spec 15.24, 15.33)
        public static Task<TracePair> LettingGoAtOnce()
        {
            return Of(new Made { IsTraced = true, IsAtOnce = true });
        }

        // a pair whose server's transport serves its name in a group, up to that many connections
        // (spec 15.18)
        public static Task<TracePair> InGroupOf(int maximumConnections)
        {
            return Of(new Made { IsTraced = true, MaximumConnections = maximumConnections });
        }

        // a pair as `made` says, traced, its server's participant linked again at once once lost
        public static Task<TracePair> Over(Made made)
        {
            return Of(made with { IsTraced = true, IsRelinkedAtOnce = true });
        }

        private static async Task<TracePair> Of(Made made)
        {
            var pair = new TracePair(made);
            if (!made.IsStarted)
            {
                return pair;
            }
            await pair.Server.Start();
            if (made.IsConnected && made.Control?.ConnectInitially != false)
            {
                await pair.Client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = TestContext.Current.CancellationToken });
            }
            await pair.Scheduler.WhenIdle();
            if (made.IsConnected && made.Control?.ConnectInitially != false)
            {
                Assert.NotNull(pair.Accept);
                Assert.NotEmpty(pair.Handle);
                if (made.Control is not null)
                {
                    await WaitUntil(() => { return pair.Server.Gauges().Counts["connections"] == 1; });
                    if (made.MaximumConnections == 1)
                    {
                        await WaitUntil(() => { return pair.ServerParticipant.Names.Count == 0; });
                    }
                }
            }
            return pair;
        }

        public async Task Send(ReadOnlyMemory<byte> payload)
        {
            await ServerAdapter.Publish(new BrokerPublication { Topic = ["bead", "i", "client"], Payload = payload });
            await Scheduler.WhenIdle();
        }

        // what the test releases before its participants' disposes, which await what it holds
        public Action? Disposing { get; set; }

        public async ValueTask DisposeAsync()
        {
            Disposing?.Invoke();
            await ClientParticipant.DisposeAsync();
            await ServerParticipant.DisposeAsync();
        }

        // how a pair is made: listened to, recorded, its server's adapter letting a name go at once
        // or the one a test wraps around its own, its server's transport in a group of that many
        // connections, its server's participant linked again at once once lost, its server's
        // transport started and its client connected unless told
        public sealed record Made
        {
            public NameControl? Control { get; init; }
            public bool IsTraced { get; init; }

            public bool IsRecorded { get; init; }

            public bool IsAtOnce { get; init; }

            public int? MaximumConnections { get; init; }

            public Func<MemoryBrokerAdapter, IBrokerAdapter>? ServerAdapterOf { get; init; }

            public bool IsRelinkedAtOnce { get; init; }

            public bool IsStarted { get; init; } = true;

            public bool IsConnected { get; init; } = true;
        }
    }

    private sealed class ReadingClock : TimeProvider
    {
        public int Readings { get; private set; }

        public override DateTimeOffset GetUtcNow()
        {
            Readings += 1;
            return DateTimeOffset.UnixEpoch;
        }

        public override long GetTimestamp()
        {
            Readings += 1;
            return 0;
        }
    }
}
