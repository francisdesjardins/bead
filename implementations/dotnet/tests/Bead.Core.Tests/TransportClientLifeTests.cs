namespace Bead.Tests;

/// <summary>
/// <see cref="TransportClientLife"/>: the guards of a reconnect, as the TypeScript side's
/// <c>createTransportClient</c> keeps them, before any transport fills them.
/// </summary>
public sealed class TransportClientLifeTests
{
    [Fact]
    public async Task Refuses_a_reconnect_once_disposed_then_under_way_then_never_connected_then_while_it_connects_or_closes()
    {
        var life = new TransportClientLife();
        var target = new object();

        // what a reconnect is refused with, as a transport calls its guards; null, let through
        async Task<string?> RefusalOf((ReadyState ReadyState, object? Last) client)
        {
            var refused = await Record.ExceptionAsync(() =>
            {
                return life.Reconnect(null, (_) =>
                {
                    TransportClientLife.AssertReconnects(client.ReadyState, client.Last);

                    return Task.CompletedTask;
                });
            });

            return refused?.Message;
        }

        Assert.Equal("the transport client is already reconnecting", await RefusalOf((ReadyState.Reconnecting, null)));
        Assert.Equal("the transport client was never connected", await RefusalOf((ReadyState.Connecting, null)));
        Assert.Equal("the transport client cannot reconnect while connecting", await RefusalOf((ReadyState.Connecting, target)));
        Assert.Equal("the transport client cannot reconnect while closing", await RefusalOf((ReadyState.Closing, target)));
        Assert.Null(await RefusalOf((ReadyState.Open, target)));
        Assert.Null(await RefusalOf((ReadyState.Closed, target)));

        await life.Dispose(() =>
        {
            return Task.CompletedTask;
        });

        // * its dispose first
        Assert.Equal("the transport client is disposed", await RefusalOf((ReadyState.Reconnecting, null)));
    }
}
