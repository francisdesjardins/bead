using Bead.Tests;

namespace Bead.Transport.WebSockets.Tests;

public sealed class WebSocketHeartbeatTests
{
    private static readonly TimeSpan Span = TimeSpan.FromMilliseconds(100);

    [Fact]
    public async Task Waits_for_a_ping_s_echo_from_the_last_read_of_a_message_and_from_no_other_read()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var heard = new List<string>();
        var heartbeat = new WebSocketHeartbeat(Span, new WebSocketHeartbeat.Hooks
        {
            Clock = clock,
            IsOpen = () => { return true; },
            Ping = (_) => { heard.Add("ping"); },
            Drop = () => { heard.Add("drop"); },
        });
        try
        {
            await clock.Advance(Span);
            await clock.Advance(TimeSpan.FromMilliseconds(90));
            heartbeat.Heard(true);
            await clock.Advance(TimeSpan.FromMilliseconds(90));
            Assert.Equal(["ping"], heard);
            heartbeat.Heard(false);
            await clock.Advance(TimeSpan.FromMilliseconds(10));
            Assert.Equal(["ping", "drop"], heard);
        }
        finally
        {
            heartbeat.Stop();
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Beats_no_more_once_its_connection_is_no_longer_open(bool isPingOut)
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var heard = new List<string>();
        var open = true;
        var heartbeat = new WebSocketHeartbeat(Span, new WebSocketHeartbeat.Hooks
        {
            Clock = clock,
            IsOpen = () => { return open; },
            Ping = (_) => { heard.Add("ping"); },
            Drop = () => { heard.Add("drop"); },
        });
        try
        {
            if (isPingOut)
            {
                await clock.Advance(Span);
            }

            open = false;
            await clock.Advance(Span * 3);
            Assert.Equal(isPingOut ? ["ping"] : [], heard);
        }
        finally
        {
            heartbeat.Stop();
        }
    }
}
