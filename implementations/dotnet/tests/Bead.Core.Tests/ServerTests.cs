using System.Collections.Concurrent;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Bead.Interop;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary>
/// <see cref="Server{TData}"/> over a transport a test scripts, on a clock a test moves: its layers,
/// the admission that needs a session, the timeouts of section 13.7 of the spec, which no
/// conversation reaches, the closes it asks for — once, and what one that fails or finds its
/// connection gone leaves — and what its disposal lets go of. What a client sees of its sessions on
/// the wire is the conversations' to play.
/// </summary>
public sealed class ServerTests : IAsyncLifetime
{
    // constants

    private const string Handle = "type=WS;ip=127.0.0.1;port=50001;ordinal=1";

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    // how long a command waits for its answer here
    private static readonly TimeSpan CommandTimeout = TimeSpan.FromMilliseconds(10);

    // how long a connection may stay silent, in the tests of a dispose
    private static readonly TimeSpan Silence = TimeSpan.FromSeconds(5);

    // how long a call waits that no test means to time out
    private static readonly TimeSpan Hour = TimeSpan.FromHours(1);

    // an intake whose first envelope untaken pauses its connection
    private static readonly IntakeLimits One = new() { MaximumUntakenEnvelopes = 1 };

    private readonly FakeTimeProvider _time = new();
    private readonly SerialScheduler _scheduler = new();
    private ScriptedTransport _transport;
    private Server<string>? _server;

    // the transport runs on the test's clock, which every layer of the server takes
    public ServerTests()
    {
        _transport = new ScriptedTransport { Clock = _time };
    }

    // helpers

    private Server<string> Server
    {
        get
        {
            return _server!;
        }
    }

    private void Start(TimeSpan connectionInactivityTimeout)
    {
        Start(new ServerOptions { ConnectionInactivityTimeout = connectionInactivityTimeout });
    }

    private void Start(ServerOptions options)
    {
        _server = new Server<string>(
            _transport,
            options with
            {
                ResolverScheduler = _scheduler,
                Scheduler = _scheduler,
            });
        InteropHandlers.Offer(Server);
    }

    // a server on a transport and a clock of its own, which refuses a timer when a test tells it to
    private RefusingClock StartRefusing(TimeSpan connectionInactivityTimeout)
    {
        var clock = new RefusingClock(_time);

        _transport = new ScriptedTransport { Clock = clock };
        Start(connectionInactivityTimeout);

        return clock;
    }

    // what the server's router reports from now on, each with its connection and how many closes its
    // transport was asked before it
    private List<(Exception Reason, string? ConnectionHandle, int Closes)> Reporting()
    {
        var reports = new List<(Exception Reason, string? ConnectionHandle, int Closes)>();
        var transport = _transport;

        Server.Router.Error += (reason, connectionHandle) =>
        {
            reports.Add((reason, connectionHandle, transport.Closed.Count));
        };

        return reports;
    }

    // a request for echo delivered, and its answer read
    private async Task Echoed(uint callId)
    {
        var sent = _transport.Sent.Count;

        await Deliver(RequestOf(callId, ("echo", false)));
        Assert.Equal(sent + 1, _transport.Sent.Count);
        Assert.Equal(callId, Assert.IsType<ResultHeader>(_transport.Read(sent).Header).CallId);
    }

    // disposes the server within its test, so the test's end does not again
    private async Task<Server<string>> DisposeServer()
    {
        var server = Server;

        _server = null;
        await server.DisposeAsync();

        return server;
    }

    private async Task Deliver(Envelope envelope)
    {
        _transport.Deliver(EnvelopeCodec.WriteEnvelope(envelope));
        await _scheduler.WhenIdle();
    }

    private async Task Advance(TimeSpan by)
    {
        _time.Advance(by);
        await _scheduler.WhenIdle();
    }

    // a server of the test's schedulers over a transport that acts as its test tells it, and what its
    // router's `Error` heard
    private (Server<string> Server, List<(string Message, string? ConnectionHandle)> Errors) ServerOver(ActingServerTransport transport, ServerOptions? options = null)
    {
        var server = new Server<string>(transport, (options ?? new ServerOptions()) with { ResolverScheduler = _scheduler, Scheduler = _scheduler });
        var errors = new List<(string, string?)>();

        server.Router.Error += (reason, connectionHandle) =>
        {
            errors.Add((reason.Message, connectionHandle));
        };

        return (server, errors);
    }

    // what the schedulers of a server hold, run, and what that queued behind it
    private async Task Settle()
    {
        for (var round = 0; round < 3; round += 1)
        {
            await _scheduler.WhenIdle();
        }
    }

    // a server over a clock that throws as a timer is let go of once told to, a connection open and a
    // call it answers, waiting on its signal; the connection in a session that has both timeouts when asked
    private async Task<Timing> StartTiming(bool hasSession = false)
    {
        var clock = new UnclearingClock(_time);
        var transport = new ActingServerTransport { Clock = clock };
        var (server, errors) = ServerOver(transport, new ServerOptions { ConnectionInactivityTimeout = Silence });
        var signals = new List<CancellationToken>();

        server.Router.RegisterResolver(new UnansweringResolver(signals.Add));
        transport.Open(Handle);

        if (hasSession)
        {
            server.Sessions.Set(server.Sessions.Create(Handle) with { ConnectionInactivityTimeout = Silence, SessionInactivityTimeout = Silence * 10 });
        }

        transport.Deliver(Acting.RequestOf(1), Handle);
        await Settle();
        Assert.Single(signals);

        return new Timing(clock, transport, server) { Errors = errors, Signals = signals };
    }

    private sealed record Timing(UnclearingClock Clock, ActingServerTransport Transport, Server<string> Server)
    {
        public required List<(string Message, string? ConnectionHandle)> Errors { get; init; }

        public required List<CancellationToken> Signals { get; init; }
    }

    // three calls of the server's, ended as told once its clock throws as each timer is let go of
    private async Task EndsEachCall(string ending, bool hasSession)
    {
        var timing = await StartTiming(hasSession);
        var (transport, server) = (timing.Transport, timing.Server);
        var timeout = TimeSpan.FromMilliseconds(200);
        var callIds = new List<uint>();
        var calls = Enumerable.Range(0, 3).Select((_) =>
        {
            return Acting.CallOf(server.Router, (Handle, ending == "timeouts" ? timeout : Hour, callIds));
        }).ToList();
        Task? disposed = null;

        await Settle();
        Assert.Equal(3, callIds.Count);
        timing.Clock.Refuse();

        switch (ending)
        {
            case "answers":
                foreach (var callId in callIds)
                {
                    transport.Deliver(Acting.ResultOf(callId), Handle);
                }

                break;
            case "close":
                transport.CloseFromPeer(Handle);
                break;
            case "dispose":
                disposed = server.DisposeAsync().AsTask();
                break;
            default:
                _time.Advance(timeout);
                break;
        }

        var outcomes = await Task.WhenAll(calls.Select(Acting.OutcomeOf));

        await Settle();
        Assert.All(outcomes, (outcome) =>
        {
            Assert.Contains(
                ending switch
                {
                    "answers" => Acting.Settled,
                    "close" => "the connection closed before the answer",
                    "dispose" => Acting.Unanswered,
                    _ => "200 milliseconds",
                },
                outcome,
                StringComparison.Ordinal);
        });
        Assert.Equal([Acting.Uncleared], timing.Errors.Select((error) =>
        {
            return error.Message;
        }).Distinct());
        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(disposed ?? Task.CompletedTask));

        if (ending is "close" or "dispose")
        {
            var gauges = await server.Gauges();

            Assert.True(timing.Signals[0].IsCancellationRequested);
            Assert.Empty(Acting.Kept(gauges.Server, gauges.Sessions));
        }

