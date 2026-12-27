using System.Collections.Concurrent;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary>
/// The core's in-memory broker (spec 15.24): every capability but a publisher's identity, each
/// message handed on once, later, in its publisher's order; and, as a test asks, copied, held,
/// dropped, handed to another member, its queues bounded and its links lost.
/// </summary>
public sealed class MemoryBrokerTests
{
    private static readonly IReadOnlyList<string> Topic = ["bead", "s", "interop"];

    // a linked adapter of the broker and what reached it, its acknowledgement given as it comes
    private static async Task<(MemoryBrokerAdapter Adapter, ConcurrentQueue<string> Heard)> LinkedOf((MemoryBroker Broker, string Id) linked)
    {
        var adapter = linked.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = linked.Id });
        var heard = new ConcurrentQueue<string>();

        adapter.Message += (message) =>
        {
            heard.Enqueue($"{(message.IsRetained ? "retained " : "")}{Convert.ToHexString(message.Payload.Span)}");
            message.Settle();
        };
        await adapter.Start();

        return (adapter, heard);
    }

    private static BrokerPublication PublicationOf(byte payload)
    {
        return new BrokerPublication { Topic = Topic, Payload = (byte[])[payload] };
    }

    [Fact]
    public async Task Hands_each_message_on_once_in_a_later_turn_in_the_order_its_publisher_published_to_that_topic_spec_15_24()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var (publisher, _) = await LinkedOf((broker, "ada"));
        var (subscriber, heard) = await LinkedOf((broker, "bob"));
        var counted = new List<int>();
        var payload = new byte[] { 1 };

        await subscriber.Subscribe(Topic);
        await broker.Turn(() =>
        {
            _ = publisher.Publish(new BrokerPublication { Topic = Topic, Payload = payload });

            // * copied as it is published: the publisher's buffer stays its own
            payload[0] = 9;
            _ = publisher.Publish(PublicationOf(2));
            _ = publisher.Publish(PublicationOf(3));

            // never within the turn it was published in
            counted.Add(heard.Count);
        });
        await scheduler.WhenIdle();

        Assert.Equal([0], counted);
        Assert.Equal(["01", "02", "03"], heard);
        Assert.Equal(0, subscriber.Unsettled);

        // what no subscription takes is refused so, and a topic is matched whole
        Assert.Equal(BrokerPublished.NoSubscriber, await publisher.Publish(PublicationOf(4) with { Topic = ["bead", "s", "other"] }));
        Assert.Equal(BrokerPublished.Taken, await publisher.Publish(PublicationOf(5)));
        await scheduler.WhenIdle();
        Assert.Equal(["01", "02", "03", "05"], heard);
    }

    // spec 15.24
    [Fact]
    public async Task Hands_on_what_it_queued_to_a_subscription_before_it_lets_it_go_then_routes_it_nothing_spec_15_24()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var (publisher, _) = await LinkedOf((broker, "ada"));
        var subscriber = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" });
        var heard = new ConcurrentQueue<string>();
        var publishing = new List<Task<BrokerPublished>>();
        Task? letting = null;

        // * each message with whether its unsubscription had settled as it came, read within the
        // broker's turn that hands it on
        subscriber.Message += (message) =>
        {
            heard.Enqueue($"{Convert.ToHexString(message.Payload.Span)} {(letting is { IsCompleted: true } ? "let go" : "held")}");
            message.Settle();
        };
        await subscriber.Start();
        await subscriber.Subscribe(Topic);

        // * each queued before the unsubscription is made, none handed on yet: the unsubscription
        // settles once each was
        await broker.Turn(() =>
        {
            publishing.Add(publisher.Publish(PublicationOf(1)));
            publishing.Add(publisher.Publish(PublicationOf(2)));
            publishing.Add(publisher.Publish(PublicationOf(3)));
            letting = subscriber.Unsubscribe(Topic);
        });
        Assert.All(await Task.WhenAll(publishing), (published) =>
        {
            Assert.Equal(BrokerPublished.Taken, published);
        });
        await letting!.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
        Assert.Equal(["01 held", "02 held", "03 held"], heard);

        // and from then on, it is routed nothing
        Assert.Equal(BrokerPublished.NoSubscriber, await publisher.Publish(PublicationOf(4)));
        await scheduler.WhenIdle();
        Assert.Equal(3, heard.Count);

        // * one let go with nothing queued settles as its turn runs
        await subscriber.Subscribe(Topic);
        await subscriber.Unsubscribe(Topic).WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
        Assert.Equal(3, heard.Count);
    }

    // spec 15.24; decision 0045: one queue of turns, a publish made within the broker's turn at its
    // tail, behind the one its publisher queued from another thread while that turn ran
    [Fact]
    public async Task A_publish_a_listener_makes_within_the_broker_s_turn_comes_behind_one_its_publisher_made_before_it()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        IReadOnlyList<string> inbox = ["bead", "i", "ada"];
        using var entered = new ManualResetEventSlim();
        using var released = new ManualResetEventSlim();
        var publisher = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });

        // what the publisher's application does as it hears "go" within the broker's turn: it says
        // so, waits until its own publish made from another thread is queued, then publishes again,
        // still within that turn
        publisher.Message += (message) =>
        {
            message.Settle();

            if (message.Payload.Span[0] != 0x60)
            {
                return;
            }

            entered.Set();
            _ = released.Wait(TimeSpan.FromSeconds(10), TestContext.Current.CancellationToken);
            _ = publisher.Publish(PublicationOf(2));
        };
        await publisher.Start();
        await publisher.Subscribe(inbox);

        var (subscriber, heard) = await LinkedOf((broker, "bob"));
        var (other, _) = await LinkedOf((broker, "cid"));

        await subscriber.Subscribe(Topic);

        // its "go" reaches the publisher's application within a turn of the broker's
        _ = other.Publish(new BrokerPublication { Topic = inbox, Payload = (byte[])[0x60] });
        Assert.True(entered.Wait(TimeSpan.FromSeconds(10), TestContext.Current.CancellationToken));

        // * meanwhile, from this thread, the publisher publishes: queued while that turn runs
        _ = publisher.Publish(PublicationOf(1));
        released.Set();

        for (var round = 0; round < 3; round += 1)
        {
            await scheduler.WhenIdle();
        }

        // in the order its publisher published, the one made within the turn behind
        Assert.Equal(["01", "02"], heard);
    }

    [Fact]
    public async Task Hands_a_group_message_to_one_member_in_turn_and_again_to_another_when_a_test_asks_spec_15_24()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var (publisher, _) = await LinkedOf((broker, "ada"));
        var (first, firstHeard) = await LinkedOf((broker, "bob"));
        var (second, secondHeard) = await LinkedOf((broker, "cid"));
        var (alone, aloneHeard) = await LinkedOf((broker, "dee"));
        var group = new BrokerSubscription { Group = "interop" };

        await first.Subscribe(Topic, group);
        await second.Subscribe(Topic, group);
        await alone.Subscribe(Topic);

        foreach (var payload in new byte[] { 1, 2, 3, 4 })
        {
            await publisher.Publish(PublicationOf(payload));
        }

        await scheduler.WhenIdle();

        // * one member in turn; one held alone takes every one
        Assert.Equal(["01", "03"], firstHeard);
        Assert.Equal(["02", "04"], secondHeard);
        Assert.Equal(["01", "02", "03", "04"], aloneHeard);

        // again to another member, as a broker whose member's session ended unacknowledged does
        broker.Fault(MemoryBrokerFault.Redeliver, new MemoryBrokerFaultOptions { Topic = Topic });
        await publisher.Publish(PublicationOf(5));
        await scheduler.WhenIdle();
        Assert.Equal(["01", "03", "05"], firstHeard);
        Assert.Equal(["02", "04", "05"], secondHeard);
        Assert.Equal(["01", "02", "03", "04", "05"], aloneHeard);

        // a group needs its adapter to offer one
        var plain = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "plain", Capabilities = BrokerCapabilities.None });

        await plain.Start();
        await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return plain.Subscribe(Topic, group);
        });
    }

    [Fact]
    public async Task Copies_reorders_and_drops_a_message_as_a_test_asks_drops_past_a_subscriber_s_queue_bound_and_publishes_a_will_as_a_link_is_lost_spec_15_24()
    {
        var scheduler = new SerialScheduler();
        var clock = new FakeTimeProvider();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Clock = clock, MaximumQueuedMessages = 2, Scheduler = scheduler });
        var (publisher, _) = await LinkedOf((broker, "ada"));
        var (subscriber, heard) = await LinkedOf((broker, "bob"));

        await subscriber.Subscribe(Topic);

        // copied, held behind the next, dropped: each fault befalls one message, in turn
        broker.Fault(MemoryBrokerFault.Copy);
        broker.Fault(MemoryBrokerFault.Hold);
        broker.Fault(MemoryBrokerFault.Drop);

        foreach (var payload in new byte[] { 1, 2, 3, 4, 5 })
        {
            await publisher.Publish(PublicationOf(payload) with { ExpiresAfter = TimeSpan.FromMinutes(1) });
            await scheduler.WhenIdle();
        }

        Assert.Equal(["01", "01", "04", "02", "05"], heard);
        heard.Clear();

        // past a subscriber's queue bound, the one published is dropped
        await broker.Turn(() =>
        {
            _ = publisher.Publish(PublicationOf(6));
            _ = publisher.Publish(PublicationOf(7));
            _ = publisher.Publish(PublicationOf(8));
        });
        await scheduler.WhenIdle();
        Assert.Equal(["06", "07"], heard);
        heard.Clear();

        // retained, as a test asks; and a message whose life passed before it was handed on, deleted:
        // routed in its turn, its life past in the turn queued behind it, ahead of the one that
        // hands it on
        // ! both queued from one turn: queued from here, the first could run before the second is
        await publisher.PublishRetained(PublicationOf(9));

        var expiring = await scheduler.Run(() =>
        {
            var publishing = publisher.Publish(PublicationOf(10) with { ExpiresAfter = TimeSpan.FromSeconds(1) });

            _ = broker.Turn(() =>
            {
                clock.Advance(TimeSpan.FromSeconds(2));
            });

            return Task.FromResult(publishing);
        });

        Assert.Equal(BrokerPublished.Taken, await expiring);
        await scheduler.WhenIdle();
        Assert.Equal(["retained 09"], heard);
        heard.Clear();

        // a will, published as a link is lost, never at a stop; its loss told
        IReadOnlyList<string> departure = ["bead", "d", "cid"];
        var (lost, _) = await LinkedOf((broker, "cid-link"));
        var downs = 0;
        var will = new BrokerStart { Will = new BrokerPublication { Topic = departure, Payload = (byte[])[0xA] } };
        var leaving = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "cid" });

        leaving.Down += (_) =>
        {
            Interlocked.Increment(ref downs);
        };
        await subscriber.Subscribe(departure);
        await leaving.Start(will);
        await leaving.Stop();
        await scheduler.WhenIdle();
        Assert.Empty(heard);

        await leaving.Start(will);
        leaving.Lose();
        await scheduler.WhenIdle();
        Assert.Equal(["0A"], heard);
        Assert.Equal((1, false), (downs, leaving.IsLinked));
        Assert.True(lost.IsLinked);
    }

    [Fact]
    public async Task Takes_a_link_over_as_a_test_asks_as_a_second_link_of_its_id_would_its_subscriptions_dropped_its_will_published_its_down_told_taken_over_spec_15_24()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var (ada, heard) = await LinkedOf((broker, "ada"));
        var bob = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" });
        IReadOnlyList<string> departure = ["bead", "d", "bob"];
        IReadOnlyList<string> inbox = ["bead", "i", "bob"];
        var downs = new ConcurrentQueue<bool>();

        bob.Down += (down) =>
        {
            downs.Enqueue(down.IsTakenOver);
        };
        await ada.Subscribe(departure);
        await bob.Start(new BrokerStart { Will = new BrokerPublication { Topic = departure, Payload = (byte[])[0xA] } });
        await bob.Subscribe(inbox);
        bob.TakeOver();
        await scheduler.WhenIdle();

        Assert.False(bob.IsLinked);
        Assert.Equal([true], downs);
        Assert.Equal(["0A"], heard);

        // * no link of its id holds its inbox now
        Assert.Equal(BrokerPublished.NoSubscriber, await ada.Publish(new BrokerPublication { Topic = inbox, Payload = (byte[])[1] }));

        // a loss tells its down otherwise, and a takeover of a link not up does nothing
        await bob.Start();
        bob.Lose();
        bob.TakeOver();
        await scheduler.WhenIdle();
        Assert.Equal([true, false], downs);
    }

    [Fact]
    public async Task Tells_a_down_in_memory_to_each_listener_though_one_throws_spec_15_24()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var ada = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var downs = new ConcurrentQueue<bool>();

        ada.Down += (_) =>
        {
            throw new InvalidOperationException("a listener that throws");
        };
        ada.Down += (down) =>
        {
            downs.Enqueue(down.IsTakenOver);
        };
        await ada.Start();
        ada.Lose();
        await scheduler.WhenIdle();

        Assert.Equal([false], downs);
    }

    [Fact]
    public async Task Refuses_a_second_adapter_of_one_id_and_a_will_asked_of_an_adapter_that_takes_none()
    {
        var broker = new MemoryBroker();
        var plain = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada", Capabilities = BrokerCapabilities.None });

        Assert.Equal("an adapter of this broker is ada already (Parameter 'options')", Assert.Throws<ArgumentException>(() =>
        {
            return broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        }).Message);
        Assert.Equal("the adapter of ada takes no will (Parameter 'start')", (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return plain.Start(new BrokerStart { Will = new BrokerPublication { Topic = ["bead", "d", "ada"], Payload = "gone"u8.ToArray() } });
        })).Message);
        Assert.False(plain.IsLinked);
    }

    [Fact]
    public async Task Refuses_a_publication_given_up_on_before_it_goes()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var (publisher, _) = await LinkedOf((broker, "ada"));
        var (subscriber, heard) = await LinkedOf((broker, "bob"));

        await subscriber.Subscribe(Topic);
        Assert.Equal("the publication was given up on", (await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return publisher.Publish(PublicationOf(1) with { CancellationToken = new CancellationToken(true) });
        })).Message);
        await scheduler.WhenIdle();
        Assert.Empty(heard);
    }

    [Fact]
    public void Refuses_a_maximumMessageBytes_or_a_maximumQueuedMessages_of_0_in_its_bound_s_words()
    {
        Assert.Equal("MaximumMessageBytes is a whole number above 0, not 0 (Parameter 'MaximumMessageBytes')", Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return new MemoryBroker(new MemoryBrokerOptions { MaximumMessageBytes = 0 });
        }).Message);
        Assert.Equal("MaximumQueuedMessages is a whole number above 0, not 0 (Parameter 'MaximumQueuedMessages')", Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return new MemoryBroker(new MemoryBrokerOptions { MaximumQueuedMessages = 0 });
        }).Message);
    }

    [Fact]
    public async Task Writes_1_byte_for_a_maximumMessageBytes_of_1()
    {
        var broker = new MemoryBroker(new MemoryBrokerOptions { MaximumMessageBytes = 1, Scheduler = new SerialScheduler() });
        var (bob, _) = await LinkedOf((broker, "bob"));

        Assert.Equal("a payload of 2 bytes, past the broker's maximumMessageBytes, 1 byte", (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return bob.Publish(new BrokerPublication { Topic = Topic, Payload = "xy"u8.ToArray() });
        })).Message);
    }

    [Fact]
    public async Task Refuses_a_start_of_a_link_up_already_and_a_publication_past_maximumMessageBytes_or_of_a_link_not_up_drops_what_a_link_lost_held_and_a_loss_of_a_link_not_up_does_nothing()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { MaximumMessageBytes = 4, Scheduler = scheduler });
        var ada = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var heard = new ConcurrentQueue<string>();
        var downs = 0;
        IReadOnlyList<string> inbox = ["bead", "i", "ada"];

        ada.Down += (_) =>
        {
            Interlocked.Increment(ref downs);
        };
        ada.Message += (message) =>
        {
            heard.Enqueue(Convert.ToHexString(message.Payload.Span));
            message.Settle();
        };

        // a link never up is lost of nothing: no down told
        ada.Lose();
        await scheduler.WhenIdle();
        Assert.Equal(0, downs);

        await ada.Start();
        await ada.Subscribe(inbox);

        var (bob, _) = await LinkedOf((broker, "bob"));

        Assert.Equal("the link of ada is up already", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return ada.Start();
        })).Message);
        Assert.Equal("a payload of 5 bytes, past the broker's maximumMessageBytes, 4 bytes", (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return bob.Publish(new BrokerPublication { Topic = inbox, Payload = "fives"u8.ToArray() });
        })).Message);

        // * published, then its subscriber's link lost, both queued from one turn: what it held goes
        // with it
        var published = await scheduler.Run(() =>
        {
            var publishing = bob.Publish(new BrokerPublication { Topic = inbox, Payload = "lost"u8.ToArray() });

            ada.Lose();

            return Task.FromResult(publishing);
        });

        await scheduler.WhenIdle();
        Assert.Equal((BrokerPublished.Taken, 0, 1), (await published, heard.Count, downs));
        Assert.Equal("the link of ada is not up", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return ada.Publish(PublicationOf(1));
        })).Message);

        // an adapter no listener hears: handed a message, then lost, telling no one
        var cid = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "cid" });

        await cid.Start();
        await cid.Subscribe(["bead", "i", "cid"]);
        await bob.Publish(new BrokerPublication { Topic = ["bead", "i", "cid"], Payload = (byte[])[1] });
        await scheduler.WhenIdle();
        cid.Lose();
        await scheduler.WhenIdle();
        Assert.False(cid.IsLinked);
    }

    [Fact]
    public async Task Refuses_as_it_is_asked_and_never_hands_on_a_publication_or_a_subscription_to_a_topic_that_is_not_of_tokens()
    {
        var broker = new MemoryBroker();
        var ada = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var bob = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" });
        var heard = new ConcurrentQueue<(string Topic, string Text)>();

        // * a topic of tokens that one segment holding a `/` would stand for, were it taken
        IReadOnlyList<string> split = ["bead", "i", "a", "b"];
        IReadOnlyList<string> joined = ["bead", "i", "a/b"];

        ada.Message += (message) =>
        {
            heard.Enqueue((string.Join('/', message.Topic), System.Text.Encoding.UTF8.GetString(message.Payload.Span)));
            message.Settle();
        };

        // * refused as it is asked, its link not up: failed already, no word of its topic
        var idle = bob.Publish(new BrokerPublication { Topic = joined, Payload = "idle"u8.ToArray() });

        Assert.True(idle.IsFaulted);
        Assert.Equal("a publication to a topic that is not of tokens", (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return idle;
        })).Message);

        await ada.Start();
        await bob.Start();

        // * a subscription refused holds nothing: a publication to the topic it stands for finds none
        foreach (var topic in new[] { joined, ["bead", "i", "+"] })
        {
            var subscribing = ada.Subscribe(topic);

            Assert.True(subscribing.IsFaulted);
            Assert.Equal("a subscription to a topic that is not of tokens", (await Assert.ThrowsAsync<ArgumentException>(() =>
            {
                return subscribing;
            })).Message);
        }

        Assert.Equal(BrokerPublished.NoSubscriber, await bob.Publish(new BrokerPublication { Topic = split, Payload = "none"u8.ToArray() }));

        // * a publication refused goes nowhere: the subscriber's first message is the one after it
        await ada.Subscribe(split);

        foreach (var topic in new[] { joined, ["bead", "i", ""] })
        {
            Assert.Equal("a publication to a topic that is not of tokens", (await Assert.ThrowsAsync<ArgumentException>(() =>
            {
                return bob.Publish(new BrokerPublication { Topic = topic, Payload = "lost"u8.ToArray() });
            })).Message);
        }

        Assert.Equal(BrokerPublished.Taken, await bob.Publish(new BrokerPublication { Topic = split, Payload = "kept"u8.ToArray() }));
        await BrokerPair.Until(
            () =>
            {
                return !heard.IsEmpty;
            },
            "its first message");
        await broker.Scheduler.WhenIdle();

        Assert.Equal([("bead/i/a/b", "kept")], heard);
    }
}
