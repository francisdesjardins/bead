namespace Bead.Tests;

/// <summary>State and accounting of envelopes held at one end of an in-memory broker connection.</summary>
public sealed class BrokerConnectionTests
{
    [Fact]
    public async Task A_closed_broker_connection_discards_its_held_envelopes_and_releases_its_owner_once()
    {
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
        var owner = new Owner();
        var message = new TransportMessage(new byte[] { 1, 2, 3 }, false);

        await participant.Scheduler.Run(() =>
        {
            var connection = new BrokerConnection(participant, new BrokerConnectionSetup
            {
                Owner = owner,
                Opener = 1,
                Acceptor = 2,
                PeerId = "bob",
                PeerIncarnation = 1,
                PeerBound = 4096,
                IsPeerSecure = true,
                Sent = 1,
                Awaited = 1,
                MaximumUnsentBytes = 4096,
                IsHalfOpen = false,
            });

            connection.Pause();
            connection.Hand(message);
            Assert.Equal(3, connection.HeldEnvelopeBytes);

            connection.Drop();
            Assert.Equal(0, connection.HeldEnvelopeBytes);
            Assert.Equal(BrokerConnectionState.Closed, connection.State);

            connection.Hand(message);
            connection.Send(message);
            connection.Take(new BrokerParcel { Kind = BrokerParcelKinds.Ping, Sequence = 1 });
            Assert.Null(connection.Close((BrokerParcelCodes.NormalClosure, true)));
            connection.Reset();
            connection.Drop();
            connection.Resume();
            Assert.Equal(0, connection.HeldEnvelopeBytes);
            Assert.Equal(0, connection.UnsentBytes);
            return Task.CompletedTask;
        });

        Assert.False(Assert.Single(owner.Ends).IsClean);
        Assert.Empty(owner.Messages);
    }

    private sealed class Owner : IBrokerConnectionOwner
    {
        public List<BrokerConnectionEnd> Ends { get; } = [];
        public List<TransportMessage> Messages { get; } = [];

        public bool IsOpener
        {
            get
            {
                return true;
            }
        }

        public void Opened(BrokerConnection connection)
        {
        }

        public void Delivered(BrokerConnection connection, TransportMessage message)
        {
            Messages.Add(message);
        }

        public bool Ended(BrokerConnection connection, BrokerConnectionEnd end)
        {
            Ends.Add(end);

            return false;
        }

        public bool Reported(BrokerConnection connection, Exception reason)
        {
            return false;
        }
    }
}