        // ! gone before the next play moves the clock they share
        await server.DisposeAsync();
    }

    private static Envelope RequestOf(uint callId, (string ProcedureName, bool OpensSubscription) call)
    {
        return RequestOf(callId, call, "null");
    }

    private static Envelope RequestOf(uint callId, (string ProcedureName, bool OpensSubscription) call, string payload)
    {
        var procedure = InteropProcedures.All.Single((described) =>
        {
            return described.Procedure.ProcedureName == call.ProcedureName;
        }).Procedure;

        return new Envelope
        {
            Header = new RequestHeader
            {
                CallId = callId,
                ServiceId = procedure.ServiceId,
                ProcedureId = procedure.ProcedureId,
                OpensSubscription = call.OpensSubscription,
            },
            Payload = Encoding.UTF8.GetBytes(payload),
        };
    }

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    // what the clock command, which a client offers, fails with: asked of the connection with the
    // close on timeout given, of a client that never answers; it goes out at once
    private Task<Exception?> Asked(bool? closeOnTimeout)
    {
        var clock = Server.Services.GetCommand(
            InteropProcedures.Clock.Procedure,
            new RequestDependencies<JsonElement, JsonElement> { Serializer = new JsonPayloads() });

        return Record.ExceptionAsync(() =>
        {
            return clock.To(Handle)(JsonSerializer.SerializeToElement(0), new CommandOptions { CloseOnTimeout = closeOnTimeout, Timeout = CommandTimeout });
        }).AsTask();
    }

    // the clock command as a session listener asks it of its connection, the first time alone: how each
    // call it made settled
    private (Action Ask, List<Task<string>> Made) Asking()
    {
        var clock = Server.Services.GetCommand(
            InteropProcedures.Clock.Procedure,
            new RequestDependencies<JsonElement, JsonElement> { Serializer = new JsonPayloads() });
        var made = new List<Task<string>>();

        return (() =>
        {
            if (made.Count == 0)
            {
                made.Add(Acting.OutcomeOf(clock.To(Handle)(JsonSerializer.SerializeToElement(0))));
            }
        }, made);
    }

    // what the client reads, in order: a request by its procedure, a failure by its code
    private List<string> ReadByClient()
    {
        return [.. Enumerable.Range(0, _transport.Sent.Count).Select((index) =>
        {
            var envelope = _transport.Read(index);

            return envelope switch
            {
                { Header: RequestHeader header } => $"REQUEST {header.ProcedureId}",
                { Failure: { } failure } => $"FAILURE {(ProtocolCode)failure.Code}",
                _ => envelope.Header.Kind.ToString().ToUpperInvariant(),
            };
        })];
    }

    private static string ClockRead
    {
        get
        {
            return $"REQUEST {InteropProcedures.Clock.Procedure.ProcedureId}";
        }
    }

    // what the clock command fails with once its timeout passed, unanswered
    private async Task<Exception?> Unanswered(bool? closeOnTimeout)
    {
        var asking = Asked(closeOnTimeout);

        await _scheduler.WhenIdle();
        await Advance(CommandTimeout);

        return await asking.WaitAsync(Patience, Cancelled);
    }

    // a request for echo, to destination 7 behind the server
    private static Envelope RelayedOf(uint callId)
    {
        var relayed = RequestOf(callId, ("echo", false));

        return new Envelope { Header = (RequestHeader)relayed.Header with { DestinationId = 7 }, Payload = relayed.Payload };
    }

    // a request for a procedure nobody answers
    private static Envelope UnknownRequestOf(uint callId)
    {
        return new Envelope
        {
            Header = new RequestHeader { CallId = callId, ServiceId = 1, ProcedureId = 99 },
            Payload = Encoding.UTF8.GetBytes("null"),
        };
    }

    private static SessionToken TokenOf(byte value)
    {
        var bytes = new byte[SessionToken.Bytes];

        Array.Fill(bytes, value);

        return SessionToken.FromBytes(bytes);
    }

    // definition

    [Fact]
    public async Task Takes_the_sessions_defaults_through_its_server_options()
    {
        Start(new ServerOptions
        {
            Sessions = new SessionManagerOptions
            {
                ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(33),
                SessionInactivityTimeout = TimeSpan.FromMilliseconds(47),
            },
        });
        _transport.Open(Handle);
        await _scheduler.WhenIdle();

        var stored = Server.Sessions.Set(Server.Sessions.Create(Handle) with
        {
            ConnectionInactivityTimeout = null,
            SessionInactivityTimeout = null,
        });

        Assert.Equal(TimeSpan.FromMilliseconds(33), stored.ConnectionInactivityTimeout);
        Assert.Equal(TimeSpan.FromMilliseconds(47), stored.SessionInactivityTimeout);
        Assert.Equal(stored, Server.Sessions.Get(Handle));
    }

    [Fact]
    public async Task Keeps_a_session_per_connection_its_token_drawn_as_it_is_first_stored()
    {
        await using var server = new Server<JsonElement>(_transport, new ServerOptions
        {
            ConnectionInactivityTimeout = Timeout.InfiniteTimeSpan,
            ResolverScheduler = _scheduler,
            Scheduler = _scheduler,
        });
        var sessions = server.Sessions;

        _transport.Open(Handle);
        await _scheduler.WhenIdle();
        Assert.False(sessions.Has(Handle));

        var stored = sessions.Set(sessions.Create(Handle) with { Data = JsonSerializer.SerializeToElement(new { name = "ada" }) });

        Assert.NotNull(stored.SessionToken);
        Assert.True(sessions.Has(Handle));
        Assert.Equal("ada", sessions.Get(Handle)!.Data.GetProperty("name").GetString());
        Assert.Equal([Handle], sessions.ConnectionHandles());
        Assert.True(sessions.Delete(Handle));
        Assert.False(sessions.Has(Handle));
        Assert.False(sessions.Delete(Handle));
    }

    [Fact]
    public async Task Gauges_each_layer_and_passes_a_server_that_keeps_nothing_it_should_not()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        await _scheduler.WhenIdle();

        Assert.Equal(0, (await Server.Gauges()).Router.Orphans);
        Assert.Equal(HealthStatus.Pass, (await Server.Health()).Status);
    }

    [Fact]
    public async Task Set_refuses_a_timeout_spec_1_4_does_not_hold_as_it_is_made_and_stores_nothing()
    {
        Start(Timeout.InfiniteTimeSpan);
        var sessions = Server.Sessions;

        _transport.Open(Handle);
        await _scheduler.WhenIdle();

        foreach (var refused in new[]
        {
            sessions.Create(Handle) with { ConnectionInactivityTimeout = TimeSpan.Zero },
            sessions.Create(Handle) with { SessionInactivityTimeout = TimeSpan.FromMilliseconds(2_147_483_648) },
        })
        {
            Assert.StartsWith("an inactivity timeout is a number of milliseconds from 1 to 2147483647", Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                sessions.Set(refused);
            }).Message, StringComparison.Ordinal);
        }

        Assert.False(sessions.Has(Handle));
        sessions.Set(sessions.Create(Handle));
        Assert.True(sessions.Has(Handle));
    }

    public ValueTask InitializeAsync()
    {
        return ValueTask.CompletedTask;
    }

    public async ValueTask DisposeAsync()
    {
        if (_server is not null)
        {
            await _server.DisposeAsync();
        }
    }

    [Fact]
    public async Task Ends_a_session_past_its_timeout_with_its_subscriptions_and_keeps_its_connection_for_the_server_s_own_timeout_counted_from_its_end()
    {
        Start(TimeSpan.FromSeconds(3));
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle) with
        {
            ConnectionInactivityTimeout = TimeSpan.FromSeconds(5),
            SessionInactivityTimeout = TimeSpan.FromSeconds(1),
        });
        await Deliver(RequestOf(1, ("ticks", true)));

        var answer = _transport.Read(0);

        Assert.Equal(new ResultHeader { CallId = 1, Credential = Server.Sessions.SessionTokenOf(Handle) }, answer.Header);

        // the session timeout ends it, its subscription with SESSION_REQUIRED, the end announced
        await Advance(TimeSpan.FromSeconds(1));
        Assert.False(Server.Sessions.Has(Handle));

        var ended = _transport.Read(1);

        Assert.Equal(new FailureHeader { CallId = 1, Credential = Credential.None }, ended.Header);
        Assert.Equal((ushort)ProtocolCode.SessionRequired, ended.Failure!.Code);
        Assert.Empty(_transport.Closed);

        // the connection stays, then goes once silent past the server's own timeout, not the
        // session's
        await Advance(TimeSpan.FromSeconds(3) - TimeSpan.FromMilliseconds(1));
        Assert.Empty(_transport.Closed);
        await Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal([Handle], _transport.Closed);
    }

    [Fact]
    public async Task Closes_a_session_s_connection_silent_past_its_connection_timeout_unless_it_speaks()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle) with { ConnectionInactivityTimeout = TimeSpan.FromSeconds(2) });

        await Advance(TimeSpan.FromSeconds(1.5));
        await Deliver(RequestOf(1, ("echo", false)));
        await Advance(TimeSpan.FromSeconds(1.5));
        Assert.Empty(_transport.Closed);
        await Advance(TimeSpan.FromSeconds(0.5));
        Assert.Equal([Handle], _transport.Closed);
    }

    [Fact]
    public async Task Closes_a_connection_without_a_session_silent_past_the_server_s_own_timeout()
    {
        Start(TimeSpan.FromSeconds(3));
        _transport.Open(Handle);

        await Advance(TimeSpan.FromSeconds(2));
        await Deliver(RequestOf(1, ("echo", false)));
        await Advance(TimeSpan.FromSeconds(2));
        Assert.Empty(_transport.Closed);
        await Advance(TimeSpan.FromSeconds(1));
        Assert.Equal([Handle], _transport.Closed);
    }

    [Fact]
    public async Task Keeps_a_connection_whose_session_is_stored_as_its_message_is_taken_past_the_server_s_own_timeout()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, errors) = ServerOver(transport, new ServerOptions { ConnectionInactivityTimeout = Silence, Intake = One });

        transport.Open(Handle);
        await Settle();

        // as a turn of the router's does on its own thread, once the message was found to come in no session
        transport.Pausing = () =>
        {
            transport.Pausing = null;
            server.Sessions.Set(server.Sessions.Create(Handle));
        };
        transport.Deliver(Acting.RequestOf(1), Handle);
        await Settle();
        await Advance(Silence);
        await Settle();

        Assert.NotNull(server.Sessions.Get(Handle));
        Assert.Empty(transport.Closed);
        Assert.Empty(errors);
    }

    [Fact]
    public async Task Closes_past_the_server_s_own_timeout_a_connection_whose_session_another_thread_ended_as_it_was_stored()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, errors) = ServerOver(transport, new ServerOptions { ConnectionInactivityTimeout = Silence });
        var storing = Task.CompletedTask;

        transport.Open(Handle);
        await Settle();

        // the server's lock is held here: it hears of the session stored once it has heard of its end
        transport.Gauging = () =>
        {
            storing = Task.Run(() =>
            {
                server.Sessions.Set(server.Sessions.Create(Handle));
            });
            Assert.True(SpinWait.SpinUntil(() => { return server.Sessions.Has(Handle); }, Patience));
            Assert.True(server.Sessions.Delete(Handle));
        };
        await server.Gauges();
        await storing;
        await Settle();
        Assert.Null(server.Sessions.Get(Handle));
        await Advance(Silence);
        await Settle();

        Assert.Equal([Handle], transport.Closed);
        Assert.Empty(errors);
    }

    // docs/support.md, the row on what a session operation has done as it returns
    [Fact]
    public async Task The_end_of_a_session_told_late_ends_the_subscription_made_in_the_session_another_thread_stored_since()
    {
        var deleting = Task.CompletedTask;

        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        await Settle();

        // the server's lock is held here: it hears of the first session's end once a call subscribed in the next
        _transport.Gauging = () =>
        {
            deleting = Task.Run(() =>
            {
                Server.Sessions.Delete(Handle);
            });
            Assert.True(SpinWait.SpinUntil(() => { return !Server.Sessions.Has(Handle); }, Patience));
            Server.Sessions.Set(Server.Sessions.Create(Handle));
            _transport.Deliver(EnvelopeCodec.WriteEnvelope(RequestOf(1, ("ticks", true))));
            Assert.True(SpinWait.SpinUntil(() => { return _transport.Sent.Count > 0; }, Patience));
        };
        await Server.Gauges();
        await deleting;
        await Settle();

        Assert.True(Server.Sessions.Has(Handle));
        Assert.Equal(["RESULT", "FAILURE SessionRequired"], ReadByClient());
    }

    [Fact]
    public async Task Ignores_listens_outside_a_connection_and_unmatched_endings_without_changing_its_inactivity_deadline()
    {
        const string second = "type=WS;ip=127.0.0.1;port=50002;ordinal=2";

        Start(TimeSpan.FromMilliseconds(60));
        _transport.Listening(true);
        _transport.Listening(false);
        await Advance(TimeSpan.FromMilliseconds(100));

        var counts = (await Server.Gauges()).Server.Counts;

        Assert.Equal((0L, 0L), (counts["connections"], counts["listening"]));
        Assert.Empty(_transport.Closed);

        _transport.Open(Handle);
        await Advance(TimeSpan.FromMilliseconds(40));
        _transport.Listening(false);

        counts = (await Server.Gauges()).Server.Counts;

        Assert.Equal((1L, 1L, 0L), (counts["connections"], counts["idle"], counts["listening"]));
        await Advance(TimeSpan.FromMilliseconds(19));
        Assert.Empty(_transport.Closed);
        await Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal([Handle], _transport.Closed);

        _transport.CloseFromPeer(Handle);
        _transport.Listening(true);
        _transport.Listening(false);
        await _scheduler.WhenIdle();

        counts = (await Server.Gauges()).Server.Counts;

        Assert.Equal((0L, 0L), (counts["connections"], counts["listening"]));

        _transport.Open(second);
        _transport.Listening(true, second);
        await Advance(TimeSpan.FromSeconds(1));
        Assert.Equal([Handle], _transport.Closed);

        counts = (await Server.Gauges()).Server.Counts;

        Assert.Equal((1L, 1L), (counts["connections"], counts["listening"]));

        _transport.Listening(false, second);
        await Advance(TimeSpan.FromMilliseconds(59));
        Assert.Equal([Handle], _transport.Closed);
        await Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal([Handle, second], _transport.Closed);
        Assert.Equal(0, (await Server.Gauges()).Server.Counts["listening"]);
    }

    [Fact]
    public async Task A_listen_held_is_no_silence_a_connection_with_no_session_is_not_closed_while_one_is_and_is_closed_the_server_s_own_timeout_after_the_last_ends()
    {
        Start(TimeSpan.FromMilliseconds(60));
        _transport.Open(Handle);
        await Advance(TimeSpan.FromMilliseconds(40));
        _transport.Listening(true);

        // held: no timer runs, a message meanwhile arms none, and a second listen said before the
        // first ends keeps the connection held
        await Deliver(UnknownRequestOf(1));
        await Advance(TimeSpan.FromSeconds(1));
        _transport.Listening(true);
        _transport.Listening(false);
        await Advance(TimeSpan.FromSeconds(1));
        Assert.Equal((0, 1L), (_transport.Closed.Count, (await Server.Gauges()).Server.Counts["listening"]));

        // the last ends: the silence counts anew from it
        _transport.Listening(false);
        await Advance(TimeSpan.FromMilliseconds(59));
        Assert.Empty(_transport.Closed);
        await Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal([Handle], _transport.Closed);
        Assert.Equal(0, (await Server.Gauges()).Server.Counts["listening"]);
    }

    [Fact]
    public async Task A_listen_held_is_no_silence_for_a_session_s_connection_timeout_either_a_message_meanwhile_restarts_its_session_timer_alone_and_the_listen_s_end_counts_anew()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);

        // a session opened while a listen is held, as a client over HTTP logs in: its session timer alone
        _transport.Listening(true);
        await Deliver(RequestOf(1, ("login", false), "{\"name\":\"ada\",\"connectionTimeout\":100,\"sessionTimeout\":1000}"));

        // a message, and a session opened anew, each restart the session timer alone
        await Advance(TimeSpan.FromMilliseconds(200));
        await Deliver(UnknownRequestOf(3));
        await Deliver(RequestOf(5, ("login", false), "{\"name\":\"bob\",\"connectionTimeout\":100,\"sessionTimeout\":1000}"));

        var lastActivity = Server.Sessions.Get(Handle)!.LastActivity;

        await Advance(TimeSpan.FromMilliseconds(400));
        Assert.Empty(_transport.Closed);

        // the listen's end starts the connection timer from it, and leaves the session timer and the
        // session's activity to the messages: a listen is no message
        _transport.Listening(false);
        Assert.Equal(lastActivity, Server.Sessions.Get(Handle)!.LastActivity);
        await Advance(TimeSpan.FromMilliseconds(99));
        Assert.Empty(_transport.Closed);
        await Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal([Handle], _transport.Closed);
        await Advance(TimeSpan.FromMilliseconds(499));
        Assert.True(Server.Sessions.Has(Handle));
        await Advance(TimeSpan.FromMilliseconds(1));
        Assert.False(Server.Sessions.Has(Handle));
    }

    [Fact]
    public async Task A_session_s_session_timeout_ends_its_session_while_a_listen_is_held_its_subscription_s_failure_goes_out_and_the_connection_stays_held()
    {
        Start(TimeSpan.FromMilliseconds(60));
        _transport.Open(Handle);
        await Deliver(RequestOf(1, ("login", false), "{\"name\":\"ada\",\"connectionTimeout\":100,\"sessionTimeout\":30}"));
        await Deliver(RequestOf(3, ("ticks", true)));
        _transport.Listening(true);
        await Advance(TimeSpan.FromMilliseconds(30));

        // over HTTP, the failure is what the listen held brings back
        var ended = _transport.Read(2);

        Assert.Equal(new FailureHeader { CallId = 3, Credential = Credential.None }, ended.Header);
        Assert.Equal((ushort)ProtocolCode.SessionRequired, ended.Failure!.Code);
        Assert.False(Server.Sessions.Has(Handle));
        await Advance(TimeSpan.FromSeconds(1));
        Assert.Empty(_transport.Closed);

        // the listen's end: the server's own timeout, the session gone
        _transport.Listening(false);
        await Advance(TimeSpan.FromMilliseconds(59));
        Assert.Empty(_transport.Closed);
        await Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal([Handle], _transport.Closed);
    }

    [Fact]
    public async Task Ends_at_once_a_session_stored_for_a_connection_already_closed_and_with_a_connection_that_closes()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        _transport.CloseFromPeer(Handle);
        await _scheduler.WhenIdle();
        Assert.False(Server.Sessions.Has(Handle));

        Server.Sessions.Set(Server.Sessions.Create(Handle));
        Assert.False(Server.Sessions.Has(Handle));
    }

    // no twin in server.test.ts: the TypeScript side shows this on its router's core and on its
    // announcements module (router/__tests__/core.test.ts:1756, announcements.test.ts:91), a module this side
    // does not have; through a server is where it shows here
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Announces_again_a_session_the_answer_that_carried_it_did_not_deliver(bool isThrown)
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        _transport.Failing = isThrown ? Failing.Thrown : Failing.Faulted;
        await Deliver(RequestOf(1, ("echo", false)));
        Assert.Empty(_transport.Sent);

        await Deliver(RequestOf(3, ("echo", false)));
        Assert.Equal(new ResultHeader { CallId = 3, Credential = Server.Sessions.SessionTokenOf(Handle) }, _transport.Read(0).Header);
    }

    // no twin in server.test.ts: the TypeScript side shows this on its router's core and on its
    // announcements module (router/__tests__/core.test.ts:1831, announcements.test.ts:122), a module this side
    // does not have; through a server is where it shows here
    [Fact]
    public async Task Forgets_what_a_connection_was_told_once_it_closed()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        await Deliver(RequestOf(1, ("login", false), "{\"name\":\"ada\"}"));
        Assert.NotNull(((ResultHeader)_transport.Read(0).Header).Credential);

        // a connection of the same handle, with no session, was told nothing: its answer announces nothing
        _transport.CloseFromPeer(Handle);
        _transport.Open(Handle);
        await Deliver(RequestOf(3, ("echo", false)));
        Assert.Equal(new ResultHeader { CallId = 3 }, _transport.Read(1).Header);
    }

    [Fact]
    public async Task A_session_is_made_by_a_request_and_its_connection_learns_the_token_once()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        await Deliver(RequestOf(1, ("login", false), "{\"name\":\"ada\"}"));
        await Deliver(RequestOf(3, ("echo", false)));

        var token = Server.Sessions.SessionTokenOf(Handle);

        Assert.NotNull(token);
        Assert.Equal(new ResultHeader { CallId = 1, Credential = token }, _transport.Read(0).Header);
        Assert.Equal(new ResultHeader { CallId = 3 }, _transport.Read(1).Header);
    }

    [Fact]
    public async Task The_end_of_a_session_is_announced_on_the_next_answer_and_a_session_replaced_is_announced()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        await Deliver(RequestOf(1, ("login", false), "{\"name\":\"ada\"}"));

        var opened = Server.Sessions.SessionTokenOf(Handle);

        await Deliver(RequestOf(3, ("login", false), "{\"name\":\"bob\"}"));

        var replaced = Server.Sessions.SessionTokenOf(Handle);

        // logout ends its session before it answers, so its answer announces the end
        await Deliver(RequestOf(5, ("logout", false)));
        await Deliver(RequestOf(7, ("echo", false)));

        Assert.NotEqual(opened, replaced);
        Assert.Equal(
            [
                new ResultHeader { CallId = 1, Credential = opened },
                new ResultHeader { CallId = 3, Credential = replaced },
                new ResultHeader { CallId = 5, Credential = Credential.None },
                new ResultHeader { CallId = 7 },
            ],
            [_transport.Read(0).Header, _transport.Read(1).Header, _transport.Read(2).Header, _transport.Read(3).Header]);
    }

    [Fact]
    public async Task Builds_each_layer_on_the_one_under_it_the_router_with_the_sessions_tokens()
    {
        // the TypeScript side builds each layer by a factory a test may give, which this side does
        // not take: what it builds, and how, is what shows here
        Start(new ServerOptions { Limits = new RouterLimits { MaximumPayloadBytes = 8 } });

        Assert.Same(_transport, Server.Transport);
        Assert.Same(_transport, Server.Router.Transport);
        Assert.Equal(new RouterLimits { MaximumPayloadBytes = 8 }, Server.Router.Limits);

        // the router reads each connection's token from the sessions
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle) with { SessionToken = TokenOf(4) });
        await Deliver(RequestOf(1, ("echo", false)));
        Assert.Equal(new ResultHeader { CallId = 1, Credential = TokenOf(4) }, _transport.Read(0).Header);
    }

    [Fact]
    public void RequireSession_refuses_a_call_in_none_with_SESSION_REQUIRED_testing_the_call_s_session_never_its_connection_s()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));

        var request = new AdmissionRequest(Handle, (RequestHeader)RequestOf(1, ("whoami", false)).Header);

        // the call's session, never its connection's
        Assert.False(Server.RequireSession.Admits(request));
        Assert.Equal(Failure.OfProtocol(ProtocolCode.SessionRequired, "the call runs in no session"), Server.RequireSession.Refusal);
        Assert.True(Server.RequireSession.Admits(request with { Session = new CallSession() }));
    }

    [Fact]
    public void Each_server_is_an_IBeadServer_with_RequireCredential_and_ShareLegBSession()
    {
        Start(Timeout.InfiniteTimeSpan);

        var server = Assert.IsAssignableFrom<IBeadServer<string>>(Server);

        Assert.Same(_transport, server.Transport);
        Assert.Same(Server.RequireCredential, server.RequireCredential);
        Assert.Same(Server.ShareLegBSession, server.ShareLegBSession);
        Assert.Same(Server.RequireSession, server.RequireSession);
        Assert.Same(Server.Services, server.Services);
        Assert.Equal(typeof(IServiceManagerServer), typeof(Server<string>).GetProperty(nameof(Server<string>.Services))!.PropertyType);
    }

    [Fact]
    public async Task A_request_runs_in_its_connection_s_session_presenting_none_or_its_token_as_OPAQUE_the_session_s_data_a_copy_the_call_keeps_another_token_is_refused_SESSION_REQUIRED_whatever_its_procedure_requires()
    {
        static Envelope Presenting(Envelope request, Credential credential)
        {
            return new Envelope { Header = (RequestHeader)request.Header with { Credential = credential }, Payload = request.Payload };
        }

        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);

        var token = Server.Sessions.Set(Server.Sessions.Create(Handle) with { Data = "ada" }).SessionToken!.Value;

        await Deliver(RequestOf(1, ("whoami", false)));
        await Deliver(Presenting(RequestOf(3, ("whoami", false)), token));

        // another token, and the token of a session drawn anew, do not hold, whatever the
        // procedure requires
        await Deliver(Presenting(RequestOf(5, ("echo", false)), SessionToken.Parse("AQIDBAUGBwgJCgsMDQ4PEA")));
        Server.Sessions.Set(Server.Sessions.Create(Handle) with { Data = "bob" });
        await Deliver(Presenting(RequestOf(7, ("echo", false)), token));

        // the call keeps the data it resolved with, whatever its session holds after
        var released = new TaskCompletionSource();
        var held = new Procedure { ServiceId = 2, ProcedureId = 1, ProcedureName = "held", ServiceRevision = 1 };

        Server.Services.GetRequestResolver(held, new RequestResolverDependencies<JsonElement, JsonElement> { Serializer = new JsonPayloads() })(async (request, response) =>
        {
            await released.Task;
            await response.Answer(JsonSerializer.SerializeToElement(request.Session?.Data));
        });

        var bob = Server.Sessions.Get(Handle)!;

        await Deliver(new Envelope { Header = new RequestHeader { CallId = 9, ServiceId = 2, ProcedureId = 1 }, Payload = Encoding.UTF8.GetBytes("null") });
        Server.Sessions.UpdateData(bob with { Data = "eve" });
        released.SetResult();
        await _scheduler.WhenIdle();

        Assert.Equal(
            ["1 \"ada\"", "3 \"ada\"", "5 failure 32", "7 failure 32", "9 \"bob\""],
            Enumerable.Range(0, 5).Select((index) =>
            {
                var envelope = _transport.Read(index);

                return envelope.Failure is { } failure
                    ? $"{envelope.Header.CallId} failure {failure.Code}"
                    : $"{envelope.Header.CallId} {Encoding.UTF8.GetString(envelope.Payload.Span)}";
            }));
    }

    [Fact]
    public async Task A_call_presenting_its_connection_s_OPAQUE_and_one_presenting_none_hold_one_subscription_to_a_procedure_the_connection_s_session_s()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);

        var token = Server.Sessions.Set(Server.Sessions.Create(Handle)).SessionToken!.Value;
        var subscribing = RequestOf(1, ("ticks", true));

        await Deliver(new Envelope { Header = (RequestHeader)subscribing.Header with { Credential = token }, Payload = subscribing.Payload });
        await Deliver(RequestOf(3, ("ticks", true)));
        await Deliver(RequestOf(5, ("tick", false), "{\"value\":7}"));

        // the second is answered, and holds nothing: the tick goes on the first's call id alone
        Assert.Equal(
            ["Result 1", "Result 3", "Notification 1", "Result 5"],
            Enumerable.Range(0, _transport.Sent.Count).Select((index) =>
            {
                var envelope = _transport.Read(index);

                return $"{envelope.Kind} {envelope.Header.CallId}";
            }));
    }

    [Fact]
    public async Task Each_message_is_activity_a_connection_that_speaks_keeps_going_a_silent_one_is_closed()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle) with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(80) });

        // requests for a procedure nobody answers, and a message that is not an envelope: activity
        // all the same
        await Advance(TimeSpan.FromMilliseconds(40));
        await Deliver(UnknownRequestOf(1));
        await Advance(TimeSpan.FromMilliseconds(40));
        _transport.Deliver([0x0A, 0x02]);
        await _scheduler.WhenIdle();
        await Advance(TimeSpan.FromMilliseconds(40));
        await Deliver(UnknownRequestOf(3));
        Assert.Empty(_transport.Closed);
        Assert.True(Server.Sessions.Has(Handle));

        await Advance(TimeSpan.FromMilliseconds(79));
        Assert.Empty(_transport.Closed);
        await Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal([Handle], _transport.Closed);
    }

    [Fact]
    public async Task A_connection_that_never_opens_a_session_is_never_closed_when_the_server_says_nothing()
    {
        // the other half of server.test.ts:444, whose first is
        // Closes_a_connection_without_a_session_silent_past_the_server_s_own_timeout
        Start(new ServerOptions());
        _transport.Open(Handle);

        await Advance(TimeSpan.FromDays(1));
        await Deliver(UnknownRequestOf(1));
        await Advance(TimeSpan.FromDays(1));
        Assert.Empty(_transport.Closed);
        Assert.Empty(Server.Sessions.GetAll());
    }

    [Fact]
    public async Task A_close_that_finds_the_connection_gone_already_takes_its_session_all_the_same()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        _transport.CloseResult = false;
        Server.Sessions.Set(Server.Sessions.Create(Handle) with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(20) });

        await Advance(TimeSpan.FromMilliseconds(20));
        Assert.Equal([Handle], _transport.Closed);
        Assert.False(Server.Sessions.Has(Handle));
    }

    [Fact]
    public void Admits_a_call_with_a_session_its_calls_whatever_its_header_presents_and_refuses_one_in_none_session_required()
    {
        Start(new ServerOptions());

        var requireSession = Server.RequireSession;
        var header = new RequestHeader { CallId = 1, ServiceId = 1, ProcedureId = 1 };
        var opaque = Credential.Opaque(SessionToken.FromBytes(new byte[16] { 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 }));
        Credential?[] credentials = [null, Credential.None, opaque, Credential.Jwt("a.b.c"), Credential.Elsewhere()];

        Assert.Equal(
            [[true, false], [true, false], [true, false], [true, false], [true, false]],
            credentials.Select((credential) =>
            {
                var request = new AdmissionRequest(Handle, header with { Credential = credential });

                return new[] { requireSession.Admits(request with { Session = new CallSession() }), requireSession.Admits(request) };
            }));
        Assert.Equal(Failure.OfProtocol(ProtocolCode.SessionRequired, "the call runs in no session"), requireSession.Refusal);
    }

    // spec 14.3.1
    [Fact]
    public void Admits_a_call_presenting_a_jwt_or_an_elsewhere_by_its_scheme_alone_and_refuses_none_and_opaque_in_a_session_or_in_none_access_denied_with_its_detail()
    {
        Start(new ServerOptions());

        var requireCredential = Server.RequireCredential;
        var header = new RequestHeader { CallId = 1, ServiceId = 1, ProcedureId = 1 };
        var opaque = Credential.Opaque(SessionToken.FromBytes(new byte[16] { 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 }));
        Credential?[] credentials = [null, Credential.None, opaque, Credential.Jwt("not even a token"), Credential.Elsewhere()];

        Assert.Equal(
            [[false, false], [false, false], [false, false], [true, true], [true, true]],
            credentials.Select((credential) =>
            {
                var request = new AdmissionRequest(Handle, header with { Credential = credential });

                return new[] { requireCredential.Admits(request with { Session = new CallSession() }), requireCredential.Admits(request) };
            }));
        Assert.Equal(Failure.OfProtocol(ProtocolCode.AccessDenied, "a relay admits by default only a credential it forwards"), requireCredential.Refusal);
    }

    [Fact]
    public async Task Tells_the_admission_a_relay_or_a_procedure_refused_with_by_its_name_no_before_route_for_a_relay_with_none_never_its_detail()
    {
        const string device = "type=WS;ip=127.0.0.1;port=50002;ordinal=1";
        var lent = new Procedure { ServiceId = 9, ProcedureId = 1, ProcedureName = "lent", ServiceRevision = 1 };

        Start(new ServerOptions());
        _transport.Open(Handle);
        _transport.Open(device);
        Server.Router.RegisterDestination(new ConnectionTarget(device), new DestinationOptions { DestinationId = 7 });
        Server.Services.GetRequestResolver(lent, new RequestResolverDependencies<JsonElement, JsonElement>
        {
            Serializer = new JsonPayloads(),
            BeforeRequest = Server.ShareLegBSession,
        })((request, response) =>
        {
            return response.Answer(request.Payload);
        });

        var told = new List<AccessRefusal>();

        Server.Router.AccessRefused += told.Add;

        // whoami requires a session; denied admits nobody, by an admission of the application's
        // own; the relay admits by requireCredential, its own; lent shares leg B's session
        await Deliver(RequestOf(1, ("whoami", false)));
        await Deliver(RequestOf(3, ("denied", false)));
        await Deliver(RelayedOf(5));
        await Deliver(new Envelope { Header = new RequestHeader { CallId = 7, ServiceId = lent.ServiceId, ProcedureId = lent.ProcedureId }, Payload = Encoding.UTF8.GetBytes("null") });

        // a router whose relay is given no beforeRoute admits nobody
        var bare = new ScriptedTransport { Clock = _time };

        using (var router = new RouterServer(bare, new RouterServerOptions { ResolverScheduler = _scheduler, Scheduler = _scheduler }))
        {
            router.AccessRefused += told.Add;
            bare.Open(Handle);
            bare.Open(device);
            router.RegisterDestination(new ConnectionTarget(device), new DestinationOptions { DestinationId = 7 });
            bare.Deliver(EnvelopeCodec.WriteEnvelope(RelayedOf(9)));
            await _scheduler.WhenIdle();
        }

        Assert.Equal(
            [
                (AccessRefusalStage.Admission, ProtocolCode.SessionRequired, (string?)"requireSession", (uint?)null),
                (AccessRefusalStage.Admission, ProtocolCode.AccessDenied, null, null),
                (AccessRefusalStage.Admission, ProtocolCode.AccessDenied, "requireCredential", 7),
                (AccessRefusalStage.Admission, ProtocolCode.SessionRequired, "shareLegBSession", null),
                (AccessRefusalStage.Admission, ProtocolCode.AccessDenied, "no-before-route", 7),
            ],
            told.Select((refusal) =>
            {
                return (refusal.Stage, refusal.Code, refusal.Reason, refusal.DestinationId);
            }));

        // never an admission's detail
        Assert.All(told, (refusal) =>
        {
            Assert.DoesNotContain("credential it forwards", refusal.ToString(), StringComparison.Ordinal);
            Assert.DoesNotContain("admits nobody", refusal.ToString(), StringComparison.Ordinal);
        });
    }

    // spec 14.3.1
    [Fact]
    public void Admits_a_call_in_a_session_or_presenting_a_jwt_or_an_elsewhere_by_its_scheme_alone_and_refuses_any_other_in_none_session_required()
    {
        Start(new ServerOptions());

        var shareLegBSession = Server.ShareLegBSession;
        var header = new RequestHeader { CallId = 1, ServiceId = 1, ProcedureId = 1 };
        var opaque = Credential.Opaque(SessionToken.FromBytes(new byte[16] { 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 }));
        Credential?[] credentials = [null, Credential.None, opaque, Credential.Jwt("not even a token"), Credential.Elsewhere()];

        Assert.Equal(
            [[true, false], [true, false], [true, false], [true, true], [true, true]],
            credentials.Select((credential) =>
            {
                var request = new AdmissionRequest(Handle, header with { Credential = credential });

                return new[] { shareLegBSession.Admits(request with { Session = new CallSession() }), shareLegBSession.Admits(request) };
            }));
        Assert.Equal(Failure.OfProtocol(ProtocolCode.SessionRequired, "the call runs in no session"), shareLegBSession.Refusal);
    }

    [Fact]
    public async Task Relays_as_its_options_say_its_own_admission_and_timeout_kept_requireCredential_where_it_gives_none()
    {
        const string device = "type=WS;ip=127.0.0.1;port=50002;ordinal=1";
        var admitting = new BeforeRequest((_) =>
        {
            return true;
        });

        // its own admission relays a connection without a session; its timeout ends leg B, lost
        Start(new ServerOptions { Relay = new RelayOptions { BeforeRoute = admitting, Timeout = TimeSpan.FromMilliseconds(250) } });
        _transport.Open(Handle);
        _transport.Open(device);
        Assert.Empty(Server.Router.Destinations());
        Server.Router.RegisterDestination(new ConnectionTarget(device), new DestinationOptions { DestinationId = 7 });
        await Deliver(RelayedOf(1));
        Assert.IsType<RequestHeader>(_transport.Read(0).Header);
        await Advance(TimeSpan.FromMilliseconds(250));

        var lost = _transport.Read(_transport.Sent.Count - 1);

        Assert.Equal(new FailureHeader { CallId = 1 }, lost.Header);
        Assert.Equal((ushort)ProtocolCode.DestinationLost, lost.Failure!.Code);

        // none of its own: the server's RequireCredential, which refuses a call presenting none, in
        // none or in a session, and lets a JWT by on its scheme alone, for its destination to verify
        // — one of no audience here
        await DisposeServer();
        _transport.Sent.Clear();
        Start(new ServerOptions { Relay = new RelayOptions { Timeout = TimeSpan.FromMilliseconds(250) } });
        _transport.Open(Handle);
        _transport.Open(device);
        Server.Router.RegisterDestination(new ConnectionTarget(device), new DestinationOptions { DestinationId = 7 });
        await Deliver(RelayedOf(1));
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        await Deliver(RelayedOf(3));

        var jwt = RelayedOf(5);

        await Deliver(new Envelope { Header = (RequestHeader)jwt.Header with { Credential = Credential.Jwt("a.b.c") }, Payload = jwt.Payload });
        Assert.Equal(
            [
                ((ushort)ProtocolCode.AccessDenied, "a relay admits by default only a credential it forwards"),
                ((ushort)ProtocolCode.AccessDenied, "a relay admits by default only a credential it forwards"),
                ((ushort)ProtocolCode.DestinationUnreachable, _transport.Read(2).Failure!.Detail),
            ],
            _transport.Sent.Select((_, index) =>
            {
                var failure = _transport.Read(index).Failure!;

                return (failure.Code, failure.Detail);
            }));
    }

    // spec 14.7
    [Fact]
    public async Task A_beforeRoute_that_reads_the_destination_admits_a_requester_in_a_session_only_to_the_destinations_its_session_names()
    {
        const string door = "type=WS;ip=127.0.0.1;port=50002;ordinal=2";
        const string window = "type=WS;ip=127.0.0.1;port=50003;ordinal=3";
        BeforeRequest? requireCredential = null;

        // a requester reaches a destination its session names, or forwards a credential its
        // destination verifies
        var isAdmitted = new BeforeRequest((request) =>
        {
            var named = request.Session?.Data is string devices && devices.Split(',').Contains($"{request.Header.DestinationId}");

            return requireCredential!.Admits(request) || named;
        });

        Start(new ServerOptions { Relay = new RelayOptions { BeforeRoute = isAdmitted } });
        requireCredential = Server.RequireCredential;
        _transport.Open(Handle);
        _transport.Open(door);
        _transport.Open(window);
        Server.Router.RegisterDestination(new ConnectionTarget(door), new DestinationOptions { DestinationId = 7 });
        Server.Router.RegisterDestination(new ConnectionTarget(window), new DestinationOptions { DestinationId = 8 });

        // in none, refused; in a session that names 7, through to 7 alone
        await Deliver(RelayedOf(1));
        Server.Sessions.Set(Server.Sessions.Create(Handle) with { Data = "7" });
        await Deliver(RelayedOf(3));

        var toWindow = RelayedOf(5);

        await Deliver(new Envelope { Header = (RequestHeader)toWindow.Header with { DestinationId = 8 }, Payload = toWindow.Payload });

        Assert.Equal([Handle, door, Handle], _transport.SentTo);
        Assert.Equal(
            [(ushort?)ProtocolCode.AccessDenied, null, (ushort?)ProtocolCode.AccessDenied],
            _transport.Sent.Select((_, index) =>
            {
                return _transport.Read(index).Failure?.Code;
            }));
        Assert.IsType<RequestHeader>(_transport.Read(1).Header);
    }

    [Fact]
    public async Task Counts_each_layer_set_against_the_connections_it_holds_when_its_transport_counts_none_back_to_nothing_as_each_closes()
    {
        Start(TimeSpan.FromHours(1));
        _transport.Open(Handle);
        await _scheduler.WhenIdle();

        // no session yet: idle, until its timeout closes it
        Assert.Equal(new Dictionary<string, long> { ["closing"] = 0, ["connections"] = 1, ["idle"] = 1, ["listening"] = 0 }, (await Server.Gauges()).Server.Counts);
        Server.Sessions.Set(Server.Sessions.Create(Handle));

        var gauges = await Server.Gauges();

        Assert.Equal(new Dictionary<string, long> { ["closing"] = 0, ["connections"] = 1, ["idle"] = 0, ["listening"] = 0 }, gauges.Server.Counts);
        Assert.Equal(new Dictionary<string, long> { ["sessions"] = 1, ["timedConnections"] = 1 }, gauges.Sessions.Counts);
        Assert.Empty(gauges.Transport.Counts);
        Assert.All([gauges.Router, gauges.Server, gauges.Sessions, gauges.Transport], (layer) =>
        {
            Assert.Equal((0, 0), (layer.Anomalies.Count, layer.Orphans));
        });
        Assert.Equal((1, 0), (gauges.Router.Counts["connections"], gauges.Router.Counts["pendingCalls"]));
        Assert.Equal(HealthStatus.Pass, (await Server.Health()).Status);
        _transport.CloseFromPeer(Handle);
        await _scheduler.WhenIdle();
        Assert.Equal(new Dictionary<string, long> { ["closing"] = 0, ["connections"] = 0, ["idle"] = 0, ["listening"] = 0 }, (await Server.Gauges()).Server.Counts);
        Assert.Equal(new Dictionary<string, long> { ["sessions"] = 0, ["timedConnections"] = 0 }, (await Server.Gauges()).Sessions.Counts);
        Assert.Equal(HealthStatus.Pass, (await Server.Health()).Status);
    }

    // the TypeScript side keeps a connection the transport does not hold by a session timer set by
    // hand, which this side's sessions do not let out: a transport that counts fewer does it here
    [Fact]
    public async Task Fails_what_a_layer_keeps_for_a_connection_the_transport_does_not_hold_and_says_why()
    {
        Start(new ServerOptions());
        _transport.Counted = new HashSet<string>();
        _transport.Open(Handle);
        await _scheduler.WhenIdle();

        var (checks, status) = await Server.Health();

        Assert.Equal(HealthStatus.Fail, status);
        Assert.Equal(
            [new HealthCheck { ObservedValue = 1, Status = HealthStatus.Fail, Output = "1 connections kept that the transport no longer holds" }],
            checks["server:orphans"]);
        Assert.Equal([new HealthCheck { ObservedValue = 1, Status = HealthStatus.Fail, Output = "1 connections kept that the transport no longer holds" }], checks["router:orphans"]);
        Assert.Equal(new Dictionary<string, long> { ["connections"] = 0 }, (await Server.Gauges()).Transport.Counts);
        _transport.Counted = new HashSet<string> { Handle };
        Assert.Equal(HealthStatus.Pass, (await Server.Health()).Status);
    }

    [Fact]
    public void A_transport_counts_nothing_unless_it_says_so()
    {
        Assert.Null(((IServerTransport)new Uncounted()).Gauges());
    }

    [Fact]
    public async Task Default_server_events_hold_no_listener_and_the_router_close_bridge_returns_the_transport_s_answer()
    {
        IServerTransport transport = new Uncounted();
        var told = new List<string>();
        Action<TransportServerRefusal> refusal = (_) =>
        {
            told.Add("refusal");
        };
        Action<Exception, string?> error = (_, _) =>
        {
            told.Add("error");
        };

        transport.Refusal += refusal;
        transport.Error += error;
        Assert.False(await ((IRouterServerTransport)transport).CloseConnection(Handle));
        transport.Refusal -= refusal;
        transport.Error -= error;
        Assert.Empty(told);
    }

    [Fact]
    public void Hears_its_transport_s_error_and_refusal_through_the_server_s_transport()
    {
        Start(Timeout.InfiniteTimeSpan);

        var thrown = new InvalidOperationException("a listener that throws");
        var refusal = new TransportServerRefusal { Address = "127.0.0.1", Authority = "rebind.example:8080", Port = 50_000, Reason = "host-refused", Status = 403 };
        var heard = new List<string>();

        // the server gives its transport as IServerTransport, which carries both, whichever
        // transport it was built on: no listener on the concrete transport is needed
        Server.Transport.Error += (reason, connectionHandle) =>
        {
            heard.Add($"error {reason.Message} on {connectionHandle}");
        };
        Server.Transport.Refusal += (told) =>
        {
            heard.Add($"refusal {told.Status} {told.Reason} of {told.Authority}");
        };

        _transport.Report(thrown, Handle);
        _transport.Refuse(refusal);
        // a refusal's listener's throw, reported with no handle
        _transport.Report(thrown, string.Empty);

        Assert.Equal(
            [
                $"error a listener that throws on {Handle}",
                "refusal 403 host-refused of rebind.example:8080",
                "error a listener that throws on ",
            ],
            heard);
    }

    [Fact]
    public async Task A_command_whose_timeout_passes_is_cancelled_before_its_connection_is_closed()
    {
        Start(new ServerOptions { CloseOnCommandTimeout = true });
        _transport.Open(Handle);

        Assert.IsType<TimeoutException>(await Unanswered(null));
        await _scheduler.WhenIdle();
        Assert.Equal(
            ["cancel", "close"],
            _transport.Steps.Where((step) =>
            {
                return step != "other";
            }));
    }

    [Fact]
    public async Task A_connection_is_asked_to_close_once_however_many_times_it_earns_it()
    {
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        Start(new ServerOptions { CloseOnCommandTimeout = true });
        _transport.CloseHold = release.Task;
        _transport.Open(Handle);

        Task<Exception?>[] asking = [Asked(null), Asked(null)];

        await _scheduler.WhenIdle();
        await Advance(CommandTimeout);
        await Task.WhenAll(asking).WaitAsync(Patience, Cancelled);
        Assert.Equal([Handle], _transport.Closed);

        release.SetResult();
    }

    [Fact]
    public async Task A_command_unanswered_in_time_closes_its_connection_as_the_server_default_or_the_command_says()
    {
        Start(new ServerOptions { CloseOnCommandTimeout = true });

        // a connection the router knows, which never answers
        _transport.Open(Handle);

        Assert.IsType<TimeoutException>(await Unanswered(null));
        Assert.IsType<TimeoutException>(await Unanswered(false));
        await _scheduler.WhenIdle();
        Assert.Equal([Handle], _transport.Closed);

        await DisposeServer();
        _transport.Closed.Clear();
        Start(new ServerOptions());
        _transport.Open(Handle);

        await Unanswered(null);
        await _scheduler.WhenIdle();
        Assert.Empty(_transport.Closed);

        await Unanswered(true);
        await _scheduler.WhenIdle();
        Assert.Equal([Handle], _transport.Closed);
    }

    [Fact]
    public async Task A_connection_that_closes_takes_its_session_and_a_close_that_fails_is_reported()
    {
        var errors = new List<(Exception Reason, string? ConnectionHandle)>();
        var refused = new IOException("refused");

        Start(Timeout.InfiniteTimeSpan);
        Server.Router.Error += (reason, connectionHandle) =>
        {
            errors.Add((reason, connectionHandle));
        };
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle) with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(30) });
        _transport.CloseFromPeer(Handle);
        Assert.False(Server.Sessions.Has(Handle));

        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle) with { ConnectionInactivityTimeout = TimeSpan.FromMilliseconds(30) });
        _transport.CloseFailure = refused;
        await Advance(TimeSpan.FromMilliseconds(30));
        Assert.Equal([(refused, Handle)], errors);
    }

    [Fact]
    public async Task A_resolver_that_finishes_after_dispose_stores_nothing()
    {
        // the first half of server.test.ts:665, the session events the server lets go of, is not
        // shown: a C# event tells nobody outside its class who listens
        var gated = new Procedure { ServiceId = 2, ProcedureId = 1, ProcedureName = "gated", ServiceRevision = 1 };
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stored = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

        Start(Timeout.InfiniteTimeSpan);

        var sessions = Server.Sessions;
        var dependencies = new RequestResolverDependencies<JsonElement, JsonElement> { Serializer = new JsonPayloads() };

        Server.Services.GetRequestResolver(gated, dependencies)(async (request, _) =>
        {
            // a credential check, say, while the server goes
            await gate.Task;

            try
            {
                sessions.Set(sessions.Create(request.ConnectionHandle));
                stored.SetResult(true);
            }
            catch (DisconnectException)
            {
                stored.SetResult(false);
            }
        });
        _transport.Open(Handle);
        await Deliver(new Envelope
        {
            Header = new RequestHeader { CallId = 1, ServiceId = gated.ServiceId, ProcedureId = gated.ProcedureId },
            Payload = Encoding.UTF8.GetBytes("null"),
        });
        await DisposeServer();
        gate.SetResult();

        Assert.False(await stored.Task.WaitAsync(TestContext.Current.CancellationToken));
        Assert.Empty(sessions.GetAll());
    }

    [Fact]
    public void Limits_that_do_not_hold_together_refuse_the_server_which_leaves_nothing_on_its_transport()
    {
        Assert.Throws<ArgumentException>(() =>
        {
            return new Server<string>(_transport, new ServerOptions { Limits = new RouterLimits { ChunkBytes = 63 } });
        });
        Assert.Equal(0, _transport.Subscribers);
    }

    [Fact]
    public async Task Builds_its_sessions_with_their_own_options_on_its_transport_s_clock()
    {
        Start(new ServerOptions
        {
            ConnectionInactivityTimeout = Timeout.InfiniteTimeSpan,
            ResolverScheduler = _scheduler,
            Scheduler = _scheduler,
            Sessions = new SessionManagerOptions { SessionInactivityTimeout = TimeSpan.FromSeconds(3) },
        });
        _transport.Open(Handle);

        var session = Server.Sessions.Set(Server.Sessions.Create(Handle) with { SessionInactivityTimeout = null });

        // the default of its own options, timed by the server's clock
        Assert.Equal(TimeSpan.FromSeconds(3), session.SessionInactivityTimeout);
        await Advance(TimeSpan.FromSeconds(3));
        Assert.False(Server.Sessions.Has(Handle));
    }

    [Fact]
    public void Runs_every_layer_on_its_transport_s_clock_the_sessions_are_built_with_it_and_a_layer_on_another_is_refused_leaving_nothing_on_its_transport()
    {
        Start(new ServerOptions { Clock = _time });

        var subscribers = _transport.Subscribers;

        Assert.Same(_time, Server.Clock);
        Assert.Same(_time, Server.Router.Clock);
        Assert.Same(_time, Server.Sessions.Clock);

        var other = new FakeTimeProvider();
        var elsewhere = new ScriptedTransport { Clock = new FakeTimeProvider() };

        Assert.Equal(
            "a server runs on the clock of its transport, one of its own, and was given another, one of its own",
            Assert.Throws<ArgumentException>(() =>
            {
                return new Server<string>(_transport, new ServerOptions { Clock = other });
            }).Message);
        Assert.Equal(
            "a server's session manager runs on the clock of its server, one of its own, and was given another, one of its own",
            Assert.Throws<ArgumentException>(() =>
            {
                return new Server<string>(_transport, new ServerOptions { Sessions = new SessionManagerOptions { Clock = other } });
            }).Message);
        Assert.Equal(
            "a server runs on the clock of its transport, one of its own, and was given another, one of its own",
            Assert.Throws<ArgumentException>(() =>
            {
                return new Server<string>(elsewhere, new ServerOptions { Clock = _time });
            }).Message);

        // what the server started with is all it holds
        Assert.Equal(subscribers, _transport.Subscribers);
        Assert.Equal(0, elsewhere.Subscribers);
    }

    [Fact]
    public async Task Answers_slow_once_its_server_s_clock_passed_its_wait_never_before()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        await Deliver(RequestOf(1, ("slow", false), "{\"milliseconds\":50}"));
        await Advance(TimeSpan.FromMilliseconds(49));
        Assert.Empty(_transport.Sent);
        await Advance(TimeSpan.FromMilliseconds(1));
        await _scheduler.WhenIdle();
        Assert.Equal(new ResultHeader { CallId = 1 }, _transport.Read(0).Header);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(int.MaxValue)]
    public async Task Closes_a_connection_silent_for_a_millisecond_or_the_longest_timer_at_its_due(int milliseconds)
    {
        var timeout = TimeSpan.FromMilliseconds(milliseconds);

        Start(timeout);
        _transport.Open(Handle);

        await Advance(timeout - TimeSpan.FromMilliseconds(1));
        Assert.Empty(_transport.Closed);
        await Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal([Handle], _transport.Closed);
    }

    [Fact]
    public async Task Dispose_stops_the_timer_of_a_connection_with_no_session_nothing_is_closed_after_it()
    {
        Start(TimeSpan.FromMilliseconds(20));
        _transport.Open(Handle);
        await DisposeServer();
        await Advance(TimeSpan.FromMilliseconds(50));
        Assert.Empty(_transport.Closed);
    }

    [Fact]
    public async Task Counts_no_close_under_way_once_disposed()
    {
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        Start(TimeSpan.FromMilliseconds(20));
        _transport.CloseHold = release.Task;
        _transport.Open(Handle);
        await Advance(TimeSpan.FromMilliseconds(20));

        // its close under way, its transport still on it
        Assert.Equal([Handle], _transport.Closed);
        Assert.Equal(1, (await Server.Gauges()).Server.Counts["closing"]);

        var server = await DisposeServer();

        Assert.Equal(0, (await server.Gauges()).Server.Counts["closing"]);

        release.SetResult();
    }

    [Fact]
    public async Task Dispose_lets_go_of_the_transport_rejects_what_waits_forgets_the_sessions_and_stops()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        await Deliver(RequestOf(1, ("login", false), "{\"name\":\"ada\"}"));

        var clock = Server.Services.GetCommand(
            InteropProcedures.Clock.Procedure,
            new RequestDependencies<JsonElement, JsonElement> { Serializer = new JsonPayloads() });
        var waiting = clock.To(Handle)(JsonSerializer.SerializeToElement("ping"));

        await _scheduler.WhenIdle();

        var server = await DisposeServer();

        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return waiting.WaitAsync(TestContext.Current.CancellationToken);
        });
        Assert.False(server.Sessions.Has(Handle));
        Assert.Equal(1, _transport.Shutdowns);
        Assert.Equal(0, _transport.Subscribers);
        Assert.Throws<DisconnectException>(() =>
        {
            return server.Sessions.Set(server.Sessions.Create(Handle));
        });
    }

    [Fact]
    public async Task A_server_s_second_dispose_settles_with_the_first_its_transport_disposed_once()
    {
        const string Unclosed = "the transport would not close";

        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var transport = new ActingServerTransport
        {
            Clock = _time,
            Ending = async () =>
            {
                await gate.Task;

                throw new IOException(Unclosed);
            },
        };
        var (server, _) = ServerOver(transport);
        var order = new ConcurrentQueue<string>();
        var settling = Enumerable.Range(0, 2).Select((_) =>
        {
            return Settling(server.DisposeAsync().AsTask());
        }).ToList();

        await transport.Asked.WaitAsync(Patience, TestContext.Current.CancellationToken);
        await _scheduler.WhenIdle();
        await Task.Yield();
        order.Enqueue("released");
        gate.SetResult();
        await Task.WhenAll(settling);

        Assert.Equal(["released", Unclosed, Unclosed], order);
        Assert.Equal(Unclosed, await Acting.OutcomeOf(server.DisposeAsync().AsTask()));
        Assert.Equal(1, transport.Ended);

        async Task Settling(Task disposed)
        {
            order.Enqueue(await Acting.OutcomeOf(disposed));
        }
    }

    [Theory]
    [InlineData("a connection")]
    [InlineData("a message")]
    public async Task A_server_disposed_as_its_transport_tells_a_connection_or_a_message_keeps_nothing_and_arms_nothing(string told)
    {
        var transport = new ActingServerTransport { Clock = _time };
        Server<string>? server = null;
        Task? disposed = null;

        // * heard ahead of the server's own listeners, which hear the event all the same
        transport.Connection += (_) =>
        {
            DisposeAt("a connection");
        };
        transport.Message += (_, _) =>
        {
            DisposeAt("a message");
        };
        (server, _) = ServerOver(transport, new ServerOptions { ConnectionInactivityTimeout = Silence });

        if (told == "a connection")
        {
            transport.Open(Handle);
        }
        else
        {
            transport.Deliver(Acting.RequestOf(1), Handle);
        }

        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(disposed)));

        var gauges = await server.Gauges();

        Assert.Equal((0, 0), (gauges.Server.Counts["idle"], gauges.Server.Counts["connections"]));
        Assert.Equal((0, 0), (gauges.Router.Counts["connections"], gauges.Router.Orphans));
        Assert.Equal(HealthStatus.Pass, (await server.Health()).Status);
        await Advance(Silence * 2);
        Assert.Empty(transport.Closed);

        void DisposeAt(string what)
        {
            if (what == told)
            {
                disposed ??= server?.DisposeAsync().AsTask();
            }
        }
    }

    [Fact]
    public async Task A_server_disposes_of_all_it_holds_though_its_transport_throws_as_it_is_let_go_of_and_fails_with_it()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, _) = ServerOver(transport, new ServerOptions { ConnectionInactivityTimeout = Silence });

        transport.Open(Handle);
        server.Sessions.Set(server.Sessions.Create(Handle));

        var waiting = Acting.CallOf(server.Router, (Handle, Hour, []));

        await Settle();
        transport.Removing = Acting.Refusing();
        // * the last to fail, which the dispose does not give
        transport.Ending = () =>
        {
            return Task.FromException(new IOException("the close"));
        };

        var first = server.DisposeAsync().AsTask();
        var second = server.DisposeAsync().AsTask();

        Assert.Equal((Acting.ItsOwn, Acting.ItsOwn), (await Acting.OutcomeOf(first), await Acting.OutcomeOf(second)));
        Assert.Equal(1, transport.Ended);
        Assert.Equal(Acting.Unanswered, await Acting.OutcomeOf(waiting));

        var gauges = await server.Gauges();

        Assert.Empty(Acting.Kept(gauges.Server, gauges.Router, gauges.Sessions));

        // * one removal that throws leaves its own listener on the transport, and no other
        var once = new ActingServerTransport { Clock = _time };
        var (other, _) = ServerOver(once);

        once.Removing = Acting.Refusing(1);
        Assert.Equal(Acting.ItsOwn, await Acting.OutcomeOf(other.DisposeAsync().AsTask()));
        Assert.Equal((1, 1), (once.Listeners, once.Ended));
    }

    [Fact]
    public async Task A_server_disposed_as_a_session_s_end_ends_its_subscription_arms_nothing()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, _) = ServerOver(transport, new ServerOptions { ConnectionInactivityTimeout = Silence });
        var sessionTimeout = TimeSpan.FromSeconds(1);
        Task? disposed = null;

        InteropHandlers.Offer(server);
        transport.Open(Handle);
        server.Sessions.Set(server.Sessions.Create(Handle) with { SessionInactivityTimeout = sessionTimeout });
        transport.Deliver(Acting.MessageOf(RequestOf(1, ("ticks", true))), Handle);
        await Settle();
        server.Router.Debug += (_, _) =>
        {
            disposed ??= server.DisposeAsync().AsTask();
        };
        await Advance(sessionTimeout);

        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(disposed)));
        Assert.Empty(Acting.Kept((await server.Gauges()).Server));
        await Advance(Silence * 2);
        Assert.Empty(transport.Closed);
    }

    [Fact]
    public async Task A_call_made_once_a_second_dispose_returned_the_first_letting_go_of_its_transport_fails_unsent()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, _) = ServerOver(transport);
        Task? call = null;
        Task? second = null;

        transport.Open(Handle);
        await Settle();
        transport.Removing = () =>
        {
            if (call is not null)
            {
                return;
            }

            // ! set first: this second dispose may take listeners off within its call too
            call = Task.CompletedTask;
            second = server.DisposeAsync().AsTask();
            call = Acting.CallOf(server.Router, (Handle, Hour, []));
        };
        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(server.DisposeAsync().AsTask()));
        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(second)));
        Assert.Equal(1, transport.Ended);
        await Settle();

        Assert.Equal((Acting.Unsent, 0), (await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(call)), transport.Sent));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_server_disposed_as_its_transport_pauses_a_connection_opens_no_call_for_the_message_taken_behind(bool isText)
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, errors) = ServerOver(transport, new ServerOptions { ConnectionInactivityTimeout = Silence, Intake = One });
        var ran = 0;
        Task? disposed = null;

        server.Router.RegisterResolver(new UnansweringResolver((_) =>
        {
            ran += 1;
        }));
        transport.Open(Handle);
        await Settle();

        // ! one dispose alone: a second, made to wait, would let go again of what the first left
        transport.Pausing = () =>
        {
            disposed ??= server.DisposeAsync().AsTask();
        };
        transport.Deliver(isText ? Acting.Text : Acting.RequestOf(1), Handle);
        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(disposed)));
        await Settle();

        var gauges = await server.Gauges();

        Assert.Equal((0, 0, 0), (gauges.Router.Counts["answeringCalls"], gauges.Router.Orphans, ran));
        Assert.Equal(HealthStatus.Pass, (await server.Health()).Status);
        Assert.Empty(errors);
    }

    [Fact]
    public async Task What_a_transport_throws_as_a_server_s_dispose_resumes_a_connection_is_told_on_error_the_dispose_settling()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, errors) = ServerOver(transport, new ServerOptions { Intake = One });
        Task? disposed = null;

        transport.Open(Handle);
        await Settle();
        transport.Pausing = () =>
        {
            disposed ??= server.DisposeAsync().AsTask();
        };
        transport.Resuming = () =>
        {
            throw new InvalidOperationException("no resume");
        };
        transport.Deliver(Acting.RequestOf(1), Handle);

        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(disposed)));
        await Settle();
        Assert.Equal([("no resume", Handle)], errors);
    }

    [Fact]
    public async Task What_a_transport_throws_as_it_pauses_a_connection_is_told_on_error_though_its_server_is_disposed_meanwhile()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, errors) = ServerOver(transport, new ServerOptions { Intake = One });
        Task? disposed = null;

        transport.Open(Handle);
        await Settle();
        transport.Pausing = () =>
        {
            disposed ??= server.DisposeAsync().AsTask();

            throw new InvalidOperationException("no pause");
        };
        transport.Deliver(Acting.RequestOf(1), Handle);

        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(disposed)));
        await Settle();
        Assert.Equal([("no pause", Handle)], errors);
    }

    [Fact]
    public async Task A_server_whose_clock_throws_as_a_timer_is_cleared_has_each_call_settle_the_throw_told_on_error()
    {
        foreach (var hasSession in new[] { false, true })
        {
            foreach (var ending in new[] { "answers", "close", "dispose", "timeouts" })
            {
                await EndsEachCall(ending, hasSession);
            }
        }

        // * a silence timer it did not let go of closes no connection that spoke since, and one that
        // goes silent is closed once
        var speaking = await StartTiming();

        speaking.Clock.Refuse(1);

        for (var spoken = 0u; spoken < 8; spoken += 1)
        {
            speaking.Transport.Deliver(Acting.ResultOf(900 + (spoken * 2)), Handle);
            await Settle();
            await Advance(Silence / 4);
        }

        Assert.Contains(speaking.Errors, (error) =>
        {
            return error.Message == Acting.Uncleared;
        });
        Assert.Empty(speaking.Transport.Closed);
        await Advance(Silence * 2);
        Assert.Equal([Handle], speaking.Transport.Closed);
        await speaking.Server.DisposeAsync();

        // * nor does it once its server is disposed
        var silent = await StartTiming();

        silent.Clock.Refuse();
        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(silent.Server.DisposeAsync().AsTask()));
        await Advance(Silence * 2);
        Assert.Empty(silent.Transport.Closed);

        // * a listener of `Error` that disposes of the server as it hears the clock leaves it nothing
        var hearing = await StartTiming();
        Task? disposed = null;

        hearing.Server.Router.Error += (_, _) =>
        {
            disposed ??= hearing.Server.DisposeAsync().AsTask();
        };
        hearing.Clock.Refuse(1);
        hearing.Transport.Deliver(Acting.ResultOf(900), Handle);
        await Settle();
        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(disposed)));
        Assert.Empty(Acting.Kept((await hearing.Server.Gauges()).Server));
        await Advance(Silence * 2);
        Assert.Empty(hearing.Transport.Closed);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(int.MaxValue)]
    public async Task A_server_whose_own_router_was_disposed_first_gives_what_its_transport_throws_as_it_is_let_go_of(int times)
    {
        var transport = new ActingServerTransport { Clock = _time, Removing = Acting.Refusing(times) };
        var (server, errors) = ServerOver(transport);

        Assert.Equal(Acting.ItsOwn, Acting.ThrownBy(server.Router.Dispose));
        Assert.Equal(Acting.ItsOwn, await Acting.OutcomeOf(server.DisposeAsync().AsTask()));
        Assert.Equal(Acting.ItsOwn, await Acting.OutcomeOf(server.DisposeAsync().AsTask()));
        await Settle();
        Assert.Empty(errors);
        Assert.Equal(1, transport.Ended);
    }

    // * its inner disposes made within the second removal, the first one having thrown, or within the
    // first, ahead of its throw; on the same thread, or on another
    [Theory]
    [InlineData(false, false, false)]
    [InlineData(true, false, false)]
    [InlineData(false, true, false)]
    [InlineData(true, true, false)]
    [InlineData(false, true, true)]
    public async Task A_dispose_made_while_its_router_s_first_one_runs_gives_what_that_one_threw(bool isThreaded, bool isAhead, bool isThrowingAtOnce)
    {
        var transport = new ActingServerTransport
        {
            Clock = _time,
            // * a later failure, which no dispose gives, thrown as it is asked or given by its task
            Ending = () =>
            {
                var failure = new IOException("the close");

                return isThrowingAtOnce ? throw failure : Task.FromException(failure);
            },
        };
        var (server, _) = ServerOver(transport);
        var refusing = Acting.Refusing(1);
        string? own = null;
        Task<string>? whole = null;
        var isServers = false;

        transport.Removing = () =>
        {
            // * the server's own listeners alone are left: what they throw is not what it gives
            if (isServers)
            {
                throw new InvalidOperationException(Acting.NextOne);
            }

            if (isAhead && own is null)
            {
                Within();
                // ! time for a server that waits for no router's dispose to settle ahead of the throw
                transport.Asked.Wait(TimeSpan.FromMilliseconds(200), Cancelled);

                throw new InvalidOperationException(Acting.ItsOwn);
            }

            if (!isAhead)
            {
                refusing();
            }

            if (own is null)
            {
                Within();
            }
        };

        Assert.Equal(Acting.ItsOwn, Acting.ThrownBy(server.Router.Dispose));
        // * the router's own is a later one, which returns
        Assert.Equal(Acting.Settled, own);
        Assert.Equal(Acting.ItsOwn, await Assert.IsAssignableFrom<Task<string>>(whole));
        Assert.Equal(Acting.ItsOwn, await Acting.OutcomeOf(server.DisposeAsync().AsTask()));

        void Within()
        {
            // ! set first: these disposes take listeners off too
            own = "not made";

            if (isThreaded)
            {
                Task.Run(Dispose, Cancelled).Wait(Patience, Cancelled);
            }
            else
            {
                Dispose();
            }
        }

        void Dispose()
        {
            own = Acting.ThrownBy(server.Router.Dispose);
            isServers = true;
            whole = Acting.OutcomeOf(server.DisposeAsync().AsTask());
        }
    }

    // decision 0003
    [Fact]
    public async Task A_later_synchronous_dispose_of_a_server_s_router_returns_in_silence_trying_again_the_listeners_that_stayed()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, _) = ServerOver(transport);
        var asked = 0;

        transport.Removing = Acting.Refusing();
        Assert.Equal((Acting.ItsOwn, Acting.Settled), (Acting.ThrownBy(server.Router.Dispose), Acting.ThrownBy(server.Router.Dispose)));
        transport.Removing = () =>
        {
            asked += 1;
        };

        // * its three listeners, then none left
        Assert.Equal((Acting.Settled, 3), (Acting.ThrownBy(server.Router.Dispose), asked));
        Assert.Equal((Acting.Settled, 3), (Acting.ThrownBy(server.Router.Dispose), asked));
        Assert.Equal(Acting.ItsOwn, await Acting.OutcomeOf(server.DisposeAsync().AsTask()));
        Assert.Equal(Acting.ItsOwn, await Acting.OutcomeOf(server.DisposeAsync().AsTask()));

        // * a dispose made within a removal takes none off: each is the first dispose's
        var acting = new ActingServerTransport { Clock = _time };
        var (next, _) = ServerOver(acting);
        var within = new List<string>();
        var removals = 0;

        acting.Removing = () =>
        {
            removals += 1;

            // ! bounded, and counted ahead of the dispose: asked again, each would make another without end
            if (removals <= 10)
            {
                within.Add(Acting.ThrownBy(next.Router.Dispose));
            }
        };
        next.Router.Dispose();
        Assert.Equal(3, removals);
        Assert.Equal([Acting.Settled, Acting.Settled, Acting.Settled], within);
        acting.Removing = null;
        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(next.DisposeAsync().AsTask()));
    }

    // decision 0003
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Leaves_its_router_s_listeners_to_the_first_dispose_while_that_one_runs_which_gives_the_first_throw(bool isServers)
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, _) = ServerOver(transport);

        transport.Removing = () =>
        {
            var count = transport.Removals.Count;

            // * the router's own three, its first dispose under way. ! Bounded: a later dispose that took
            // a listener off would make another within it
            if (count <= 3)
            {
                Acting.ThrownBy(server.Router.Dispose);
            }

            throw new InvalidOperationException($"{count}");
        };

        // * each asked once: the router's three, then its server's own four
        Assert.Equal("1", isServers ? await Acting.OutcomeOf(server.DisposeAsync().AsTask()) : Acting.ThrownBy(server.Router.Dispose));
        Assert.Equal(isServers ? 7 : 3, transport.Removals.Count);

        // the router's own is its connections' alone: its server hears the rest for it
        Assert.Equal(5, transport.Listeners);
    }

    // * the second removal alone throws: a later dispose that held it past the end of the first would
    // tell it to nobody
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Leaves_its_router_s_listeners_to_the_first_dispose_though_another_thread_makes_a_later_one(bool isServers)
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, _) = ServerOver(transport);
        using var isLaterOver = new ManualResetEventSlim();
        using var isFirstOver = new ManualResetEventSlim();
        Task<string>? later = null;
        int? laters = null;

        transport.Removing = () =>
        {
            var count = transport.Removals.Count;

            if (count == 1)
            {
                later = Task.Run(
                    () =>
                    {
                        laters = Environment.CurrentManagedThreadId;

                        var thrown = Acting.ThrownBy(server.Router.Dispose);

                        isLaterOver.Set();

                        return thrown;
                    },
                    Cancelled);
                isLaterOver.Wait(Patience, Cancelled);
            }
            else if (Environment.CurrentManagedThreadId == laters)
            {
                isLaterOver.Set();
                isFirstOver.Wait(Patience, Cancelled);
            }

            if (count == 2)
            {
                throw new InvalidOperationException(Acting.ItsOwn);
            }
        };

        var given = isServers ? await Acting.OutcomeOf(server.DisposeAsync().AsTask()) : Acting.ThrownBy(server.Router.Dispose);

        isFirstOver.Set();
        Assert.Equal((Acting.ItsOwn, Acting.Settled), (given, await Assert.IsAssignableFrom<Task<string>>(later).WaitAsync(Patience, Cancelled)));
        Assert.Equal(Acting.ItsOwn, await Acting.OutcomeOf(server.DisposeAsync().AsTask()));
    }

    // decision 0045
    [Fact]
    public async Task A_server_disposed_while_its_router_s_first_dispose_runs_asks_its_transport_once_what_that_router_held_was_let_go()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, _) = ServerOver(transport);
        using var turn = new ManualResetEventSlim();
        Task? whole = null;

        transport.Open(Handle);

        var waiting = Acting.CallOf(server.Router, (Handle, Hour, []));

        await Settle();
        // * a turn under way, which what the router lets go of waits behind
        server.Router.Post(() =>
        {
            turn.Wait(Patience, Cancelled);
        });
        transport.Removing = () =>
        {
            if (whole is null)
            {
                // ! set first: this dispose takes listeners off too
                whole = Task.CompletedTask;
                whole = server.DisposeAsync().AsTask();
            }
        };
        server.Router.Dispose();

        // ! past the two seconds of spec 15.12, Node's one-second check and Kestrel's heartbeat
        await Task.WhenAny(transport.Asked, Task.Delay(TimeSpan.FromSeconds(2.5), Cancelled));
        Assert.Equal((0, false), (transport.Ended, waiting.IsCompleted));
        turn.Set();
        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(whole)));
        Assert.Equal((Acting.Unanswered, 1), (await Acting.OutcomeOf(waiting), transport.Ended));
    }

    // decision 0003
    [Fact]
    public async Task Takes_its_router_s_listeners_off_its_transport_first_then_its_own_and_gives_the_first_refusal()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, _) = ServerOver(transport);

        transport.Removing = () =>
        {
            throw new InvalidOperationException($"no {transport.Removals.Last()}");
        };
        Assert.Equal("no connection", await Acting.OutcomeOf(server.DisposeAsync().AsTask()));
        Assert.Equal(["connection", "message", "close", "connection", "message", "listen", "close"], transport.Removals);
    }

    // spec 13.7
    [Fact]
    public async Task Hears_a_connection_close_as_any_listener_is_taken_off_its_transport_and_tells_its_session_ended()
    {
        for (var which = 1; which <= 7; which += 1)
        {
            var transport = new ActingServerTransport { Clock = _time };
            var (server, _) = ServerOver(transport);
            var ended = 0;
            var closing = which;

            transport.Open(Handle);
            server.Sessions.Set(server.Sessions.Create(Handle));
            server.Sessions.Deleted += (_) =>
            {
                ended += 1;
            };
            transport.Removing = () =>
            {
                if (transport.Removals.Count == closing)
                {
                    transport.CloseFromPeer(Handle);
                }
            };
            Assert.Equal(Acting.Settled, await Acting.OutcomeOf(server.DisposeAsync().AsTask()));
            Assert.Equal((which, 1), (closing, ended));
        }
    }

    [Fact]
    public async Task A_router_disposed_cleanly_gives_nothing_on_a_later_dispose_though_its_transport_throws_since()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, _) = ServerOver(transport);
        var refusing = Acting.Refusing();
        var asked = 0;

        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(server.DisposeAsync().AsTask()));

        // * counted, since a later dispose returns whatever its transport throws
        transport.Removing = () =>
        {
            asked += 1;
            refusing();
        };
        Assert.Equal((Acting.Settled, 0), (Acting.ThrownBy(server.Router.Dispose), asked));
        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(server.DisposeAsync().AsTask()));
        Assert.Equal((0, 1), (transport.Listeners, transport.Ended));
    }

    // spec 13.7
    [Fact]
    public async Task What_a_server_whose_router_alone_was_disposed_hears_of_its_transport()
    {
        const string second = "type=WS;ip=127.0.0.1;port=50002;ordinal=1";
        var transport = new ActingServerTransport { Clock = _time };
        var (server, _) = ServerOver(transport, new ServerOptions { ConnectionInactivityTimeout = Silence });
        var deleted = new List<string>();

        server.Sessions.Deleted += (session) =>
        {
            deleted.Add(session.ConnectionHandle);
        };
        transport.Open(Handle);
        server.Sessions.Set(server.Sessions.Create(Handle));
        server.Router.Dispose();
        await Settle();
        transport.CloseFromPeer(Handle);
        await Settle();

        var gauges = await server.Gauges();

        Assert.Equal((0, 0), (gauges.Server.Counts["connections"], gauges.Sessions.Counts["sessions"]));
        Assert.Equal([Handle], deleted);

        transport.Open(second);
        await Settle();
        gauges = await server.Gauges();
        Assert.Equal((1, 1), (gauges.Server.Counts["connections"], gauges.Server.Counts["idle"]));

        // * a message puts its close off, a listen held stops it, and that listen's end counts it afresh
        await Advance(Silence * 0.75);
        transport.Deliver(Acting.RequestOf(1), second);
        await Advance(Silence * 0.75);
        Assert.Empty(transport.Closed);
        transport.TellListen(true, second);
        await Advance(Silence * 2);
        Assert.Empty(transport.Closed);
        transport.TellListen(false, second);
        await Advance(Silence * 2);
        Assert.Equal([second], transport.Closed);

        transport.CloseFromPeer(second);
        await Settle();
        gauges = await server.Gauges();
        Assert.Empty(Acting.Kept(gauges.Server));
        await server.DisposeAsync();
    }

    // spec 15.21
    [Fact]
    public async Task Ends_its_transport_s_start_as_it_is_disposed()
    {
        var calling = new CallingAdapter(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "server" })) { HoldsStart = 0 };
        await using var participant = new BrokerParticipant(calling);
        var transport = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var server = new Server<string>(transport);
        var starting = transport.Start();

        try
        {
            await BrokerPair.Until(
                () =>
                {
                    return calling.Holding == 1;
                },
                "its adapter starting");

            // * its adapter's start held still
            Assert.Equal(Acting.Settled, await Acting.OutcomeOf(server.DisposeAsync().AsTask()));
            Assert.Equal(ReadyState.Closed, transport.ReadyState);
            Assert.Equal("the transport server stopped as it started", (await Assert.ThrowsAsync<IOException>(() =>
            {
                return starting.WaitAsync(BrokerPair.Patience, Cancelled);
            })).Message);
        }
        finally
        {
            // ! a test that fails first would wait on it for good, its participant's dispose awaiting it
            calling.Release();
        }
    }

    // decision 0003
    [Fact]
    public async Task Disposes_its_transport_for_good_a_start_after_it_refused()
    {
        var transport = new Bead.Transport.WebSockets.WebSocketTransportServer();

        await new Server<string>(transport).DisposeAsync();
        Assert.Equal("the transport server is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return transport.Start();
        })).Message);
        Assert.Equal(ReadyState.Uninitialized, transport.ReadyState);

        // * one that has no dispose is stopped, once
        var stopped = new ScriptedTransport();

        await new Server<string>(stopped).DisposeAsync();
        Assert.Equal(1, stopped.Shutdowns);

        // * what a dispose throws within its call is what the server's fails with
        var throwing = new ActingServerTransport
        {
            Ending = () =>
            {
                throw new IOException("thrown at once");
            },
        };

        Assert.Equal("thrown at once", await Acting.OutcomeOf(new Server<string>(throwing).DisposeAsync().AsTask()));
    }

    [Fact]
    public async Task An_ordinary_request_to_the_procedure_of_a_subscription_held_moves_nothing_notify_still_reaches_it()
    {
        // its TypeScript twin, in websocket-server.test.ts, runs over a WebSocket: the scripted transport
        // stands in for it
        var errors = new List<Exception>();

        Start(Timeout.InfiniteTimeSpan);
        Server.Router.Error += (reason, _) =>
        {
            errors.Add(reason);
        };
        _transport.Open(Handle);
        await Deliver(RequestOf(1, ("ticks", true)));

        // an ordinary request subscribes nothing: its callback cannot, and fails if it tries
        await Deliver(RequestOf(3, ("ticks", false)));
        await Deliver(RequestOf(5, ("ticks", false), "{\"hold\":1}"));
        await Deliver(RequestOf(7, ("tick", false), "{\"value\":1}"));

        var failed = _transport.Read(2);

        Assert.Equal(new ResultHeader { CallId = 1 }, _transport.Read(0).Header);
        Assert.Equal(new ResultHeader { CallId = 3 }, _transport.Read(1).Header);
        Assert.Equal(new FailureHeader { CallId = 5 }, failed.Header);
        Assert.Equal((ushort)ProtocolCode.ProcedureFailed, failed.Failure!.Code);
        Assert.Equal(new NotificationHeader { CallId = 1 }, _transport.Read(3).Header);
        Assert.Equal(new ResultHeader { CallId = 7 }, _transport.Read(4).Header);
        Assert.Equal(5, _transport.Sent.Count);
        Assert.IsType<InvalidOperationException>(Assert.Single(errors));
    }

    // spec 9.0
    [Fact]
    public async Task A_session_listener_that_throws_as_a_call_changes_a_session_is_reported_on_the_router_with_its_connection_the_listeners_after_it_told_and_the_change_stands()
    {
        var thrown = new InvalidOperationException("a session listener that throws");
        var heard = new List<string>();
        var second = TimeSpan.FromSeconds(1);

        // two listeners of one event: the first throws, the second notes the session's connection
        void Listen<T>(Action<Action<T>> add, Func<T, Session<string>> sessionOf)
        {
            add((_) =>
            {
                throw thrown;
            });
            add((told) =>
            {
                heard.Add(sessionOf(told).ConnectionHandle);
            });
        }

        static Session<string> Itself(Session<string> session)
        {
            return session;
        }

        // each event: its listeners, whether a session is stored first, and the call that tells it,
        // which gives the session it leaves
        (string Event, bool IsStored, Action<SessionManager<string>> Listen, Func<SessionManager<string>, Session<string>, Session<string>?> Call)[] rows =
        [
            (nameof(SessionManager<string>.Created), false, (sessions) =>
            {
                Listen<Session<string>>((listener) => { sessions.Created += listener; }, Itself);
            }, (sessions, session) =>
            {
                return sessions.Set(session);
            }),
            (nameof(SessionManager<string>.Updated), true, (sessions) =>
            {
                Listen<Session<string>>((listener) => { sessions.Updated += listener; }, Itself);
            }, (sessions, session) =>
            {
                var updated = sessions.Set(session with { Data = "bob" });

                Assert.Equal("bob", updated.Data);

                return updated;
            }),
            (nameof(SessionManager<string>.DataChanged), true, (sessions) =>
            {
                Listen<SessionChange<string, string?>>((listener) => { sessions.DataChanged += listener; }, (change) => { return change.Session; });
            }, (sessions, session) =>
            {
                var updated = sessions.UpdateData(session with { Data = "bob" });

                Assert.Equal("bob", updated?.Data);

                return updated;
            }),
            (nameof(SessionManager<string>.ConnectionInactivityTimeoutChanged), true, (sessions) =>
            {
                Listen<SessionChange<string, TimeSpan>>((listener) => { sessions.ConnectionInactivityTimeoutChanged += listener; }, (change) => { return change.Session; });
            }, (sessions, session) =>
            {
                var updated = sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = second });

                Assert.Equal(second, updated?.ConnectionInactivityTimeout);

                return updated;
            }),
            (nameof(SessionManager<string>.SessionInactivityTimeoutChanged), true, (sessions) =>
            {
                Listen<SessionChange<string, TimeSpan>>((listener) => { sessions.SessionInactivityTimeoutChanged += listener; }, (change) => { return change.Session; });
            }, (sessions, session) =>
            {
                var updated = sessions.UpdateSessionInactivityTimeout(session with { SessionInactivityTimeout = second });

                Assert.Equal(second, updated?.SessionInactivityTimeout);

                return updated;
            }),
            (nameof(SessionManager<string>.LastActivityChanged), true, (sessions) =>
            {
                Listen<SessionChange<string, DateTimeOffset>>((listener) => { sessions.LastActivityChanged += listener; }, (change) => { return change.Session; });
            }, (sessions, session) =>
            {
                _time.Advance(second);

                var updated = sessions.UpdateLastActivity(session);

                Assert.Equal(_time.GetUtcNow(), updated?.LastActivity);

                return updated;
            }),
            (nameof(SessionManager<string>.Deleted), true, (sessions) =>
            {
                Listen<Session<string>>((listener) => { sessions.Deleted += listener; }, Itself);
            }, (sessions, _) =>
            {
                Assert.True(sessions.Delete(Handle));

                return null;
            }),
        ];

        foreach (var row in rows)
        {
            heard.Clear();
            Start(Timeout.InfiniteTimeSpan);

            var sessions = Server.Sessions;
            var reports = Reporting();

            _transport.Open(Handle);

            var session = sessions.Create(Handle) with { Data = "ada" };

            if (row.IsStored)
            {
                session = sessions.Set(session);
            }

            row.Listen(sessions);
            Assert.Equal((row.Event, row.Call(sessions, session)), (row.Event, sessions.Get(Handle)));
            await _scheduler.WhenIdle();
            Assert.Equal((row.Event, Handle), (row.Event, Assert.Single(heard)));
            Assert.Equal((row.Event, thrown, Handle, 0), (row.Event, Assert.Single(reports).Reason, reports[0].ConnectionHandle, reports[0].Closes));
            await DisposeServer();
        }
    }

    // spec 9.0 and 13.7
    [Fact]
    public async Task A_session_listener_that_throws_as_a_timer_reaches_its_timeout_is_reported_on_the_router_with_its_connection_the_listeners_after_it_told_and_the_timeout_does_what_it_does()
    {
        var thrown = new InvalidOperationException("a session listener that throws");
        var timeout = TimeSpan.FromSeconds(1);

        foreach (var isConnection in new[] { true, false })
        {
            var heard = new List<string>();
            Action<Session<string>> throwing = (_) =>
            {
                throw thrown;
            };
            Action<Session<string>> hearing = (session) =>
            {
                heard.Add(session.ConnectionHandle);
            };

            Start(Timeout.InfiniteTimeSpan);
            _transport.Closed.Clear();

            var sessions = Server.Sessions;
            var reports = Reporting();

            _transport.Open(Handle);

            if (isConnection)
            {
                sessions.ConnectionInactivityTimeoutReached += throwing;
                sessions.ConnectionInactivityTimeoutReached += hearing;
                sessions.Set(sessions.Create(Handle) with { ConnectionInactivityTimeout = timeout });
            }
            else
            {
                sessions.SessionInactivityTimeoutReached += throwing;
                sessions.SessionInactivityTimeoutReached += hearing;
                sessions.Set(sessions.Create(Handle) with { SessionInactivityTimeout = timeout });
            }

            sessions.Deleted += (_) =>
            {
                heard.Add("deleted");
            };
            await Advance(timeout);
            Assert.Equal(isConnection ? [Handle] : [Handle, "deleted"], heard);
            Assert.Equal((thrown, Handle), (Assert.Single(reports).Reason, reports[0].ConnectionHandle));

            // the connection's timeout closes it; the session's ends the session alone
            Assert.Equal(isConnection, sessions.Has(Handle));
            Assert.Equal(isConnection ? [Handle] : [], _transport.Closed);
            await DisposeServer();
        }
    }

    // spec 9.0 and 15.1; over a transport that guards its listeners, which the scripted one does not
    [Fact]
    public async Task What_a_session_listener_throws_as_a_message_or_a_close_comes_is_told_on_the_router_s_error_never_the_transport_s()
    {
        await using var link = await ServiceLink.Open();
        var changing = new InvalidOperationException("a lastActivityChanged listener that throws");
        var deleting = new InvalidOperationException("a deleted listener that throws");
        var reports = new List<(Exception Reason, string? ConnectionHandle)>();
        var elsewhere = new List<Exception>();
        var heard = new List<string>();
        var sessions = link.Server.Sessions;

        InteropHandlers.Offer(link.Server);
        link.Server.Router.Error += (reason, connectionHandle) =>
        {
            reports.Add((reason, connectionHandle));
        };
        link.Transport.Error += (reason, _) =>
        {
            elsewhere.Add(reason);
        };

        // its last activity long past, so the message moves it whatever the clock reads
        sessions.Set(sessions.Create(ServiceLink.Handle) with { LastActivity = DateTimeOffset.UnixEpoch });
        sessions.LastActivityChanged += (_) =>
        {
            throw changing;
        };
        sessions.LastActivityChanged += (_) =>
        {
            heard.Add("changed");
        };
        sessions.Deleted += (_) =>
        {
            throw deleting;
        };
        sessions.Deleted += (_) =>
        {
            heard.Add("deleted");
        };

        var echo = link.Client.Services.GetRequest(
            InteropProcedures.Echo.Procedure,
            new RequestDependencies<JsonElement, JsonElement> { Serializer = new JsonPayloads() });

        await echo(JsonSerializer.SerializeToElement("hi")).WaitAsync(Patience, Cancelled);

        // settled once the close was told, and the gauges behind every turn that telling posted
        Assert.True(await link.Transport.CloseConnection(ServiceLink.Handle).WaitAsync(Patience, Cancelled));
        await link.Server.Gauges().WaitAsync(Patience, Cancelled);
        Assert.Equal(["changed", "deleted"], heard);
        Assert.Equal<(Exception, string?)>([(changing, ServiceLink.Handle), (deleting, ServiceLink.Handle)], reports);
        Assert.Empty(elsewhere);
        Assert.False(sessions.Has(ServiceLink.Handle));
    }

    [Fact]
    public void The_listeners_left_hear_the_event_under_way_then_the_end_of_the_session_the_listener_before_them_deleted()
    {
        Start(Timeout.InfiniteTimeSpan);

        var sessions = Server.Sessions;
        var deleted = new List<bool>();
        var heard = new List<string>();

        sessions.Created += (session) =>
        {
            deleted.Add(sessions.Delete(session.ConnectionHandle));
        };
        sessions.Created += (_) =>
        {
            heard.Add("created");
        };
        sessions.Deleted += (_) =>
        {
            heard.Add("deleted");
        };
        _transport.Open(Handle);
        sessions.Set(sessions.Create(Handle));

        Assert.Equal([true], deleted);
        Assert.Equal(["created", "deleted"], heard);
        Assert.False(sessions.Has(Handle));
    }

    // spec 9.0 and 13.7
    [Fact]
    public void A_session_stored_for_a_connection_gone_is_told_created_then_deleted()
    {
        Start(Timeout.InfiniteTimeSpan);

        var sessions = Server.Sessions;
        var heard = new List<string>();

        sessions.Created += (_) =>
        {
            heard.Add("created");
        };
        sessions.Deleted += (_) =>
        {
            heard.Add("deleted");
        };
        sessions.Set(sessions.Create(Handle));

        Assert.Equal(["created", "deleted"], heard);
        Assert.False(sessions.Has(Handle));
    }

    // spec 9.0
    [Fact]
    public void A_session_s_listener_taken_off_before_its_event_is_told_does_not_hear_it()
    {
        Start(Timeout.InfiniteTimeSpan);

        var sessions = Server.Sessions;
        var heard = new List<string>();

        void Leaving(Session<string> _)
        {
            heard.Add("the listener taken off");
        }

        sessions.Deleted += Leaving;
        sessions.Deleted += (_) =>
        {
            heard.Add("the listener left");
        };
        sessions.Created += (session) =>
        {
            sessions.Delete(session.ConnectionHandle);
            sessions.Deleted -= Leaving;
        };
        _transport.Open(Handle);
        sessions.Set(sessions.Create(Handle));

        // the one left is told after the one taken off would be
        Assert.Equal(["the listener left"], heard);
    }

    // spec 9.0; nobody hears the end as it happens: a listener makes it, or the server as it reacts to a timeout
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_session_s_listener_added_before_its_event_is_told_hears_it(bool isTimeout)
    {
        Start(Timeout.InfiniteTimeSpan);

        var sessions = Server.Sessions;
        var timeout = TimeSpan.FromSeconds(1);
        var heard = new List<string>();

        void Hear(Session<string> session)
        {
            sessions.Delete(session.ConnectionHandle);
            sessions.Deleted += (_) =>
            {
                heard.Add("deleted");
            };
        }

        if (isTimeout)
        {
            sessions.SessionInactivityTimeoutReached += Hear;
        }
        else
        {
            sessions.Created += Hear;
        }

        _transport.Open(Handle);
        sessions.Set(sessions.Create(Handle) with { SessionInactivityTimeout = timeout });
        await Advance(timeout);

        Assert.Equal(["deleted"], heard);
    }

    // docs/support.md, the row on an event raised on another connection
    [Fact]
    public void An_event_a_session_s_listener_raises_on_another_connection_is_told_in_this_side_s_order()
    {
        const string second = "type=WS;ip=127.0.0.1;port=50002;ordinal=2";

        Start(Timeout.InfiniteTimeSpan);

        var sessions = Server.Sessions;
        var heard = new List<string>();

        _transport.Open(Handle);
        _transport.Open(second);
        sessions.Set(sessions.Create(second));
        sessions.Created += (_) =>
        {
            sessions.Delete(second);
        };
        sessions.Created += (_) =>
        {
            heard.Add("created");
        };
        sessions.Deleted += (_) =>
        {
            heard.Add("deleted");
        };
        sessions.Set(sessions.Create(Handle));

        Assert.Equal(["deleted", "created"], heard);
    }

    // spec 9.0 and 13.7
    [Fact]
    public async Task A_session_s_timeout_is_told_then_the_end_of_the_session_it_ends()
    {
        Start(Timeout.InfiniteTimeSpan);

        var sessions = Server.Sessions;
        var timeout = TimeSpan.FromSeconds(1);
        var heard = new List<string>();

        sessions.SessionInactivityTimeoutReached += (_) =>
        {
            heard.Add("timeout");
        };
        sessions.Deleted += (_) =>
        {
            heard.Add("deleted");
        };
        _transport.Open(Handle);
        sessions.Set(sessions.Create(Handle) with { SessionInactivityTimeout = timeout });
        await Advance(timeout);

        Assert.Equal(["timeout", "deleted"], heard);
    }

    // spec 9.0; decision 0045, "Across threads"
    [Fact]
    public async Task An_event_raised_on_another_thread_is_told_behind_the_one_its_connection_hears()
    {
        Start(Timeout.InfiniteTimeSpan);

        var sessions = Server.Sessions;
        var heard = new ConcurrentQueue<string>();
        using var isHeard = new ManualResetEventSlim();
        using var isClosed = new ManualResetEventSlim();

        sessions.Created += (_) =>
        {
            isHeard.Set();
            isClosed.Wait(Patience, Cancelled);
        };
        sessions.Created += (_) =>
        {
            heard.Enqueue("created");
        };
        sessions.Deleted += (_) =>
        {
            heard.Enqueue("deleted");
        };
        _transport.Open(Handle);

        var stored = Task.Run(() =>
        {
            sessions.Set(sessions.Create(Handle));
        }, Cancelled);

        Assert.True(isHeard.Wait(Patience, Cancelled));
        _transport.CloseFromPeer(Handle);
        Assert.False(sessions.Has(Handle));
        isClosed.Set();
        await stored.WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["created", "deleted"], heard);
    }

    // spec 9.0
    [Fact]
    public async Task A_filter_asked_after_one_that_deletes_its_connection_s_session_reads_the_session_its_notification_found()
    {
        const string second = "type=WS;ip=127.0.0.1;port=50002;ordinal=2";
        var ticks = RequestOf(1, ("ticks", true));
        var named = (RequestHeader)ticks.Header;

        Start(Timeout.InfiniteTimeSpan);

        foreach (var handle in new[] { Handle, second })
        {
            _transport.Open(handle);
            Server.Sessions.Set(Server.Sessions.Create(handle));
            _transport.Deliver(EnvelopeCodec.WriteEnvelope(ticks), handle);
            await Settle();
        }

        var answered = _transport.Sent.Count;
        var read = new List<bool>();

        await Server.Router.Notify(Encoding.UTF8.GetBytes("1"), new NotifyRequest
        {
            Procedure = new ProcedureAddress(named.ServiceId, named.ProcedureId),
            Filter = (subscriber) =>
            {
                read.Add(subscriber.Session is not null);

                if (subscriber.ConnectionHandle == Handle)
                {
                    Server.Sessions.Delete(second);
                }

                return subscriber.Session is not null;
            },
        });
        await Settle();

        Assert.Equal([true, true], read);
        Assert.Equal([Handle, second, second], _transport.SentTo.Skip(answered));
        Assert.Equal(["NOTIFICATION", "NOTIFICATION", "FAILURE SessionRequired"], ReadByClient().Skip(answered));
    }

    // spec 9.0
    [Fact]
    public async Task A_call_a_session_listener_makes_as_a_message_comes_goes_behind_what_that_message_s_turn_answers()
    {
        Start(Timeout.InfiniteTimeSpan);

        var (ask, _) = Asking();

        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        Server.Sessions.LastActivityChanged += (_) =>
        {
            ask();
        };

        // * its activity is told once the millisecond changed
        await Advance(TimeSpan.FromMilliseconds(1));
        await Deliver(new Envelope { Header = new RequestHeader { CallId = 1, ServiceId = 99, ProcedureId = 1 }, Payload = Encoding.UTF8.GetBytes("null") });
        await Settle();

        Assert.Equal(["FAILURE ServiceUnknown", ClockRead], ReadByClient());
    }

    // spec 9.0
    [Fact]
    public async Task The_failures_of_the_subscriptions_of_a_session_its_listener_deletes_as_a_message_comes_go_behind_what_that_message_s_turn_answers()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        await Deliver(RequestOf(1, ("ticks", true)));
        await Settle();
        Assert.Equal(["RESULT"], ReadByClient());
        Server.Sessions.LastActivityChanged += (_) =>
        {
            Server.Sessions.Delete(Handle);
        };

        await Advance(TimeSpan.FromMilliseconds(1));
        await Deliver(new Envelope { Header = new RequestHeader { CallId = 3, ServiceId = 99, ProcedureId = 1 }, Payload = Encoding.UTF8.GetBytes("null") });
        await Settle();

        Assert.Equal(["RESULT", "FAILURE ServiceUnknown", "FAILURE SessionRequired"], ReadByClient());
    }

    // spec 9.0
    [Fact]
    public async Task A_call_a_session_listener_makes_as_a_message_comes_goes_among_what_that_message_s_turn_defers_in_the_order_deferred()
    {
        Start(new ServerOptions
        {
            Credentials = new Credentials
            {
                Verify = (_, _) =>
                {
                    return ValueTask.FromResult<ElsewhereSession?>(null);
                },
            },
        });

        var (ask, _) = Asking();

        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        Server.Sessions.LastActivityChanged += (_) =>
        {
            ask();
        };
        await Advance(TimeSpan.FromMilliseconds(1));

        // * its transport carried nothing beside it: the refusal is deferred
        var request = RequestOf(1, ("echo", false));

        await Deliver(new Envelope { Header = (RequestHeader)request.Header with { Credential = Credential.Elsewhere() }, Payload = request.Payload });
        await Settle();

        Assert.Equal([ClockRead, "FAILURE SessionRequired"], ReadByClient());
    }

    // spec 9.0
    [Fact]
    public async Task A_call_a_session_listener_makes_as_its_connection_closes_fails_unsent()
    {
        Start(Timeout.InfiniteTimeSpan);

        var (ask, made) = Asking();
        var traced = new List<string>();

        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        await _scheduler.WhenIdle();
        Server.Router.Debug += (direction, envelope) =>
        {
            traced.Add($"{direction} {envelope.Header.Kind}");
        };
        Server.Sessions.Deleted += (_) =>
        {
            ask();
        };
        _transport.CloseFromPeer(Handle);

        Assert.Equal([$"{Handle} is not an open connection"], await Task.WhenAll(made));

        // * past every bound a side gives a send (spec 15.12), and each queue drained behind it
        await Advance(TimeSpan.FromSeconds(5));
        await Settle();
        Assert.Empty(traced);
    }

    // spec 9.0
    [Fact]
    public async Task A_call_whose_session_a_listener_deletes_as_its_message_comes_runs_in_the_session_it_came_in()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle) with { Data = "ada" });
        Server.Sessions.LastActivityChanged += (change) =>
        {
            Server.Sessions.Delete(change.Session.ConnectionHandle);
        };

        await Advance(TimeSpan.FromMilliseconds(1));
        await Deliver(RequestOf(1, ("whoami", false)));
        await Settle();

        // the next one, in none, is refused
        await Deliver(RequestOf(3, ("whoami", false)));
        await Settle();

        Assert.Equal(["RESULT", "FAILURE SessionRequired"], ReadByClient());
        Assert.False(Server.Sessions.Has(Handle));
    }

    // spec 9.0
    [Fact]
    public async Task A_call_whose_session_the_turn_ahead_of_it_ends_runs_in_the_session_it_came_in()
    {
        Start(Timeout.InfiniteTimeSpan);

        var ending = new Procedure { ServiceId = 2, ProcedureId = 1, ProcedureName = "ending", ServiceRevision = 1 };

        Server.Services.GetRequestResolver(ending, new RequestResolverDependencies<JsonElement, JsonElement>
        {
            BeforeRequest = new BeforeRequest((_) =>
            {
                _transport.Deliver(EnvelopeCodec.WriteEnvelope(RequestOf(3, ("whoami", false))));

                return Server.Sessions.Delete(Handle);
            }),
            Serializer = new JsonPayloads(),
        })((request, response) =>
        {
            return response.Answer(request.Payload);
        });
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle) with { Data = "ada" });
        await Deliver(new Envelope { Header = new RequestHeader { CallId = 1, ServiceId = 2, ProcedureId = 1 }, Payload = Encoding.UTF8.GetBytes("null") });
        await Settle();

        Assert.Equal(["RESULT", "RESULT"], ReadByClient());
        Assert.False(Server.Sessions.Has(Handle));
    }

    // spec 9.0; decision 0045, "Across threads": whether somebody hears its activity or not
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_call_runs_in_the_session_its_message_came_in_though_another_thread_ends_it_before_its_turn(bool isHeard)
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle) with { Data = "ada" });

        if (isHeard)
        {
            Server.Sessions.LastActivityChanged += (_) =>
            {
            };
        }

        await Advance(TimeSpan.FromMilliseconds(1));

        using var isDeleted = new ManualResetEventSlim();

        // the message waits for its turn behind this one
        Server.Router.Post(() =>
        {
            isDeleted.Wait(Patience, Cancelled);
        });
        _transport.Deliver(EnvelopeCodec.WriteEnvelope(RequestOf(1, ("whoami", false))));
        Assert.True(Server.Sessions.Delete(Handle));
        isDeleted.Set();
        await Settle();

        Assert.Equal(["RESULT"], ReadByClient());
    }

    // spec 13.6, 9.0
    [Fact]
    public async Task A_call_that_subscribes_in_a_session_a_listener_deletes_as_its_message_comes_is_ended_right_behind_its_answer()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        Server.Sessions.LastActivityChanged += (_) =>
        {
            Server.Sessions.Delete(Handle);
        };

        await Advance(TimeSpan.FromMilliseconds(1));
        await Deliver(RequestOf(1, ("ticks", true)));
        await Settle();

        // no tick reaches it
        await Deliver(RequestOf(3, ("tick", false), "{\"value\":1}"));
        await Settle();

        Assert.Equal(["RESULT", "FAILURE SessionRequired", "RESULT"], ReadByClient());
    }

    // spec 13.6
    [Fact]
    public async Task A_call_that_would_subscribe_refused_once_its_session_ended_gets_its_failure_alone()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        await Deliver(RequestOf(1, ("ticks", true), "{\"hold\":1,\"fail\":true}"));
        await Settle();
        Assert.True(Server.Sessions.Delete(Handle));
        await Settle();
        await Deliver(RequestOf(3, ("tick", false), "{\"value\":1}"));
        await Settle();

        Assert.Equal(["NOTIFICATION", "FAILURE 7", "RESULT"], ReadByClient());
    }

    // spec 13.6; decision 0045, "Across threads"
    [Fact]
    public async Task A_call_that_subscribes_in_a_session_another_thread_ends_before_its_turn_is_ended_right_behind_its_answer()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));

        using var isDeleted = new ManualResetEventSlim();

        // the message waits for its turn behind this one
        Server.Router.Post(() =>
        {
            isDeleted.Wait(Patience, Cancelled);
        });

        var deleting = new Thread(() =>
        {
            Server.Sessions.Delete(Handle);
        });

        _transport.Deliver(EnvelopeCodec.WriteEnvelope(RequestOf(1, ("ticks", true))));
        deleting.Start();
        deleting.Join();
        isDeleted.Set();
        await Settle();

        Assert.Equal(["RESULT", "FAILURE SessionRequired"], ReadByClient());
    }

    // docs/support.md, the row on a session listener that blocks
    [Fact]
    public async Task A_message_s_turn_runs_beside_the_listener_of_its_session_s_activity()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));

        using var isTaken = new ManualResetEventSlim();
        var isBeside = false;

        Server.Router.Debug += (direction, _) =>
        {
            if (direction == DebugDirection.Rx)
            {
                isTaken.Set();
            }
        };
        Server.Sessions.LastActivityChanged += (_) =>
        {
            isBeside = isTaken.Wait(Patience, Cancelled);
        };
        await Advance(TimeSpan.FromMilliseconds(1));
        await Deliver(RequestOf(1, ("echo", false)));

        Assert.True(isBeside);
    }

    // spec 9.0: resolvers on a scheduler of their own, as an application has them, which holds nothing
    [Fact]
    public async Task A_call_s_resolver_starts_once_the_listeners_of_its_session_s_activity_returned()
    {
        var transport = new ActingServerTransport { Clock = _time };
        await using var server = new Server<string>(transport, new ServerOptions());
        var steps = new ConcurrentQueue<string>();
        var answered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        server.Router.RegisterResolver(new UnansweringResolver((_) =>
        {
            steps.Enqueue("resolver");
            answered.TrySetResult();
        }));
        transport.Open(Handle);
        server.Sessions.Set(server.Sessions.Create(Handle));

        using var isTaken = new ManualResetEventSlim();

        server.Router.Debug += (_, _) =>
        {
            isTaken.Set();
        };
        server.Sessions.LastActivityChanged += (_) =>
        {
            // its turn taken and over, the turn behind it run too
            Assert.True(isTaken.Wait(Patience, Cancelled));
            server.Gauges().Wait(Patience, Cancelled);
            answered.Task.Wait(TimeSpan.FromMilliseconds(100), Cancelled);
            steps.Enqueue("listener");
        };
        _time.Advance(TimeSpan.FromMilliseconds(1));
        transport.Deliver(Acting.RequestOf(1), Handle);
        await answered.Task.WaitAsync(Patience, Cancelled);

        Assert.Equal(["listener", "resolver"], steps);
    }

    // decision 0013: one connection's listener stalls no other's turn, nor its own when another thread
    // runs it
    [Fact]
    public async Task A_session_listener_another_thread_runs_holds_no_call_of_its_connection()
    {
        Start(Timeout.InfiniteTimeSpan);

        using var isHeard = new ManualResetEventSlim();
        using var isAnswered = new ManualResetEventSlim();

        Server.Sessions.Created += (_) =>
        {
            isHeard.Set();
            isAnswered.Wait(Patience, Cancelled);
        };
        Server.Sessions.LastActivityChanged += (_) =>
        {
        };
        _transport.Open(Handle);

        var stored = Task.Run(() =>
        {
            Server.Sessions.Set(Server.Sessions.Create(Handle));
        }, Cancelled);

        Assert.True(isHeard.Wait(Patience, Cancelled));
        _time.Advance(TimeSpan.FromMilliseconds(1));
        _transport.Deliver(EnvelopeCodec.WriteEnvelope(RequestOf(1, ("echo", false))));
        await Settle();

        // * answered while that listener holds
        Assert.Equal(["RESULT"], ReadByClient());
        Assert.False(stored.IsCompleted);
        isAnswered.Set();
        await stored.WaitAsync(Patience, Cancelled);
    }

    // decision 0013: a filter's own delete is told in the router's turn, and nothing another thread
    // raised meanwhile
    [Fact]
    public async Task A_session_event_another_thread_raises_is_not_told_in_the_turn_of_a_filter_that_deletes_the_session()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        await Deliver(RequestOf(1, ("ticks", true)));
        await Settle();

        var ticks = (RequestHeader)RequestOf(1, ("ticks", true)).Header;
        var turn = 0;
        var told = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var isStored = new ManualResetEventSlim();

        Server.Sessions.Deleted += (_) =>
        {
            Assert.Equal(turn, Environment.CurrentManagedThreadId);
            Task.Run(() =>
            {
                Server.Sessions.Set(Server.Sessions.Create(Handle));
                isStored.Set();
            }, Cancelled);
            Assert.True(isStored.Wait(Patience, Cancelled));
        };
        Server.Sessions.Created += (_) =>
        {
            told.TrySetResult(Environment.CurrentManagedThreadId);
        };

        // the turn goes on until `created` is told elsewhere
        await Server.Router.Notify(Encoding.UTF8.GetBytes("1"), new NotifyRequest
        {
            Procedure = new ProcedureAddress(ticks.ServiceId, ticks.ProcedureId),
            Filter = (_) =>
            {
                turn = Environment.CurrentManagedThreadId;
                Server.Sessions.Delete(Handle);

                return told.Task.Wait(Patience, Cancelled);
            },
        }).WaitAsync(Patience, Cancelled);

        Assert.NotEqual(turn, await told.Task.WaitAsync(Patience, Cancelled));
    }

    // spec 15.12: only a turn releases a count, and it awaits no listener
    [Fact]
    public async Task A_session_listener_another_thread_runs_leaves_its_peer_read_and_hears_what_it_missed_as_one_activity()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, _) = ServerOver(transport, new ServerOptions { Intake = One });
        var steps = new ConcurrentQueue<string>();
        var activities = new ConcurrentQueue<TimeSpan>();
        using var isHeard = new ManualResetEventSlim();
        using var isFree = new ManualResetEventSlim();

        transport.Pausing = () =>
        {
            steps.Enqueue("paused");
        };
        transport.Resuming = () =>
        {
            steps.Enqueue("resumed");
        };
        server.Sessions.Created += (_) =>
        {
            isHeard.Set();
            isFree.Wait(Patience, Cancelled);
        };
        server.Sessions.LastActivityChanged += (change) =>
        {
            activities.Enqueue(change.NewValue - change.OldValue);
        };
        transport.Open(Handle);

        var stored = Task.Run(() =>
        {
            server.Sessions.Set(server.Sessions.Create(Handle));
        }, Cancelled);

        Assert.True(isHeard.Wait(Patience, Cancelled));

        for (var callId = 1u; callId <= 5; callId += 2)
        {
            _time.Advance(TimeSpan.FromMilliseconds(1));
            transport.Deliver(Acting.RequestOf(callId), Handle);
            await server.Gauges().WaitAsync(Patience, Cancelled);
        }

        // each let go of by its turn, though its event is not told
        Assert.Equal(["paused", "resumed", "paused", "resumed", "paused", "resumed"], steps);
        Assert.Empty(activities);

        isFree.Set();
        await stored.WaitAsync(Patience, Cancelled);
        await Settle();
        Assert.Equal([TimeSpan.FromMilliseconds(3)], activities);
        await server.DisposeAsync();
    }

    // decision 0033: what a peer has a side hold is bounded by its calls; spec 15.12: no turn waits
    [Fact]
    public async Task The_session_events_that_wait_past_the_calls_a_connection_has_answered_hold_its_next_resolver_and_no_turn()
    {
        Start(new ServerOptions { Limits = new RouterLimits { MaximumAnsweringCalls = 2 } });

        var writing = new Writing(Server);
        var told = new ConcurrentQueue<string?>();
        var isTold = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var isHeard = new ManualResetEventSlim();
        using var isFree = new ManualResetEventSlim();

        Server.Router.RegisterResolver(writing);
        Server.Sessions.Created += (_) =>
        {
            isHeard.Set();
            isFree.Wait(Patience, Cancelled);
        };
        Server.Sessions.DataChanged += (change) =>
        {
            told.Enqueue(change.NewValue);

            if (change.NewValue == "5")
            {
                isTold.SetResult();
            }
        };
        _transport.Open(Handle);

        var stored = Task.Run(() =>
        {
            Server.Sessions.Set(Server.Sessions.Create(Handle));
        }, Cancelled);

        Assert.True(isHeard.Wait(Patience, Cancelled));

        // the second leaves three events to tell, one past the bound
        await Deliver(Writing.RequestOf(1));
        await Settle();
        await Deliver(Writing.RequestOf(3));
        await Settle();
        await Deliver(Writing.RequestOf(5));
        await Deliver(Writing.RequestOf(7));
        await Deliver(new Envelope { Header = new CancelHeader { CallId = 7 } });
        await Deliver(UnknownRequestOf(9));
        await Settle();

        // * the turns went on: a cancel taken, a request refused
        Assert.Equal(["RESULT", "RESULT", "FAILURE ProcedureUnknown"], ReadByClient());
        Assert.Equal(["1", "3"], writing.Written);

        isFree.Set();
        await stored.WaitAsync(Patience, Cancelled);
        await isTold.Task.WaitAsync(Patience, Cancelled);
        await Settle();

        // and the resolver held ran, the one whose call was cancelled never
        Assert.Equal(["1", "3", "5"], told);
        Assert.Equal(["1", "3", "5"], writing.Written);
        Assert.Equal(["RESULT", "RESULT", "FAILURE ProcedureUnknown", "RESULT"], ReadByClient());
    }

    // decision 0033, whatever writes the session on a call's behalf ahead of its resolver: a call
    // cancelled behind it still counts, as one its resolver outlives (spec 9.2, step 3)
    [Theory]
    [InlineData("an admission that refuses", 5, "FAILURE AccessDenied")]
    [InlineData("an admission that admits", 5, "RESULT")]
    [InlineData("what hears a refusal", 2, "FAILURE CredentialUnsupported")]
    public async Task The_session_events_that_wait_past_the_calls_a_connection_has_answered_hold_its_next_calls_past_their_admission(string writer, int written, string answer)
    {
        Start(new ServerOptions { Limits = new RouterLimits { MaximumAnsweringCalls = 2 } });

        var isRefusalHeard = writer == "what hears a refusal";
        var writes = 0;
        using var isHeard = new ManualResetEventSlim();
        using var isFree = new ManualResetEventSlim();

        void Write()
        {
            writes += 1;
            Server.Sessions.UpdateData(Server.Sessions.Create(Handle) with { Data = writes.ToString(CultureInfo.InvariantCulture) });
        }

        Envelope Asked(uint callId)
        {
            var header = Admitting.HeaderOf(callId);

            return new Envelope
            {
                Header = isRefusalHeard ? header with { Credential = Credential.Jwt("a.b.c") } : header,
                Payload = "1"u8.ToArray(),
            };
        }

        Server.Router.RegisterResolver(new Admitting(Server, () =>
        {
            if (!isRefusalHeard)
            {
                Write();
            }

            return writer == "an admission that refuses" ? Failure.OfProtocol(ProtocolCode.AccessDenied) : null;
        }));
        Server.Router.AccessRefused += (_) =>
        {
            if (isRefusalHeard)
            {
                Write();
            }
        };
        Server.Sessions.Created += (_) =>
        {
            isHeard.Set();
            isFree.Wait(Patience, Cancelled);
        };
        Server.Sessions.DataChanged += (_) => { };
        _transport.Open(Handle);

        var stored = Task.Run(() =>
        {
            Server.Sessions.Set(Server.Sessions.Create(Handle));
        }, Cancelled);

        Assert.True(isHeard.Wait(Patience, Cancelled));

        // the first two go uncancelled, and each of the five behind them is cancelled at once
        await Deliver(Asked(1));
        await Deliver(Asked(3));

        for (var callId = 5U; callId <= 13; callId += 2)
        {
            await Deliver(Asked(callId));
            await Deliver(new Envelope { Header = new CancelHeader { CallId = callId } });
        }

        await Settle();
        Assert.Equal(written, writes);

        var refused = ReadByClient();

        Assert.All(refused.Where((answered) => { return answered != answer; }), (answered) =>
        {
            Assert.Equal("FAILURE CapacityExceeded", answered);
        });

        isFree.Set();
        await stored.WaitAsync(Patience, Cancelled);
        await Settle();

        // * the calls held give their places back, and the next is answered
        Assert.Equal(0, (await Server.Router.Gauges()).Counts["outlivingResolvers"]);
        await Deliver(Asked(15));
        await Settle();
        Assert.Equal([answer, answer, answer], ReadByClient().Where((answered) => { return answered == answer; }));
    }

    // as a cancellation token runs its callback in the context it was registered in
    [Fact]
    public async Task A_session_event_that_waits_for_another_thread_s_listener_is_told_in_the_ambient_context_it_was_raised_in()
    {
        Start(Timeout.InfiniteTimeSpan);

        var sessions = Server.Sessions;
        var caller = new AsyncLocal<string?>();
        var told = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var isHeard = new ManualResetEventSlim();
        using var isFree = new ManualResetEventSlim();

        sessions.Created += (_) =>
        {
            isHeard.Set();
            isFree.Wait(Patience, Cancelled);
        };
        sessions.DataChanged += (_) =>
        {
            told.SetResult(caller.Value);
        };
        _transport.Open(Handle);

        var stored = Task.Run(() =>
        {
            caller.Value = "the one that stores";
            sessions.Set(sessions.Create(Handle));
        }, Cancelled);

        Assert.True(isHeard.Wait(Patience, Cancelled));
        await Task.Run(() =>
        {
            caller.Value = "the one that writes";
            sessions.UpdateData(sessions.Create(Handle) with { Data = "1" });
        }, Cancelled);
        isFree.Set();
        await stored.WaitAsync(Patience, Cancelled);

        Assert.Equal("the one that writes", await told.Task.WaitAsync(Patience, Cancelled));
    }

    // docs/support.md, the row on a session listener that blocks its thread
    [Fact]
    public async Task A_session_stored_as_it_is_leaves_the_activity_that_waits_for_another_thread_s_listener_one()
    {
        Start(Timeout.InfiniteTimeSpan);

        var sessions = Server.Sessions;
        var activities = new ConcurrentQueue<TimeSpan>();
        using var isHeard = new ManualResetEventSlim();
        using var isFree = new ManualResetEventSlim();

        sessions.Created += (_) =>
        {
            isHeard.Set();
            isFree.Wait(Patience, Cancelled);
        };
        sessions.LastActivityChanged += (change) =>
        {
            activities.Enqueue(change.NewValue - change.OldValue);
        };
        _transport.Open(Handle);

        var stored = Task.Run(() =>
        {
            sessions.Set(sessions.Create(Handle));
        }, Cancelled);

        Assert.True(isHeard.Wait(Patience, Cancelled));

        for (var touch = 0; touch < 3; touch += 1)
        {
            _time.Advance(TimeSpan.FromMilliseconds(1));
            Assert.True(sessions.Touch(Handle));
            sessions.Set(sessions.Get(Handle)!);
        }

        isFree.Set();
        await stored.WaitAsync(Patience, Cancelled);
        await Settle();
        Assert.Equal([TimeSpan.FromMilliseconds(3)], activities);
    }

    // docs/support.md, the row on what a C# session operation has done as it returns
    [Fact]
    public async Task A_session_event_that_waits_for_another_thread_s_listener_is_told_though_its_server_was_disposed_of_meanwhile()
    {
        Start(Timeout.InfiniteTimeSpan);

        var sessions = Server.Sessions;
        var told = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var isHeard = new ManualResetEventSlim();
        using var isFree = new ManualResetEventSlim();

        sessions.Created += (_) =>
        {
            isHeard.Set();
            isFree.Wait(Patience, Cancelled);
        };
        sessions.Deleted += (_) =>
        {
            told.SetResult();
        };
        _transport.Open(Handle);

        var stored = Task.Run(() =>
        {
            sessions.Set(sessions.Create(Handle));
        }, Cancelled);

        Assert.True(isHeard.Wait(Patience, Cancelled));
        Assert.True(sessions.Delete(Handle));
        await DisposeServer();
        Assert.False(told.Task.IsCompleted);

        isFree.Set();
        await stored.WaitAsync(Patience, Cancelled);
        await told.Task.WaitAsync(Patience, Cancelled);
    }

    // only what another thread has still to tell is told as one, as no other side has two threads
    [Fact]
    public async Task Messages_a_session_listener_hands_its_side_are_told_one_activity_each()
    {
        Start(Timeout.InfiniteTimeSpan);
        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));

        var activities = new List<TimeSpan>();

        Server.Sessions.LastActivityChanged += (change) =>
        {
            activities.Add(change.NewValue - change.OldValue);

            for (var callId = 3u; callId <= 7 && activities.Count == 1; callId += 2)
            {
                _time.Advance(TimeSpan.FromMilliseconds(1));
                _transport.Deliver(EnvelopeCodec.WriteEnvelope(RequestOf(callId, ("whoami", false))));
            }
        };
        await Advance(TimeSpan.FromMilliseconds(1));
        await Deliver(RequestOf(1, ("whoami", false)));
        await Settle();

        Assert.Equal(Enumerable.Repeat(TimeSpan.FromMilliseconds(1), 4), activities);
    }

    // docs/support.md, the row on what another thread hands back
    [Fact]
    public async Task What_hears_a_call_s_signal_may_call_ahead_of_a_session_listener_that_goes_on()
    {
        var transport = new ActingServerTransport { Clock = _time };
        var (server, _) = ServerOver(transport);
        var signal = CancellationToken.None;
        var calls = new ConcurrentQueue<string>();
        using var isCalled = new ManualResetEventSlim();

        server.Router.RegisterResolver(new UnansweringResolver((token) =>
        {
            signal = token;
        }));
        transport.Open(Handle);
        server.Sessions.Set(server.Sessions.Create(Handle));
        transport.Deliver(Acting.RequestOf(1), Handle);
        await Settle();
        signal.Register(() =>
        {
            calls.Enqueue("signal");
            isCalled.Set();
        });
        server.Sessions.LastActivityChanged += (_) =>
        {
            isCalled.Wait(Patience, Cancelled);
            calls.Enqueue("session");
        };
        await Advance(TimeSpan.FromMilliseconds(1));
        transport.Deliver(new TransportMessage(EnvelopeCodec.WriteEnvelope(new Envelope { Header = new CancelHeader { CallId = 1 } }), false), Handle);
        await Settle();

        Assert.Equal(["signal", "session"], calls);
        await server.DisposeAsync();
    }

    // docs/support.md, the row on a session operation another thread's telling overtakes
    [Fact]
    public async Task A_call_made_once_a_session_is_stored_goes_ahead_of_its_listener_s_while_another_thread_tells_its_connection()
    {
        Start(Timeout.InfiniteTimeSpan);

        var (ask, _) = Asking();
        using var isHeard = new ManualResetEventSlim();
        using var isFree = new ManualResetEventSlim();

        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        Server.Sessions.Deleted += (_) =>
        {
            isHeard.Set();
            isFree.Wait(Patience, Cancelled);
        };
        Server.Sessions.Created += (_) =>
        {
            ask();
        };

        var deleted = Task.Run(() =>
        {
            Server.Sessions.Delete(Handle);
        }, Cancelled);

        Assert.True(isHeard.Wait(Patience, Cancelled));
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        await Server.Router.DropSubscriptions(Handle, Failure.OfProtocol(ProtocolCode.SessionRequired)).WaitAsync(Patience, Cancelled);

        // it returned, and nobody was told: what this thread does next goes first
        Assert.Empty(ReadByClient());
        isFree.Set();
        await deleted.WaitAsync(Patience, Cancelled);
        await Settle();
        Assert.Equal([ClockRead], ReadByClient());
    }

    // spec 13.7
    [Fact]
    public async Task A_call_a_session_listener_makes_as_a_session_timeout_ends_its_session_goes_behind_the_failures_of_its_subscriptions()
    {
        Start(Timeout.InfiniteTimeSpan);

        var (ask, _) = Asking();
        var timeout = TimeSpan.FromSeconds(1);

        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle) with { SessionInactivityTimeout = timeout });
        await Deliver(RequestOf(1, ("ticks", true)));
        await Settle();
        Assert.Equal(["RESULT"], ReadByClient());

        Server.Sessions.SessionInactivityTimeoutReached += (_) =>
        {
            ask();
        };
        await Advance(timeout);
        await Settle();

        Assert.Equal(["RESULT", "FAILURE SessionRequired", ClockRead], ReadByClient());
    }

    // spec 9.0
    [Fact]
    public async Task A_call_a_session_listener_makes_as_a_resolver_stores_its_session_goes_ahead_of_what_that_resolver_answers()
    {
        Start(Timeout.InfiniteTimeSpan);

        var (ask, _) = Asking();

        _transport.Open(Handle);
        Server.Sessions.Created += (_) =>
        {
            ask();
        };
        await Deliver(RequestOf(1, ("login", false), "{\"name\":\"ada\"}"));
        await Settle();

        Assert.Equal([ClockRead, "RESULT"], ReadByClient());
    }

    // spec 13.7
    [Fact]
    public async Task A_resolver_reads_its_session_s_activity_as_of_its_own_message()
    {
        Start(Timeout.InfiniteTimeSpan);

        var active = new Procedure { ServiceId = 99, ProcedureId = 1, ProcedureName = "active", ServiceRevision = 1 };
        var read = new List<DateTimeOffset?>();

        Server.Services.GetRequestResolver(active, new RequestResolverDependencies<JsonElement, JsonElement> { Serializer = new JsonPayloads() })((request, response) =>
        {
            read.Add(Server.Sessions.Get(request.ConnectionHandle)?.LastActivity);

            return response.Answer(request.Payload);
        });
        _transport.Open(Handle);

        var stored = Server.Sessions.Set(Server.Sessions.Create(Handle));

        await Advance(TimeSpan.FromMilliseconds(60));
        await Deliver(new Envelope { Header = new RequestHeader { CallId = 1, ServiceId = 99, ProcedureId = 1 }, Payload = Encoding.UTF8.GetBytes("null") });
        await Settle();

        Assert.Equal(["RESULT"], ReadByClient());
        Assert.Equal([stored.LastActivity + TimeSpan.FromMilliseconds(60)], read);
    }

    // spec 13.7
    [Fact]
    public async Task Closes_a_connection_whose_timer_its_clock_refuses_as_its_session_ends_the_refusal_reported_with_it_and_the_delete_returns()
    {
        var timeout = TimeSpan.FromSeconds(2);
        var clock = StartRefusing(timeout);
        var reports = Reporting();

        _transport.Open(Handle);
        Server.Sessions.Set(Server.Sessions.Create(Handle));
        clock.Refused = timeout;
        Assert.True(Server.Sessions.Delete(Handle));
        await _scheduler.WhenIdle();

        // reported first, no close asked yet
        Assert.Equal<(Exception, string?, int)>([(clock.Refusal, Handle, 0)], reports);
        Assert.Equal([Handle], _transport.Closed);
    }

    // spec 13.7
    [Fact]
    public async Task Closes_a_connection_whose_timer_its_clock_refuses_as_its_last_listen_ends_the_refusal_reported_with_it()
    {
        var own = TimeSpan.FromSeconds(2);
        var ofSession = TimeSpan.FromSeconds(3);

        foreach (var refused in new[] { ofSession, own })
        {
            var clock = StartRefusing(own);
            var reports = Reporting();

            _transport.Open(Handle);

            if (refused == ofSession)
            {
                Server.Sessions.Set(Server.Sessions.Create(Handle) with { ConnectionInactivityTimeout = ofSession });
            }

            _transport.Listening(true);
            clock.Refused = refused;
            _transport.Listening(false);
            await _scheduler.WhenIdle();
            Assert.Equal<(Exception, string?, int)>([(clock.Refusal, Handle, 0)], reports);
            Assert.Equal([Handle], _transport.Closed);
            await DisposeServer();
        }
    }

    // spec 13.7
    [Fact]
    public async Task Keeps_a_connection_whose_timer_its_clock_refuses_as_a_message_comes_the_refusal_reported_with_it_its_call_answered_and_the_timer_it_had_running_on()
    {
        var timeout = TimeSpan.FromSeconds(2);
        var millisecond = TimeSpan.FromMilliseconds(1);

        foreach (var timer in new[] { "the server's own", "a session's connection", "a session's session" })
        {
            var clock = StartRefusing(timer == "the server's own" ? timeout : Timeout.InfiniteTimeSpan);
            var reports = Reporting();
            var sessions = Server.Sessions;

            _transport.Open(Handle);

            if (timer != "the server's own")
            {
                sessions.Set(timer == "a session's connection"
                    ? sessions.Create(Handle) with { ConnectionInactivityTimeout = timeout }
                    : sessions.Create(Handle) with { SessionInactivityTimeout = timeout });
            }

            await Advance(timeout / 2);
            clock.Refused = timeout;
            await Echoed(1);
            Assert.Equal<(Exception, string?, int)>([(clock.Refusal, Handle, 0)], reports);

            // the timer from before the message runs on, to its first due
            await Advance(timeout / 2 - millisecond);
            Assert.Empty(_transport.Closed);
            Assert.Equal(timer != "the server's own", sessions.Has(Handle));
            await Advance(millisecond);
            Assert.Equal(timer == "a session's session" ? [] : [Handle], _transport.Closed);
            Assert.Equal(timer == "a session's connection", sessions.Has(Handle));
            Assert.Single(reports);
            await DisposeServer();
        }
    }

    // spec 13.7
    [Fact]
    public async Task Keeps_a_connection_whose_timer_its_clock_refuses_as_a_message_comes_during_a_listen_its_call_answered_and_no_connection_timer_left_running()
    {
        var ofConnection = TimeSpan.FromSeconds(3);
        var ofSession = TimeSpan.FromSeconds(4);

        foreach (var refused in new[] { ofConnection, ofSession })
        {
            var clock = StartRefusing(TimeSpan.FromSeconds(2));
            var reports = Reporting();

            _transport.Open(Handle);
            Server.Sessions.Set(Server.Sessions.Create(Handle) with { ConnectionInactivityTimeout = ofConnection, SessionInactivityTimeout = ofSession });
            _transport.Listening(true);
            clock.Refused = refused;
            await Echoed(1);
            Assert.Equal<(Exception, string?, int)>([(clock.Refusal, Handle, 0)], reports);
            Assert.DoesNotContain(ofConnection, clock.Running);
            Assert.Contains(ofSession, clock.Running);
            await Advance(ofConnection);
            Assert.Empty(_transport.Closed);
            Assert.True(Server.Sessions.Has(Handle));
            await DisposeServer();
        }
    }

    [Fact]
    public async Task An_update_a_reset_or_a_touch_whose_timer_its_clock_refuses_fails_its_caller_the_timer_before_it_running_on_and_nothing_is_reported()
    {
        var ofConnection = TimeSpan.FromSeconds(3);
        var ofSession = TimeSpan.FromSeconds(4);
        var other = TimeSpan.FromSeconds(5);
        var millisecond = TimeSpan.FromMilliseconds(1);

        (TimeSpan Refused, Action<SessionManager<string>, Session<string>> Call)[] cases =
        [
            (other, (sessions, session) =>
            {
                sessions.UpdateConnectionInactivityTimeout(session with { ConnectionInactivityTimeout = other });
            }),
            (other, (sessions, session) =>
            {
                sessions.UpdateSessionInactivityTimeout(session with { SessionInactivityTimeout = other });
            }),
            (other, (sessions, session) =>
            {
                sessions.ResetConnectionInactivityTimeout(session, other);
            }),
            (other, (sessions, session) =>
            {
                sessions.ResetSessionInactivityTimeout(session, other);
            }),
            (ofConnection, (sessions, _) =>
            {
                sessions.Touch(Handle);
            }),
        ];

        foreach (var (refused, call) in cases)
        {
            var clock = StartRefusing(Timeout.InfiniteTimeSpan);
            var reports = Reporting();
            var sessions = Server.Sessions;

            _transport.Open(Handle);

            var session = sessions.Set(sessions.Create(Handle) with { ConnectionInactivityTimeout = ofConnection, SessionInactivityTimeout = ofSession });

            await Advance(TimeSpan.FromSeconds(1));
            clock.Refused = refused;
            Assert.Same(clock.Refusal, Assert.Throws<InvalidOperationException>(() =>
            {
                call(sessions, session);
            }));

            var stored = sessions.Get(Handle);

            Assert.Equal((ofConnection, ofSession), (stored?.ConnectionInactivityTimeout, stored?.SessionInactivityTimeout));
            await Advance(TimeSpan.FromSeconds(2) - millisecond);
            Assert.Empty(_transport.Closed);
            await Advance(millisecond);
            Assert.Equal([Handle], _transport.Closed);
            await Advance(TimeSpan.FromSeconds(1) - millisecond);
            Assert.True(sessions.Has(Handle));
            await Advance(millisecond);
            Assert.False(sessions.Has(Handle));
            Assert.Empty(reports);
            await DisposeServer();
        }
    }

    // how the next send fails, once
    private enum Failing
    {
        None,
        Thrown,
        Faulted,
    }

    // a resolver that writes its call id in its connection's session, then answers
    private sealed class Writing(Server<string> server) : IRequestResolver
    {
        public ConcurrentQueue<string> Written { get; } = new();

        public Procedure Procedure { get; } = new Procedure { ServiceId = 91, ProcedureId = 2, ProcedureName = "write", ServiceRevision = 1 };

        public int? MaximumPayloadBytes
        {
            get
            {
                return null;
            }
        }

        public static Envelope RequestOf(uint callId)
        {
            return new Envelope { Header = new RequestHeader { CallId = callId, ServiceId = 91, ProcedureId = 2 }, Payload = "1"u8.ToArray() };
        }

        public Failure? Admit(AdmissionRequest request)
        {
            return null;
        }

        public Task Handle(RequestResolverProps props)
        {
            var callId = props.Header.CallId.ToString(CultureInfo.InvariantCulture);

            Written.Enqueue(callId);
            server.Sessions.UpdateData(server.Sessions.Create(props.ConnectionHandle) with { Data = callId });

            return server.Router.Respond(RouterAnswer.OfPayload(props.Payload), new AnswerTarget(props.ConnectionHandle, props.Header));
        }
    }

    // a resolver that answers, admitted as its test says
    private sealed class Admitting(Server<string> server, Func<Failure?> admission) : IRequestResolver
    {
        public Procedure Procedure { get; } = new Procedure { ServiceId = 91, ProcedureId = 3, ProcedureName = "admit", ServiceRevision = 1 };

        public int? MaximumPayloadBytes
        {
            get
            {
                return null;
            }
        }

        public static RequestHeader HeaderOf(uint callId)
        {
            return new RequestHeader { CallId = callId, ServiceId = 91, ProcedureId = 3 };
        }

        public Failure? Admit(AdmissionRequest request)
        {
            return admission();
        }

        public Task Handle(RequestResolverProps props)
        {
            return server.Router.Respond(RouterAnswer.OfPayload(props.Payload), new AnswerTarget(props.ConnectionHandle, props.Header));
        }
    }

    // a transport of one connection, which records what it sends, what it is asked to close, and
    // how often it is stopped
    private sealed class ScriptedTransport : IServerTransport
    {
        // its router paused and resumed it, which hands what it hands all the same: no test of
        // this one's reaches a bound
        public void Pause(string connectionHandle)
        {
        }

        public void Resume(string connectionHandle)
        {
        }

        public string? Type
        {
            get
            {
                return TransportTypes.WebSocket;
            }
        }

        public TimeProvider Clock { get; init; } = TimeProvider.System;

        public event Action<string>? Connection;

        public event Action<TransportMessage, string>? Message;

        public event Action<bool, string>? Close;

        public event Action<bool, string>? Listen;

        public event Action<TransportServerRefusal>? Refusal;

        public event Action<Exception, string?>? Error;

        public List<ReadOnlyMemory<byte>> Sent { get; } = [];

        // the connection each of what it sent went to, in the same order
        public List<string> SentTo { get; } = [];

        public List<string> Closed { get; } = [];

        // what it did, in order: each envelope it sent — a cancel, or other — and each close it was asked
        public List<string> Steps { get; } = [];

        public Failing Failing { get; set; }

        // what a close resolves to: false for a connection the transport no longer holds
        public bool CloseResult { get; set; } = true;

        public Exception? CloseFailure { get; set; }

        // what a close waits on before it settles, when set
        public Task? CloseHold { get; set; }

        // the connections it says it holds, when it counts them; none, for a transport that counts nothing
        public IReadOnlySet<string>? Counted { get; set; }

        // what runs as its gauges are read, under its server's lock
        public Action? Gauging { get; set; }

        public int Shutdowns { get; private set; }

        // the handlers on its four events
        public int Subscribers
        {
            get
            {
                return (Connection?.GetInvocationList().Length ?? 0)
                    + (Message?.GetInvocationList().Length ?? 0)
                    + (Close?.GetInvocationList().Length ?? 0)
                    + (Listen?.GetInvocationList().Length ?? 0);
            }
        }

        public void Open(string connectionHandle)
        {
            Connection?.Invoke(connectionHandle);
        }

        // a listen held on the connection, as an HTTP transport tells it, or its end
        public void Listening(bool isHeld, string connectionHandle = Handle)
        {
            Listen?.Invoke(isHeld, connectionHandle);
        }

        // what a listener of its events threw, as a transport reports it
        public void Report(Exception reason, string connectionHandle)
        {
            Error?.Invoke(reason, connectionHandle);
        }

        // a request it refused of its own, as a transport tells it
        public void Refuse(TransportServerRefusal refusal)
        {
            Refusal?.Invoke(refusal);
        }

        public void Deliver(byte[] bytes, string connectionHandle = Handle)
        {
            Message?.Invoke(new TransportMessage(bytes, false), connectionHandle);
        }

        public void CloseFromPeer(string connectionHandle)
        {
            Close?.Invoke(false, connectionHandle);
        }

        public Envelope Read(int index)
        {
            return EnvelopeCodec.ReadEnvelope(Sent[index].Span, new EnvelopeReadOptions { Side = RouterSide.Client })!;
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            var bytes = message.Bytes;

            var failing = Failing;

            Failing = Failing.None;

            if (failing == Failing.None)
            {
                SentTo.Add(connectionHandle);
            }

            return failing switch
            {
                Failing.Thrown => throw new IOException("the transport refused it at once"),
                Failing.Faulted => Task.FromException(new IOException("the transport could not send it")),
                _ => Record(bytes.ToArray()),
            };
        }

        private Task Record(byte[] bytes)
        {
            Sent.Add(bytes);
            Steps.Add(EnvelopeCodec.ReadEnvelope(bytes, new EnvelopeReadOptions { Side = RouterSide.Client })?.Header is CancelHeader ? "cancel" : "other");

            return Task.CompletedTask;
        }

        public async Task<bool> CloseConnection(string connectionHandle)
        {
            Closed.Add(connectionHandle);
            Steps.Add("close");

            if (CloseHold is { } hold)
            {
                await hold;
            }

            if (CloseFailure is { } failure)
            {
                throw failure;
            }

            return CloseResult;
        }

        public Task Shutdown()
        {
            Shutdowns += 1;

            return Task.CompletedTask;
        }

        public Gauges? Gauges()
        {
            Gauging?.Invoke();

            return Counted is { } counted ? Bead.Gauges.Of(new Dictionary<string, long> { ["connections"] = counted.Count }, counted) : null;
        }
    }

    // a transport that counts nothing: the server's own connections stand for its
    private sealed class Uncounted : IServerTransport
    {
        // its router paused and resumed it, which hands what it hands all the same: no test of
        // this one's reaches a bound
        public void Pause(string connectionHandle)
        {
        }

        public void Resume(string connectionHandle)
        {
        }

        public string? Type
        {
            get
            {
                return TransportTypes.WebSocket;
            }
        }

        public TimeProvider Clock { get; init; } = TimeProvider.System;

        public event Action<string>? Connection
        {
            add
            {
            }

            remove
            {
            }
        }

        public event Action<TransportMessage, string>? Message
        {
            add
            {
            }

            remove
            {
            }
        }

        public event Action<bool, string>? Close
        {
            add
            {
            }

            remove
            {
            }
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            var bytes = message.Bytes;

            return Task.CompletedTask;
        }

        public Task<bool> CloseConnection(string connectionHandle)
        {
            return Task.FromResult(false);
        }

        public Task Shutdown()
        {
            return Task.CompletedTask;
        }
    }
}
