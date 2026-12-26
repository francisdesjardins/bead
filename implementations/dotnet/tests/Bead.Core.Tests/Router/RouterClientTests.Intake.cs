namespace Bead.Tests;

/// <summary>
/// <see cref="RouterClient"/>'s intake (spec 15.12, decision 0046): what its transport handed it
/// that no turn took yet, its transport paused whole once a bound is reached and resumed once both
/// counts are at half; the router held behind by a job of the test's own on its scheduler.
/// </summary>
public sealed partial class RouterClientTests
{
    [Fact]
    public async Task Disposing_a_client_router_resumes_its_paused_transport_and_never_pauses_it_again()
    {
        using var scripted = new ScriptedRouter(new RouterClientOptions { Intake = new IntakeLimits { MaximumUntakenEnvelopes = 2 } });
        using var released = new ManualResetEventSlim(false);
        var disposing = Task.CompletedTask;

        scripted.Router.Core.Loop.Post(() =>
        {
            released.Wait(Patience, Cancelled);
        });
        try
        {
            foreach (var callId in new uint[] { 2, 4 })
            {
                scripted.Transport.Deliver(new Envelope { Header = new CancelHeader { CallId = callId } });
            }

            Assert.True(scripted.Transport.Hold.IsPaused);
            disposing = scripted.Router.DisposeAsync().AsTask();
            scripted.Transport.Deliver(new Envelope { Header = new CancelHeader { CallId = 6 } });
        }
        finally
        {
            released.Set();
        }

        await disposing.WaitAsync(Patience, Cancelled);
        await scripted.Settle();
        Assert.False(scripted.Transport.Hold.IsPaused);
        Assert.Equal([true, false], scripted.Transport.Pauses);
        Assert.Equal(0, scripted.Transport.Hold.Count);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_client_disposed_as_its_router_pauses_its_transport_opens_no_call_for_the_message_taken_behind(bool isText)
    {
        using var scripted = new ScriptedRouter(new RouterClientOptions { Intake = new IntakeLimits { MaximumUntakenEnvelopes = 1 } });
        var ran = 0;
        Task? disposed = null;

        scripted.Router.RegisterResolver(new ScriptedResolver(Service, (_) =>
        {
            ran += 1;

            return Task.Delay(Timeout.Infinite, Cancelled);
        }));

        // ! one dispose alone: a second, made to wait, would let go again of what the first left
        scripted.Transport.Pausing = () =>
        {
            disposed ??= scripted.Router.DisposeAsync().AsTask();
        };

        if (isText)
        {
            scripted.Transport.DeliverText("hello"u8.ToArray());
        }
        else
        {
            scripted.Transport.Deliver(new Envelope { Header = RequestHeaderOf(2), Payload = new byte[] { 1 } });
        }

        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(disposed)));
        await scripted.Settle();

        var gauges = await scripted.Router.Core.Loop.Run(() =>
        {
            return Task.FromResult(scripted.Router.Core.Gauges());
        });

        Assert.Equal((0, 0, 0), (gauges.Counts["answeringCalls"], gauges.Counts["outlivingResolvers"], ran));
        Assert.Empty(scripted.Errors);
    }

    [Fact]
    public async Task What_a_transport_throws_as_a_client_s_dispose_resumes_it_is_told_on_error_the_dispose_settling()
    {
        using var scripted = new ScriptedRouter(new RouterClientOptions { Intake = new IntakeLimits { MaximumUntakenEnvelopes = 1 } });
        Task? disposed = null;

        scripted.Transport.Pausing = () =>
        {
            disposed ??= scripted.Router.DisposeAsync().AsTask();
        };
        scripted.Transport.Resuming = () =>
        {
            throw new InvalidOperationException("no resume");
        };
        scripted.Transport.Deliver(new Envelope { Header = new CancelHeader { CallId = 2 } });

        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(disposed)));
        await scripted.Settle();
        Assert.Equal("no resume", Assert.Single(scripted.Errors).Message);
    }

    [Fact]
    public async Task What_a_transport_throws_as_it_is_paused_is_told_on_error_though_its_client_is_disposed_meanwhile()
    {
        using var scripted = new ScriptedRouter(new RouterClientOptions { Intake = new IntakeLimits { MaximumUntakenEnvelopes = 1 } });
        Task? disposed = null;

        scripted.Transport.Pausing = () =>
        {
            disposed ??= scripted.Router.DisposeAsync().AsTask();

            throw new InvalidOperationException("no pause");
        };
        scripted.Transport.Deliver(new Envelope { Header = RequestHeaderOf(2), Payload = new byte[] { 1 } });

        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(disposed)));
        await scripted.Settle();
        Assert.Equal("no pause", Assert.Single(scripted.Errors).Message);
    }

    // spec 15.12.17, 15.12.18
    [Fact]
    public async Task A_client_pauses_its_transport_while_what_its_server_sent_is_untaken_past_a_bound()
    {
        using var scripted = new ScriptedRouter(new RouterClientOptions { Intake = new IntakeLimits { MaximumUntakenEnvelopes = 2 } });
        var transport = scripted.Transport;
        var taken = new List<string>();

        scripted.Router.Debug += (direction, traced) =>
        {
            if (direction == DebugDirection.Rx)
            {
                taken.Add($"{traced.Header.CallId}{(transport.Hold.IsPaused ? " paused" : "")}");
            }
        };

        // * the router held behind by a job that waits until the test lets it go
        using (var released = new ManualResetEventSlim(false))
        {
            scripted.Router.Core.Loop.Post(() =>
            {
                released.Wait(Patience, Cancelled);
            });

            foreach (var callId in new uint[] { 2, 4, 6 })
            {
                transport.Deliver(new Envelope { Header = new CancelHeader { CallId = callId } });
            }

            // paused at the second, the third held
            Assert.Equal((true, 1, 0), (transport.Hold.IsPaused, transport.Hold.Count, taken.Count));

            released.Set();
            await scripted.Settle();
        }

        // resumed once its turns took it down to half, what it held handed on behind the rest
        Assert.Equal(["2 paused", "4", "6"], taken);
        Assert.Equal([true, false], transport.Pauses);
        Assert.False(transport.Hold.IsPaused);
    }
}
