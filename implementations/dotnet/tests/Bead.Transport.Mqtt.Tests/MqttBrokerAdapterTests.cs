using System.Buffers;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using Bead.Tests;
using MQTTnet;
using MQTTnet.Adapter;
using MQTTnet.Diagnostics.PacketInspection;
using MQTTnet.Exceptions;
using MQTTnet.Formatter;
using MQTTnet.Formatter.V5;
using MQTTnet.Packets;
using MQTTnet.Protocol;

namespace Bead.Transport.Mqtt.Tests;

/// <summary>
/// The adapter over MQTTnet against a scripted MQTT 5 peer, <see cref="MqttScript"/>, which writes
/// each CONNACK, SUBACK and PUBACK itself, so that every packet the adapter sends is read as it goes;
/// and, where <c>BEAD_MQTT_URL</c> names a Mosquitto (<c>node tools/mqtt-broker.mjs run -- dotnet
/// test</c>), a link over its WebSocket. The TypeScript side's <c>mqtt-broker-adapter.test.ts</c>
/// plays the same sentences.
/// </summary>
[Collection(MqttFixture.Collection)]
public sealed class MqttBrokerAdapterTests : IAsyncLifetime
{
    [Fact]
    public async Task Names_the_brokers_OPEN_refusal_when_a_PUBACK_of_0x87_comes_before_its_DISCONNECT_spec_15_21_15_28()
    {
        for (var attempt = 0; attempt < 12; attempt++)
        {
            await using var participant = new BrokerParticipant(AdapterOf(), new BrokerParticipantOptions { Reconnects = false });
            var started = participant.Start();
            var link = await _script.Link();
            await link.Send(ScriptedLink.ConnAck());
            await SubAckOf((link, 1));
            await started.WaitAsync(Patience, Cancelled);

            var opening = participant.Client().Connect(new BrokerTransportClientConnectOptions
            {
                Server = "peer",
                Timeout = Patience,
            });
            var open = await link.Next<MqttPublishPacket>();
            Assert.Equal("bead/s/peer", open.Topic);

            await link.Write([
                0x40, 0x04, .. IdentifierOf(open.PacketIdentifier), 0x87, 0x00,
                0xE0, 0x02, 0x87, 0x00,
            ]);
            link.EndWriting();

            var error = await Assert.ThrowsAsync<ConnectException>(() =>
            {
                return opening.WaitAsync(Patience, Cancelled);
            });
            Assert.Contains("its broker refused an OPEN", error.Message, StringComparison.Ordinal);
            Assert.Contains("PUBACK 0x87", error.Message, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task Stops_an_MQTT_link_after_its_CONNACK_is_read_while_its_library_still_connects_its_DISCONNECT_sent()
    {
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                ClientOf = (client) =>
                {
                    return new HeldConnectedClient(client) { Connecting = released.Task };
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        var link = await _script.Link();
        await link.Send(ScriptedLink.ConnAck());

        try
        {
            await Until(() => { return adapter.IsLinked; });
            Assert.False(starting.IsCompleted);
            var stopping = adapter.Stop();
            Assert.False(adapter.IsLinked);
            released.TrySetResult();
            await stopping.WaitAsync(Patience, Cancelled);
        }
        finally
        {
            released.TrySetResult();
        }

        Assert.Null(await Record.ExceptionAsync(() => { return starting.WaitAsync(Patience, Cancelled); }));
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.Collection(link.Packets, (packet) => { Assert.IsType<MqttConnectPacket>(packet); }, (packet) => { Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, Assert.IsType<MqttDisconnectPacket>(packet).ReasonCode); });
        Assert.Empty(messages);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Fails_an_unwritten_publication_at_most_once_when_its_stop_ends_its_send()
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                Delivery = BrokerDelivery.AtMostOnce,
                ConnectTimeout = TimeSpan.FromMilliseconds(300),
                ClientOf = (client) =>
                {
                    client.InspectPacketAsync += async (packet) =>
                    {
                        if (packet.Direction == MqttPacketFlowDirection.Outbound && packet.Buffer is [var header, ..] && header >> 4 == 3)
                        {
                            entered.TrySetResult();
                            await released.Task.WaitAsync(Patience, Cancelled);
                        }
                    };
                    return client;
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var link = await LinkUp((adapter, _script));
        var first = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 7 } });
        await entered.Task.WaitAsync(Patience, Cancelled);
        var second = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 8 } });
        var failures = new[] { first, second }.Select((pending) =>
        {
            return FailureOf(() => { return pending; });
        }).ToArray();

        try
        {
            Assert.False(first.IsCompleted);
            Assert.False(second.IsCompleted);
            await adapter.Stop().WaitAsync(Patience, Cancelled);
        }
        finally
        {
            released.TrySetResult();
        }

        foreach (var failure in await Task.WhenAll(failures).WaitAsync(Patience, Cancelled))
        {
            Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(failure).Message);
        }
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.Empty(link.PacketsOf<MqttPublishPacket>());
        Assert.False(adapter.IsLinked);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Ends_its_link_as_it_reads_its_broker_s_DISCONNECT_its_network_connection_kept_open_spec_15_26()
    {
        // * a code its table does not name, last, by its code alone
        (byte Code, string Told)[] cases =
        [
            (0x00, "was lost: DISCONNECT 0x00, Normal disconnection"),
            (0x8B, "was lost: DISCONNECT 0x8B, Server shutting down"),
            (0x8E, "was taken over"),
            (0x7F, "was lost: DISCONNECT 0x7F"),
        ];

        foreach (var (code, told) in cases)
        {
            await using var own = await LinkedTo();
            var publishing = own.Adapter.Publish(PublicationOf((0, 16)));

            await own.Link.Next<MqttPublishPacket>();

            // * a PUBLISH to its inbox behind it in one write, never handed on
            await own.Link.Write([0xE0, 0x01, code, .. EncodedOf(PublishOf((string.Join('/', Inbox), [7], 9)))]);
            await Until(() => { return !own.Downs.IsEmpty; }, AtOnce);
            Assert.Equal([new BrokerDown { IsTakenOver = code == 0x8E }], own.Downs);
            Assert.Equal($"the link of ada {told}", Assert.IsType<IOException>(await FailureOf(() => { return publishing; })).Message);
            Assert.False(own.Adapter.IsLinked);
            await own.Link.Closed.WaitAsync(AtOnce, Cancelled);
            Assert.True(await own.Link.IsClosedWithin(AtOnce));
            await Task.Delay(Moment, Cancelled);
            Assert.Single(own.Downs);
            Assert.Empty(own.Messages);
            Assert.Empty(own.Link.PacketsOf<MqttDisconnectPacket>());
        }
    }

    [Fact]
    public async Task Tells_its_link_taken_over_on_a_DISCONNECT_of_0x8E_behind_a_message_its_application_has_not_settled_spec_15_21()
    {
        // * its connection closed behind it, kept open, and a packet no client reads behind it
        foreach (var behind in new[] { "end", "open", "unreadable" })
        {
            await using var own = await LinkedTo();

            await own.Link.Send(PublishOf((string.Join('/', Inbox), [7], 9)));
            await Until(() => { return !own.Messages.IsEmpty; });
            await own.Link.Write([0xE0, 0x01, 0x8E, .. behind == "unreadable" ? (byte[])[0x00, 0x00] : []]);

            if (behind == "end")
            {
                own.Link.EndWriting();
            }

            await Until(() => { return !own.Downs.IsEmpty; }, AtOnce);
            Assert.Equal([new BrokerDown { IsTakenOver = true }], own.Downs);
            Assert.False(own.Adapter.IsLinked);
            Assert.Equal(0, own.Adapter.Unsettled);
            Assert.Single(own.Messages).Settle();
            await Task.Delay(Moment, Cancelled);
            Assert.IsType<MqttConnectPacket>(Assert.Single(own.Link.Packets));
        }
    }

    [Fact]
    public async Task Tells_its_link_taken_over_on_a_DISCONNECT_of_0x8E_behind_a_PUBREL_whose_PUBCOMP_its_broker_does_not_read_spec_15_26()
    {
        await using var own = await LinkedTo((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce };
        });

        own.Link.Pause();

        var (_, unwritten) = await StalledOf(own.Adapter);

        await own.Link.Write([0x62, 0x02, 0x00, 0x07, 0xE0, 0x01, 0x8E]);
        await Until(() => { return !own.Downs.IsEmpty; }, AtOnce);
        Assert.Equal([new BrokerDown { IsTakenOver = true }], own.Downs);
        Assert.False(own.Adapter.IsLinked);
        await Task.WhenAny(unwritten).WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Begins_no_packet_over_TCP_once_its_link_is_lost_though_its_library_still_holds_some_spec_15_26()
    {
        // * a PUBCOMP asked before its loss, alone, then a stop's DISCONNECT behind it
        foreach (var isStopping in new[] { false, true })
        {
            using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
            using var giving = new CancellationTokenSource();
            using var letGo = new ManualResetEventSlim();

            listener.Start();

            var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions
            {
                Id = Id,
                Password = Password,
                Uri = new Uri($"mqtt://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}"),
                Delivery = BrokerDelivery.AtMostOnce,
                ClientOf = (client) =>
                {
                    // ! its client let go of late, as on a busy pool: MQTTnet's own packets wait on it alone
                    return new HeldConnectedClient(client)
                    {
                        LettingGo = () =>
                        {
                            letGo.Wait(Patience);
                        },
                    };
                },
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var starting = adapter.Start();
            using var peer = await listener.AcceptTcpClientAsync(Cancelled);
            var broker = peer.GetStream();

            Assert.True(await broker.ReadAsync(new byte[4_096], Cancelled) > 0);
            await broker.WriteAsync((byte[])[0x20, 0x03, 0x00, 0x00, 0x00], Cancelled);
            await starting.WaitAsync(Patience, Cancelled);

            var (_, unwritten) = await StalledOf(adapter, (publication) =>
            {
                return publication with { CancellationToken = giving.Token };
            });

            await broker.WriteAsync((byte[])[0x62, 0x02, 0x00, 0x07], Cancelled);
            await Task.Delay(Moment, Cancelled);

            var stopping = isStopping ? adapter.Stop() : Task.CompletedTask;

            await Task.Delay(Moment, Cancelled);
            await giving.CancelAsync();
            await FailureOf(() =>
            {
                return unwritten;
            });

            var came = await UnreadOf(broker);

            letGo.Set();
            Assert.Equal(-1, came.AsSpan().IndexOf((byte[])[0x70, 0x02, 0x00, 0x07]));
            Assert.Equal(-1, came.AsSpan().IndexOf((byte[])[0xE0, 0x02, 0x00, 0x00]));
            await stopping.WaitAsync(Patience, Cancelled);
            Assert.Equal(isStopping ? [] : [new BrokerDown()], downs);
        }
    }

    [Fact]
    public async Task Hands_on_every_message_read_whole_before_its_broker_s_close_over_an_MQTT_WebSocket_whether_its_DISCONNECT_a_packet_its_client_cannot_read_or_nothing_comes_ahead_of_that_close_spec_15_26_15_29()
    {
        foreach (var end in (byte[][])[[0xE0, 0x01, 0x8B], [0x00, 0x00], []])
        {
            foreach (var isJoined in (bool[])[false, true])
            {
                using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
                listener.Start();
                var adapter = WebSocketAdapterOf(listener);
                await using var adapterEnd = AdapterEnd.Of(adapter);
                var (messages, downs) = HeardOf(adapter);

                adapter.Message += (message) =>
                {
                    message.Settle();
                };

                using var upgraded = await LinkedOf((adapter, listener));
                var packets = new List<byte[]>();

                foreach (var id in (byte[])[1, 2, 3])
                {
                    var payload = new byte[20_000];

                    Array.Fill(payload, id);
                    packets.Add(EncodedOf(PublishOf((string.Join('/', Inbox), payload, id))));
                }

                if (end.Length > 0)
                {
                    packets.Add(end);
                }

                // * each packet its own WebSocket message, or all in one, the close right behind
                var sent = new List<byte>();

                foreach (var packet in isJoined ? [packets.SelectMany((bytes) => { return bytes; }).ToArray()] : packets)
                {
                    sent.AddRange(FrameOf(packet));
                }

                await upgraded.Peer.GetStream().WriteAsync((byte[])[.. sent, .. CloseOf((1000, ""))], Cancelled);
                await Until(() => { return !downs.IsEmpty; });
                Assert.Equal([1, 2, 3], messages.Select((message) => { return (int)message.Payload.Span[0]; }));
                await adapter.Stop();
            }
        }
    }

    [Fact]
    public async Task Hands_on_what_came_before_its_broker_s_DISCONNECT_in_one_read_and_nothing_behind_it_spec_15_26()
    {
        await using var own = await LinkedTo();
        var inbox = string.Join('/', Inbox);

        own.Adapter.Message += (message) =>
        {
            message.Settle();
        };

        var publishing = own.Adapter.Publish(PublicationOf((0, 16)));
        var published = await own.Link.Next<MqttPublishPacket>();

        // * two messages and a PUBACK, then the DISCONNECT, a third message behind it
        await own.Link.Write([
            .. EncodedOf(PublishOf((inbox, [1], 1))),
            .. EncodedOf(PublishOf((inbox, [2], 2))),
            0x40, 0x03, .. IdentifierOf(published.PacketIdentifier), 0x00,
            0xE0, 0x01, 0x8E,
            .. EncodedOf(PublishOf((inbox, [3], 3)))]);
        Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));
        await Until(() => { return !own.Downs.IsEmpty; }, AtOnce);
        await Task.Delay(Moment, Cancelled);
        Assert.Equal([new BrokerDown { IsTakenOver = true }], own.Downs);

        // * handed on alone: which of their PUBACKs go differs by side (docs/support.md)
        Assert.Equal([1, 2], own.Messages.Select((message) => { return (int)message.Payload.Span[0]; }));
    }

    [Fact]
    public async Task Hands_on_each_message_its_broker_s_DISCONNECT_comes_behind_none_of_them_settled_spec_15_26()
    {
        await using var own = await LinkedTo();
        var inbox = string.Join('/', Inbox);
        var publishing = own.Adapter.Publish(PublicationOf((0, 16)));
        var published = await own.Link.Next<MqttPublishPacket>();

        await own.Link.Write([
            .. EncodedOf(PublishOf((inbox, [1], 1))),
            .. EncodedOf(PublishOf((inbox, [2], 2))),
            0x40, 0x03, .. IdentifierOf(published.PacketIdentifier), 0x00,
            0xE0, 0x01, 0x8E,
            .. EncodedOf(PublishOf((inbox, [3], 3)))]);
        Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));
        await Until(() => { return !own.Downs.IsEmpty; }, AtOnce);

        foreach (var message in own.Messages)
        {
            message.Settle();
        }

        await Task.Delay(Moment, Cancelled);
        Assert.Equal([new BrokerDown { IsTakenOver = true }], own.Downs);
        Assert.Equal([1, 2], own.Messages.Select((message) => { return (int)message.Payload.Span[0]; }));
        Assert.Empty(own.Link.PacketsOf<MqttPubAckPacket>());
        Assert.Equal(0, own.Adapter.Unsettled);
    }

    [Fact]
    public async Task Loses_its_link_no_DISCONNECT_on_a_packet_of_a_first_byte_its_client_does_not_read_its_start_failed_before_its_CONNACK_spec_15_26_15_29()
    {
        // * each that byte alone, its Remaining Length unread, its broker's side kept open
        (byte First, string Packet)[] cases =
        [
            (0x00, "a packet of the reserved type 0"),
            (0x22, "a CONNACK"),
            (0x36, "a PUBLISH"),
            (0x38, "a PUBLISH"),
            (0x41, "a PUBACK"),
            (0x60, "a PUBREL"),
            (0xC0, "a PINGREQ"),
            (0xF0, "an AUTH"),
        ];

        foreach (var (first, packet) in cases)
        {
            var words = $"the link of ada went down: its broker sent {packet} (first byte 0x{first:X2}), which its client does not read";
            await using var own = await LinkedTo();
            var publishing = own.Adapter.Publish(PublicationOf((0, 16)));

            await own.Link.Next<MqttPublishPacket>();
            await own.Link.Write([first]);
            Assert.Equal(words, Assert.IsType<IOException>(await FailureOf(() => { return publishing; })).Message);
            await Until(() => { return !own.Downs.IsEmpty; }, AtOnce);
            Assert.Equal([new BrokerDown()], own.Downs);
            await own.Link.Closed.WaitAsync(AtOnce, Cancelled);
            Assert.True(await own.Link.IsClosedWithin(AtOnce));
            Assert.Empty(own.Link.PacketsOf<MqttDisconnectPacket>());

            var starting = own.Adapter.Start();
            var refused = await own.Script.Link();

            await refused.Write([first]);
            Assert.Equal(words, Assert.IsType<IOException>(await FailureOf(() => { return starting; })).Message);
            await refused.Closed.WaitAsync(AtOnce, Cancelled);
            Assert.IsType<MqttConnectPacket>(Assert.Single(refused.Packets));
            Assert.Single(own.Downs);
            Assert.Empty(own.Messages);
        }
    }

    [Fact]
    public async Task Fails_its_start_on_a_CONNACK_whose_reserved_flags_are_set_no_DISCONNECT_spec_15_26()
    {
        // * beside a Session Present of 1, and a code that refuses, all the same
        foreach (var (flags, code) in new (byte, byte)[] { (0x02, 0x00), (0x81, 0x00), (0x02, 0x87) })
        {
            var adapter = AdapterOf();
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var starting = adapter.Start();
            var link = await _script.Link();

            await link.Write([0x20, 0x03, flags, code, 0x00]);
            Assert.Equal("the link of ada went down: its broker sent a malformed packet: a CONNACK's reserved flags set", Assert.IsType<IOException>(await FailureOf(() => { return starting; })).Message);
            await link.Closed.WaitAsync(Patience, Cancelled);
            Assert.IsType<MqttConnectPacket>(Assert.Single(link.Packets));
            Assert.Empty(downs);
        }
    }

    [Fact]
    public async Task Completes_a_QoS_2_message_s_exchange_handed_on_to_nobody_its_link_kept_spec_15_29()
    {
        await using var own = await LinkedTo();

        own.Adapter.Message += (message) =>
        {
            message.Settle();
        };

        byte[] ExactlyOnce(bool isDuplicate)
        {
            var publish = PublishOf((string.Join('/', Inbox), [7], 7));

            publish.QualityOfServiceLevel = MqttQualityOfServiceLevel.ExactlyOnce;
            publish.Dup = isDuplicate;

            return EncodedOf(publish);
        }

        // * as sent, then as sent again, each answered, its PUBREL too; one of QoS 1 behind them handed on
        await own.Link.Write([.. ExactlyOnce(false), .. ExactlyOnce(true), 0x62, 0x02, 0x00, 0x07, .. EncodedOf(PublishOf((string.Join('/', Inbox), [9], 9)))]);
        Assert.Equal(9, (await own.Link.Next<MqttPubAckPacket>()).PacketIdentifier);
        await Until(() => { return own.Link.PacketsOf<MqttPubRecPacket>().Count == 2; });
        Assert.Equal([(7, MqttPubRecReasonCode.Success), (7, MqttPubRecReasonCode.Success)], own.Link.PacketsOf<MqttPubRecPacket>().Select((refusal) => { return ((int)refusal.PacketIdentifier, refusal.ReasonCode); }));
        await Until(() => { return own.Link.PacketsOf<MqttPubCompPacket>().Count == 1; });
        Assert.Equal(7, own.Link.PacketsOf<MqttPubCompPacket>()[0].PacketIdentifier);
        Assert.Equal(9, Assert.Single(own.Messages).Payload.Span[0]);
        Assert.True(own.Adapter.IsLinked);
        Assert.Equal(0, own.Adapter.Unsettled);
        Assert.Empty(own.Downs);

        // * its stop's DISCONNECT asked, one more is dropped, no PUBREC sent
        var stopping = own.Adapter.Stop();

        await own.Link.Next<MqttDisconnectPacket>();
        await own.Link.Write(ExactlyOnce(false));
        await Task.Delay(Moment, Cancelled);
        own.Link.EndWriting();
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.IsType<MqttDisconnectPacket>(own.Link.Packets[^1]);
        Assert.Equal(2, own.Link.PacketsOf<MqttPubRecPacket>().Count);
    }

    [Fact]
    public async Task Answers_no_PUBREL_read_once_its_stop_asked_its_DISCONNECT_spec_15_26()
    {
        await using var own = await LinkedTo((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce, ConnectTimeout = TimeSpan.FromSeconds(30) };
        });

        own.Adapter.Message += (message) =>
        {
            message.Settle();
        };

        var publish = PublishOf((string.Join('/', Inbox), [7], 7));

        publish.QualityOfServiceLevel = MqttQualityOfServiceLevel.ExactlyOnce;
        await own.Link.Write(EncodedOf(publish));
        await own.Link.Next<MqttPubRecPacket>();

        // * its DISCONNECT asked and held behind what its broker does not read yet, that message's
        // PUBREL read then, and one of no message
        own.Link.Pause();

        var (_, unwritten) = await StalledOf(own.Adapter);
        var stopping = own.Adapter.Stop();

        await StillPending(stopping);
        await own.Link.Write([0x62, 0x02, 0x00, 0x07, 0x62, 0x02, 0x00, 0x08]);
        await Task.Delay(Moment, Cancelled);
        own.Link.Resume();
        await own.Link.Closed.WaitAsync(Patience, Cancelled);
        own.Link.EndWriting();
        await stopping.WaitAsync(Patience, Cancelled);
        await Task.WhenAny(unwritten).WaitAsync(Patience, Cancelled);
        Assert.IsType<MqttDisconnectPacket>(own.Link.Packets[^1]);
        Assert.Empty(own.Link.PacketsOf<MqttPubCompPacket>());
        Assert.Empty(own.Messages);
        Assert.Empty(own.Downs);
    }

    [Fact]
    public async Task Loses_an_MQTT_WebSocket_link_on_text_that_is_not_UTF_8()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        using var upgraded = await UpgradedOf(listener);
        await ConnectReadOf(upgraded.Broker);
        await upgraded.Broker.SendAsync(EncodedOf(ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
        await starting.WaitAsync(Patience, Cancelled);

        await upgraded.Broker.SendAsync(new byte[] { 0xff }, System.Net.WebSockets.WebSocketMessageType.Text, true, Cancelled);
        var close = await upgraded.Broker.ReceiveAsync(new ArraySegment<byte>(new byte[128]), Cancelled).WaitAsync(Patience, Cancelled);
        await Until(() => { return !downs.IsEmpty; });

        Assert.Equal(System.Net.WebSockets.WebSocketMessageType.Close, close.MessageType);
        Assert.Equal(System.Net.WebSockets.WebSocketCloseStatus.InvalidPayloadData, close.CloseStatus);
        Assert.False(adapter.IsLinked);
        Assert.Empty(messages);
        Assert.Equal([new BrokerDown()], downs);
    }

    [Fact]
    public async Task Keeps_its_participant_id_as_its_Client_Identifier_whatever_its_URL_query_names()
    {
        foreach (var host in new[] { "localhost", "127.0.0.1" })
        {
            foreach (var query in new[] { "clientId=query-id", "clientId=", "clientId=a&clientId=b" })
            {
                await using (var adapterEnd = AdapterEnd.Of(AdapterOf((options) =>
                {
                    return options with { Uri = new Uri($"{_script.Uri.OriginalString.Replace("127.0.0.1", host, StringComparison.Ordinal)}?{query}") };
                })))
                {
                    var adapter = adapterEnd.Adapter;
                    var link = await LinkUp((adapter, _script));

                    Assert.Equal((Id, Id), (link.Connect.ClientId, link.Connect.Username));
                }

                using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
                listener.Start();
                var web = WebSocketAdapterOf(listener, (options) =>
                {
                    return options with { Uri = new Uri($"{options.Uri.OriginalString.Replace("127.0.0.1", host, StringComparison.Ordinal)}?{query}&token=x") };
                });
                await using var webEnd = AdapterEnd.Of(web);
                var starting = web.Start();
                using var upgraded = await UpgradedOf(listener);
                var connect = await ConnectReadOf(upgraded.Broker);

                Assert.Equal((Id, Id), (connect.ClientId, connect.Username));
                Assert.StartsWith($"GET /mqtt?{query}&token=x HTTP/1.1\r\n", upgraded.Head, StringComparison.Ordinal);
                await upgraded.Broker.SendAsync(EncodedOf(ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
                await starting.WaitAsync(Patience, Cancelled);
                await StoppedOver((web, upgraded));
            }
        }
    }

    [Fact]
    public async Task Starts_over_a_WebSocket_to_the_IPv6_loopback_its_request_keeping_its_path_and_query()
    {
        if (!Addresses.HasIPv6Loopback())
        {
            Assert.Skip("no IPv6 loopback");
        }

        using var listener = new System.Net.Sockets.TcpListener(IPAddress.IPv6Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Uri = new Uri($"ws://[::1]:{port}/mqtt?token=x") });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        using var upgraded = await UpgradedOf(listener);
        var connect = await ConnectReadOf(upgraded.Broker);

        Assert.Equal((Id, Id), (connect.ClientId, connect.Username));
        Assert.StartsWith("GET /mqtt?token=x HTTP/1.1\r\n", upgraded.Head, StringComparison.Ordinal);
        Assert.Contains($"Host: [::1]:{port}\r\n", upgraded.Head, StringComparison.OrdinalIgnoreCase);
        await upgraded.Broker.SendAsync(EncodedOf(ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
        await starting.WaitAsync(Patience, Cancelled);
        await StoppedOver((adapter, upgraded));
    }

    // spec 15.26
    [Theory]
    [InlineData("/a%2fb/%41[c]?token=a|b'c[d]{e}", "/a%2fb/%41%5Bc%5D?token=a%7Cb%27c%5Bd%5D%7Be%7D")]
    [InlineData("/a/../é%zz?t=%#f", "/%C3%A9%25zz?t=%25")]
    [InlineData("/a%00b?", "/a%00b?")]
    [InlineData("?%7e", "/?%7e")]
    public async Task Sends_the_request_target_its_URL_writes_in_its_upgrade(string given, string target)
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener, (options) =>
        {
            return options with { Uri = new Uri(options.Uri.OriginalString.Replace("/mqtt", given, StringComparison.Ordinal)) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        using var upgraded = await UpgradedOf(listener);

        Assert.StartsWith($"GET {target} HTTP/1.1\r\n", upgraded.Head, StringComparison.Ordinal);
        await ConnectReadOf(upgraded.Broker);
        await upgraded.Broker.SendAsync(EncodedOf(ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
        await starting.WaitAsync(Patience, Cancelled);
        await StoppedOver((adapter, upgraded));
    }

    [Fact]
    public async Task Sets_aside_the_spaces_and_tabs_at_either_end_of_an_MQTT_5_URL()
    {
        foreach (var url in new[] { $" {_script.Uri}", $"\t{_script.Uri}", $"{_script.Uri} ", $"{_script.Uri}\t" })
        {
            var uri = new Uri(url);
            var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Uri = uri });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var link = await LinkUp((adapter, _script));

            Assert.Equal("127.0.0.1", uri.Host);
            Assert.Equal((Id, Id), (link.Connect.ClientId, link.Connect.Username));
        }

        // * the platform row: Uri reads its caller's text before the adapter does
        var error = Assert.Throws<UriFormatException>(() =>
        {
            return new Uri("\u0001mqtt://127.0.0.1");
        });

        Assert.DoesNotContain("127.0.0.1", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Leaves_out_the_CONNECT_properties_whose_value_is_0()
    {
        foreach (var name in Vectors.NamesOf("mqttConnect"))
        {
            var vector = Vectors.Of("mqttConnect", name.Data);
            var id = vector.GetProperty("id").GetString()!;
            var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions
            {
                Id = id,
                Uri = _script.Uri,
                KeepAlive = TimeSpan.FromSeconds(vector.GetProperty("keepAlive").GetInt32()),
                MaximumPacketSize = vector.GetProperty("maximumPacketSize").GetInt64(),
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var will = vector.TryGetProperty("will", out var given)
                ? new BrokerPublication { Topic = given.GetProperty("topic").GetString()!.Split('/'), Payload = Vectors.FromHexadecimal(given.GetProperty("payload").GetString()!) }
                : null;
            var link = await LinkUp((adapter, _script), (null, will));
            var body = link.ConnectBody;
            var properties = new Dictionary<string, string>(StringComparer.Ordinal);

            Assert.Equal(vector.GetProperty("fixedHeader").GetString(), Convert.ToHexStringLower(link.ConnectFixedHeader));
            Assert.Equal(body.Length, link.ConnectFixedHeader[1]);
            Assert.Equal(vector.GetProperty("connectFlags").GetString(), Convert.ToHexStringLower(body.AsSpan(7, 1)));
            var end = 11 + body[10];
            var at = 11;

            while (at < end)
            {
                var identifier = Convert.ToHexStringLower(body.AsSpan(at, 1));
                var length = identifier == "21" ? 2 : identifier == "27" ? 4 : 0;

                Assert.True(length > 0, $"property {identifier}");
                Assert.True(properties.TryAdd(identifier, Convert.ToHexStringLower(body.AsSpan(at + 1, length))));
                at += 1 + length;
            }

            Assert.Equal(end, at);
            var expected = vector.GetProperty("properties").EnumerateObject().ToDictionary((property) =>
            {
                return property.Name;
            }, (property) =>
            {
                return property.Value.GetString()!;
            }, StringComparer.Ordinal);

            Assert.Equal(expected.OrderBy((entry) => { return entry.Key; }), properties.OrderBy((entry) => { return entry.Key; }));
            var afterId = end + 2 + (body[end] << 8) + body[end + 1];

            Assert.Equal(id, Encoding.UTF8.GetString(body, end + 2, afterId - end - 2));
            if (will is null)
            {
                Assert.False(vector.TryGetProperty("willProperties", out _));
                Assert.Equal(id.Length, (body[afterId] << 8) + body[afterId + 1]);
                Assert.Equal(id, Encoding.UTF8.GetString(body[(afterId + 2)..]));
            }
            else
            {
                Assert.Equal(0, body[afterId]);
                Assert.Equal(vector.GetProperty("willProperties").GetString(), Convert.ToHexStringLower(body.AsSpan(afterId + 1, body[afterId])));
            }
        }
    }

    [Fact]
    public async Task Refuses_an_MQTT_5_id_that_is_no_token()
    {
        foreach (var id in new[] { "", "a\0b", new string('a', 65), new string('a', 65_536), "a.b", "é", "a b" })
        {
            var error = Assert.Throws<ArgumentException>(() =>
            {
                return new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = id, Uri = new Uri("mqtt://127.0.0.1"), Password = Password });
            });

            Assert.Equal("an MQTT 5 adapter's id is its Client Identifier, a token of base64url's alphabet, 1 to 64 characters (Parameter 'options')", error.Message);
        }

        foreach (var id in new[] { "ada", new string('a', 64), "A-_0" })
        {
            var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = id, Uri = new Uri("mqtt://127.0.0.1"), Password = Password });
            await using var adapterEnd = AdapterEnd.Of(adapter);

            Assert.Equal(id, adapter.Id);
        }
    }

    [Fact]
    public async Task Refuses_an_MQTT_5_URL_in_words_that_name_nothing_of_it()
    {
        const string Words = "an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host";
        string[] urls =
        [
            "http://sentinel.example/p?token=sentinel#sentinel", "unknown://sentinel.example/",
            "sentinel.example:1883", "localhost:1883", "ada:pw＠sentinel.example",
            "mqtt:127.0.0.1", "mqtt:/127.0.0.1", "mqtt://",
            "mqtt://sentinel.example:0", "mqtt://sentinel.example:+1883", "mqtt://sentinel.example:65536",
            "mqtt://[::1]junk?token=sentinel", "mqtt://sentinel.123/", @"mqtt://sentinel.example\x",
            "ws:sentinel.example/mqtt?token=sentinel", "ws:/sentinel.example/mqtt?token=sentinel", "ws:///sentinel.example/mqtt",
            @"ws:\sentinel.example\mqtt", @"ws://sentinel.example\mqtt", @"ws://sentinel.example/mqtt?token=a\sentinel", "ws://sentinel.example:0/mqtt",
        ];

        foreach (var url in urls)
        {
            if (!Uri.TryCreate(url, UriKind.RelativeOrAbsolute, out var uri))
            {
                // * the platform row: a caller's Uri can refuse before an adapter exists
                var refused = Assert.Throws<UriFormatException>(() =>
                {
                    return new Uri(url, UriKind.RelativeOrAbsolute);
                });

                Assert.DoesNotContain("sentinel", refused.Message, StringComparison.Ordinal);
                Assert.Null(refused.InnerException);
                TestContext.Current.TestOutputHelper?.WriteLine($"Uri refuses: {url}");
                continue;
            }

            var error = Assert.Throws<ArgumentException>(() =>
            {
                return new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Uri = uri, Password = Password });
            });

            Assert.Equal(Words + " (Parameter 'options')", error.Message);
            Assert.Null(error.InnerException);
            Assert.DoesNotContain("sentinel", error.Message, StringComparison.Ordinal);
        }

        foreach (var url in new[] { "mqtt://sentinel.example/?token=sentinel", "ws://sentinel.example/#sentinel" })
        {
            var error = Assert.Throws<ArgumentException>(() =>
            {
                return new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Uri = new Uri(url), Tls = CertifiedOf(false) });
            });

            Assert.Equal("an adapter's tls is carried over mqtts or wss (Parameter 'options')", error.Message);
            Assert.Null(error.InnerException);
        }
        await using var fixedScript = MqttScript.Start(port: 1883);

        foreach (var url in new[] { "mqtt://127.0.0.1:01883", "mqtt://127.0.0.1:" })
        {
            var uri = new Uri(url);
            var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Uri = uri, Password = Password });
            await using var adapterEnd = AdapterEnd.Of(adapter);

            Assert.True(adapter.IsSecure);
            Assert.True(uri.Port is 1883 or -1);
            var link = await LinkUp((adapter, fixedScript));

            Assert.Equal((Id, Id), (link.Connect.ClientId, link.Connect.Username));
        }

        // * mqtts that names no port dials 8883 (spec 15.26; MQTT 5.0 §4.2)
        await using var securedScript = MqttScript.Start(Certificate.Value, port: 8883);

        securedScript.IsTakingNoCertificate = true;

        var secured = new MqttBrokerAdapter(new MqttBrokerAdapterOptions
        {
            Id = Id,
            Password = Password,
            Tls = new TlsOptions { Authorities = SelfSigned.Value.Pem },
            Uri = new Uri("mqtts://127.0.0.1:"),
        });
        await using var securedEnd = AdapterEnd.Of(secured);
        var securedLink = await LinkUp((secured, securedScript));

        Assert.Equal((Id, Id), (securedLink.Connect.ClientId, securedLink.Connect.Username));
    }

    // spec 13.4, 15.26
    [Fact]
    public void Refuses_an_MQTT_5_URL_whose_host_is_no_host_name_as_it_is_built_as_a_example()
    {
        const string Words = "an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host (Parameter 'options')";

        foreach (var scheme in new[] { "mqtt", "mqtts", "ws", "wss" })
        {
            foreach (var host in new[] { "-a.example", new string('a', 64) + ".example" })
            {
                // * .NET's Uri builds both: the refusal is the adapter's own
                var uri = new Uri($"{scheme}://{host}");
                var error = Assert.Throws<ArgumentException>(() =>
                {
                    return new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Uri = uri, Password = Password });
                });

                Assert.Equal((uri.OriginalString, Words, null), (uri.OriginalString, error.Message, error.InnerException));
            }
        }
    }

    [Fact]
    public async Task Refuses_simultaneous_invalid_MQTT_options_in_one_order()
    {
        var asked = 0;
        ValueTask<string> Provider(CancellationToken _)
        {
            asked++;

            return ValueTask.FromResult(Password);
        }

        var options = new MqttBrokerAdapterOptions { Id = "", Uri = new Uri("ftp://user@sentinel.example:0/?token=sentinel"), KeepAlive = TimeSpan.Zero, MaximumPacketSize = 0, ConnectTimeout = TimeSpan.Zero, Tls = new TlsOptions { Certificate = CertifiedOf(false).Certificate }, Password = "", PasswordProvider = Provider };
        (Func<MqttBrokerAdapterOptions, MqttBrokerAdapterOptions> Change, string Words, bool Exact)[] rows =
        [
            ((given) => { return given; }, "KeepAlive", false),
            ((given) => { return given with { KeepAlive = TimeSpan.FromSeconds(1) }; }, "ConnectTimeout", false),
            ((given) => { return given with { ConnectTimeout = TimeSpan.FromSeconds(1) }; }, "an MQTT 5 adapter's id is its Client Identifier, a token of base64url's alphabet, 1 to 64 characters", true),
            ((given) => { return given with { Id = Id }; }, "MaximumPacketSize", false),
            ((given) => { return given with { MaximumPacketSize = 2_048 }; }, BrokerUrls.UserInformationRefusal, true),
            ((given) => { return given with { Uri = new Uri("mqtt://sentinel.123:0") }; }, "an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host", true),
            ((given) => { return given with { Uri = new Uri("mqtt://127.0.0.1") }; }, "an adapter's tls is carried over mqtts or wss", true),
            ((given) => { return given with { Uri = new Uri("mqtts://127.0.0.1") }; }, "a TLS client certificate is given with its key, and a key with its certificate", true),
            ((given) => { return given with { Tls = CertifiedOf(false) }; }, "a link takes a password or a password provider, not both", true),
            ((given) => { return given with { PasswordProvider = null }; }, "a link authenticates by its client certificate or by a password, not both", true),
            ((given) => { return given with { Tls = null, Password = "" }; }, "a password is a non-empty string holding no NUL", true),
            ((given) => { return given with { Password = Password, Uri = new Uri("mqtt://broker.example") }; }, "a password crosses off the machine under TLS or over a leg secured elsewhere: link over mqtts or wss, or to a host on the loopback, or say its leg is secured elsewhere", true),
        ];

        foreach (var (change, expected, exact) in rows)
        {
            options = change(options);
            var error = Assert.ThrowsAny<ArgumentException>(() =>
            {
                return new MqttBrokerAdapter(options);
            });

            if (exact)
            {
                Assert.IsType<ArgumentException>(error);
                Assert.Equal(expected + " (Parameter 'options')", error.Message);
            }
            else
            {
                Assert.IsType<ArgumentOutOfRangeException>(error);
                Assert.Contains(expected, error.Message, StringComparison.Ordinal);
            }
        }

        var adapter = new MqttBrokerAdapter(options with { SecuredElsewhere = true });
        await using var adapterEnd = AdapterEnd.Of(adapter);

        Assert.Equal(0, asked);
    }

    [Fact]
    public void Prints_its_URL_without_its_user_information_query_or_fragment()
    {
        var options = new MqttBrokerAdapterOptions { Id = Id, Uri = new Uri("mqtt://broker.example:1883/mqtt?token=sentinel#sentinel") };
        var written = options.ToString();

        Assert.Contains("broker.example", written, StringComparison.Ordinal);
        Assert.DoesNotContain("sentinel", written, StringComparison.Ordinal);
        written = (options with { Uri = new Uri("mqtt://ada:sentinel@broker.example/") }).ToString();
        Assert.Contains("(holds user information)", written, StringComparison.Ordinal);
        Assert.DoesNotContain("sentinel", written, StringComparison.Ordinal);
        written = (options with { Uri = new Uri("relative/path?token=sentinel#sentinel", UriKind.Relative) }).ToString();
        Assert.Contains("relative/path", written, StringComparison.Ordinal);
        Assert.DoesNotContain("sentinel", written, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task An_unsubscribe_waits_for_MQTTnet_dispatch_or_its_link_end_after_its_UNSUBACK(bool isLost)
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        HeldConnectedClient? held = null;
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                ClientOf = (client) =>
                {
                    client.ApplicationMessageReceivedAsync += async (_) =>
                    {
                        entered.TrySetResult();
                        await released.Task.WaitAsync(Patience, Cancelled);
                    };
                    return held = new HeldConnectedClient(client);
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var link = await LinkUp((adapter, _script));
        var subscribing = adapter.Subscribe(Inbox);

        await SubAckOf((link, 1));
        await subscribing.WaitAsync(Patience, Cancelled);
        _script.IsHoldingUnsubscribes = true;

        var leaving = adapter.Unsubscribe(Inbox);
        var unsubscribe = await link.Next<MqttUnsubscribePacket>();
        var publish = new MqttPublishPacket
        {
            Topic = "bead/i/ada",
            PayloadSegment = new byte[] { 7 },
            QualityOfServiceLevel = MqttQualityOfServiceLevel.AtLeastOnce,
            PacketIdentifier = 37,
        };
        var ack = new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] };

        try
        {
            await link.Write([.. EncodedOf(publish), .. EncodedOf(ack)]);
            await entered.Task.WaitAsync(Patience, Cancelled);
            await Assert.IsAssignableFrom<Task>(held?.Unsubscribing).WaitAsync(Patience, Cancelled);
            await StillPending(leaving);
            Assert.Empty(messages);
            if (isLost)
            {
                // * a publication given up, which waits for no message to be handed on
                using var giving = new CancellationTokenSource();
                var given = adapter.Publish(new BrokerPublication { Topic = Name, Payload = (byte[])[1], CancellationToken = giving.Token });

                await link.Next<MqttPublishPacket>();
                await giving.CancelAsync();
                await FailureOf(() =>
                {
                    return given;
                });
                Assert.Single(downs);
            }
            else
            {
                released.TrySetResult();
            }

            await leaving.WaitAsync(Patience, Cancelled);
            if (isLost)
            {
                Assert.False(adapter.IsLinked);
                Assert.Single(downs);
                Assert.Empty(messages);
            }
            else
            {
                var message = Assert.Single(messages);

                Assert.Equal(new byte[] { 7 }, message.Payload.ToArray());
                Assert.True(adapter.IsLinked);
                Assert.Empty(downs);
                message.Settle();
            }
        }
        finally
        {
            released.TrySetResult();
            _script.IsHoldingUnsubscribes = false;
        }
    }

    // constants

    private const string Id = "ada";
    private const string Password = "secret";

    // the user the WebSocket leg links as, which no case and no interop leg is
    private const string FixtureUser = "fixture";

    private static readonly string[] Inbox = ["bead", "i", Id];
    private static readonly string[] Name = ["bead", "s", "interop"];
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(5);

    // the adapter's close bound over a WebSocket, which no option changes (spec 15.26)
    private static readonly TimeSpan CloseBound = TimeSpan.FromSeconds(5);

    // what a loss or its broker's end settles at once settles within it; and what must not follow a
    // settle is awaited that long
    private static readonly TimeSpan AtOnce = TimeSpan.FromMilliseconds(1_500);

    // what still waits is looked at after it
    private static readonly TimeSpan Moment = TimeSpan.FromMilliseconds(250);

    // how many publications of 1 MiB a hold asks, more than any system's buffers take
    private const int HeldPublications = 64;

    // a ping of its broker's, of "beat"
    private static readonly byte[] Beat = [0x89, 4, .. "beat"u8];

    // a message of its broker's of text, of "beat"
    private static readonly byte[] Text = [0x81, 4, .. "beat"u8];

    // the losses of a link over TCP: its broker's end, a reset, and a packet of type 0 with its
    // connection left open
    private static readonly Func<ScriptedLink, Task>[] Losses =
    [
        (link) =>
        {
            link.EndWriting();

            return Task.CompletedTask;
        },
        (link) =>
        {
            link.Cut();

            return Task.CompletedTask;
        },
        (link) =>
        {
            return link.Write([0x00, 0x00]);
        },
    ];

    // ! users of the broker's that read every name, its cases' own: no case plays meanwhile, the
    // classes that play against the broker one collection
    private static readonly string[] GroupUsers = ["quiet", "late", "flagged"];

    // the peers whose departures a stop lets go of
    private static readonly string[] Departed = ["amy", "bea", "cyd", "dot", "eve"];

    // a self-signed certificate for 127.0.0.1, its server's and its client's alike, as PEM text with
    // its key's
    private static readonly Lazy<(string Pem, string Key)> SelfSigned = new(SelfSignedOf);

    // and as its server serves it
    private static readonly Lazy<X509Certificate2> Certificate = new(CertificateOf);

    private MqttScript _script = null!;

    // helpers

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    public ValueTask InitializeAsync()
    {
        _script = MqttScript.Start();

        return ValueTask.CompletedTask;
    }

    public async ValueTask DisposeAsync()
    {
        await _script.DisposeAsync();
    }

    private static (string Pem, string Key) SelfSignedOf()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var request = new CertificateRequest("CN=127.0.0.1", key, HashAlgorithmName.SHA256);
        var names = new SubjectAlternativeNameBuilder();

        names.AddIpAddress(IPAddress.Loopback);
        names.AddDnsName("localhost");
        request.CertificateExtensions.Add(names.Build());
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, false, 0, false));

        using var made = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(1));

        return (made.ExportCertificatePem(), key.ExportPkcs8PrivateKeyPem());
    }

    private static X509Certificate2 CertificateOf()
    {
        using var made = X509Certificate2.CreateFromPem(SelfSigned.Value.Pem, SelfSigned.Value.Key);

        // imported again, so SslStream can use its key on Windows
        return X509CertificateLoader.LoadPkcs12(made.Export(X509ContentType.Pfx), null);
    }

    // the self-signed certificate as its client presents it, with its key, trusting it where told
    private static TlsOptions CertifiedOf(bool isTrusting)
    {
        return new TlsOptions { Authorities = isTrusting ? SelfSigned.Value.Pem : null, Certificate = SelfSigned.Value.Pem, Key = SelfSigned.Value.Key };
    }

    // an adapter of the id to the script, its password unless told
    private MqttBrokerAdapter AdapterOf(Func<MqttBrokerAdapterOptions, MqttBrokerAdapterOptions>? changed = null)
    {
        var options = new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = _script.Uri };

        return new MqttBrokerAdapter(changed?.Invoke(options) ?? options);
    }

    // the adapter started, its link the script's next, answered by the CONNACK given or one that limits nothing
    private static async Task<ScriptedLink> LinkUp((MqttBrokerAdapter Adapter, MqttScript Script) linking, (MqttConnAckPacket? ConnAck, BrokerPublication? Will) answer = default)
    {
        var starting = linking.Adapter.Start(new BrokerStart { Will = answer.Will });
        var link = await linking.Script.Link();

        await link.Send(answer.ConnAck ?? ScriptedLink.ConnAck());
        await starting.WaitAsync(Patience, Cancelled);

        return link;
    }

    // a SUBACK of the code given to the next SUBSCRIBE the link reads, which it gives back
    private static async Task<MqttSubscribePacket> SubAckOf((ScriptedLink Link, int Code) answer)
    {
        var subscribe = await answer.Link.Next<MqttSubscribePacket>();

        await answer.Link.Send(new MqttSubAckPacket { PacketIdentifier = subscribe.PacketIdentifier, ReasonCodes = [(MqttSubscribeReasonCode)answer.Code] });

        return subscribe;
    }

    private static Task UnsubAckOf((ScriptedLink Link, ushort PacketIdentifier, MqttUnsubscribeReasonCode Code) answer)
    {
        return answer.Link.Send(new MqttUnsubAckPacket { PacketIdentifier = answer.PacketIdentifier, ReasonCodes = [answer.Code] });
    }

    // the filters the UNSUBSCRIBEs that came named, in their order
    private static List<string> LetGoOf(ScriptedLink link)
    {
        return [.. link.PacketsOf<MqttUnsubscribePacket>().SelectMany((unsubscribe) =>
        {
            return unsubscribe.TopicFilters;
        })];
    }

    // the bytes a packet takes, as MQTTnet's encoder writes MQTT 5
    private static int BytesOf(MqttPacket packet)
    {
        return EncodedOf(packet).Length;
    }

    // a packet's bytes, as MQTTnet's encoder writes MQTT 5, for a write that carries others beside it
    private static byte[] EncodedOf(MqttPacket packet)
    {
        return new MqttV5PacketEncoder(new MqttBufferWriter(4_096, 65_536)).Encode(packet).Join().ToArray();
    }

    // its stop, called under the context given, which its continuations then go by
    private static Task StopUnder((MqttBrokerAdapter Adapter, SynchronizationContext? Context) stopped)
    {
        var previous = SynchronizationContext.Current;

        SynchronizationContext.SetSynchronizationContext(stopped.Context);

        try
        {
            return stopped.Adapter.Stop();
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(previous);
        }
    }

    private static Task PubAckOf((ScriptedLink Link, ushort PacketIdentifier, int Code) answer)
    {
        return answer.Link.Send(new MqttPubAckPacket { PacketIdentifier = answer.PacketIdentifier, ReasonCode = (MqttPubAckReasonCode)answer.Code });
    }

    // a Packet Identifier's two bytes, as a packet written by hand carries it
    private static byte[] IdentifierOf(ushort packetIdentifier)
    {
        return [(byte)(packetIdentifier >> 8), (byte)packetIdentifier];
    }

    // a PUBLISH a broker forwards, of QoS 1 unless told
    private static MqttPublishPacket PublishOf((string Topic, byte[] Payload, ushort PacketIdentifier) publish, bool isRetained = false)
    {
        return new MqttPublishPacket
        {
            Topic = publish.Topic,
            PayloadSegment = publish.Payload,
            PacketIdentifier = publish.PacketIdentifier,
            QualityOfServiceLevel = MqttQualityOfServiceLevel.AtLeastOnce,
            Retain = isRetained,
        };
    }

    // the messages and the downs an adapter tells, as they come
    private static (ConcurrentQueue<BrokerMessage> Messages, ConcurrentQueue<BrokerDown> Downs) HeardOf(MqttBrokerAdapter adapter)
    {
        var messages = new ConcurrentQueue<BrokerMessage>();
        var downs = new ConcurrentQueue<BrokerDown>();

        adapter.Message += messages.Enqueue;
        adapter.Down += downs.Enqueue;

        return (messages, downs);
    }

    // a link up on a script of its own under the Keep Alive and the CONNACK given, which its broker
    // answers nothing after: its PINGREQ, then its link lost at half its Keep Alive in force, no
    // DISCONNECT sent (spec 15.26)
    private static async Task LostUnanswered((string Case, TimeSpan KeepAlive, byte[] ConnAck) silent)
    {
        await using var script = MqttScript.Start();
        var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, KeepAlive = silent.KeepAlive });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        var link = await script.Link();

        await link.Write(silent.ConnAck);
        await starting.WaitAsync(Patience, Cancelled);

        var watch = Stopwatch.StartNew();

        await link.Next<MqttPingReqPacket>(TimeSpan.FromSeconds(4));
        Assert.True(watch.Elapsed < TimeSpan.FromMilliseconds(2_600), $"{silent.Case}: its PINGREQ went after {watch.ElapsedMilliseconds} ms");

        var pinged = Stopwatch.StartNew();

        await Task.Delay(TimeSpan.FromMilliseconds(700), Cancelled);
        Assert.True(downs.IsEmpty, $"{silent.Case}: its down was told within 700 ms of its PINGREQ");
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        Assert.True(pinged.Elapsed < TimeSpan.FromMilliseconds(1_700), $"{silent.Case}: its down was told {pinged.ElapsedMilliseconds} ms after its PINGREQ");
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.Equal([new BrokerDown()], downs);
        Assert.Empty(link.PacketsOf<MqttDisconnectPacket>());
    }

    // polls on the real clock until it holds, within five seconds unless told
    private static async Task Until(Func<bool> isDone, TimeSpan? within = null)
    {
        var watch = Stopwatch.StartNew();

        while (!isDone() && watch.Elapsed < (within ?? Patience))
        {
            await Task.Delay(5, Cancelled);
        }
    }

    private static async Task<Exception> FailureOf(Func<Task> call)
    {
        try
        {
            await call().WaitAsync(Patience, Cancelled);
        }
        catch (Exception reason) when (reason is not TimeoutException || !reason.Message.Contains("The operation has timed out", StringComparison.Ordinal))
        {
            return reason;
        }

        throw new Xunit.Sdk.XunitException("it did not fail");
    }

    // an adapter of the id to a WebSocket the listener given answers by hand, its options changed as told
    private static MqttBrokerAdapter WebSocketAdapterOf(System.Net.Sockets.TcpListener listener, Func<MqttBrokerAdapterOptions, MqttBrokerAdapterOptions>? changed = null)
    {
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        var options = new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = new Uri($"ws://127.0.0.1:{port}/mqtt") };

        return new MqttBrokerAdapter(changed?.Invoke(options) ?? options);
    }

    // the adapter's next WebSocket on the listener, its upgrade read whole and answered with a 101
    // of subprotocol mqtt, then served as its broker's end (RFC 6455 §4.2.2)
    private static async Task<UpgradedPeer> UpgradedOf(System.Net.Sockets.TcpListener listener, Func<string, string>? answer = null)
    {
        var peer = await listener.AcceptTcpClientAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled);

        try
        {
            var stream = peer.GetStream();
            var head = new List<byte>();
            var octet = new byte[1];

            while (!Encoding.ASCII.GetString([.. head]).EndsWith("\r\n\r\n", StringComparison.Ordinal))
            {
                await stream.ReadExactlyAsync(octet, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
                head.Add(octet[0]);
            }

            var text = Encoding.ASCII.GetString([.. head]);
            var key = text.Split("\r\n").Single((line) =>
            {
                return line.StartsWith("Sec-WebSocket-Key:", StringComparison.OrdinalIgnoreCase);
            })["Sec-WebSocket-Key:".Length..].Trim();
            // the handshake's own hash, which RFC 6455 names: nothing secret rests on it
#pragma warning disable CA5350
            var accept = Convert.ToBase64String(SHA1.HashData(Encoding.ASCII.GetBytes($"{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11")));
#pragma warning restore CA5350

            var response = $"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\nSec-WebSocket-Protocol: mqtt\r\n\r\n";
            await stream.WriteAsync(Encoding.Latin1.GetBytes(answer?.Invoke(response) ?? response), Cancelled);

            var broker = System.Net.WebSockets.WebSocket.CreateFromStream(stream, new System.Net.WebSockets.WebSocketCreationOptions { IsServer = true, SubProtocol = "mqtt", KeepAliveInterval = TimeSpan.Zero });

            return new UpgradedPeer { Head = text, Peer = peer, Broker = broker };
        }
        catch
        {
            peer.Dispose();

            throw;
        }
    }

    // the adapter's CONNECT read off its WebSocket, which comes first
    private static Task<MqttConnectPacket> ConnectReadOf(System.Net.WebSockets.WebSocket broker)
    {
        return ReadOf<MqttConnectPacket>(broker);
    }

    // the next packet read off the adapter's WebSocket, one a message
    private static async Task<T> ReadOf<T>(System.Net.WebSockets.WebSocket broker)
        where T : MqttPacket
    {
        var bytes = new byte[4_096];
        var received = await broker.ReceiveAsync(bytes, Cancelled).WaitAsync(Patience, Cancelled);
        var at = 1;

        while ((bytes[at++] & 0x80) != 0)
        {
            // the Remaining Length's variable byte integer
        }

        Assert.True(received.EndOfMessage);

        return Assert.IsType<T>(new MqttV5PacketDecoder().Decode(new ReceivedMqttPacket(bytes[0], new ArraySegment<byte>(bytes, at, received.Count - at), received.Count)));
    }

    // definition

    [Fact]
    public async Task Links_again_after_a_DISCONNECT_of_0x87_its_broker_writes_with_its_CONNACK_counted_by_no_maximumAttempts_its_inbox_not_asked_there_spec_15_21_15_26()
    {
        var errors = new ConcurrentQueue<string>();
        await using var participant = new BrokerParticipant(AdapterOf(), new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions
            {
                Delay = new TransportClientReconnectDelay(TimeSpan.FromMilliseconds(10)),
                MaximumAttempts = 1,
            },
        });
        participant.Error += (error) =>
        {
            errors.Enqueue(error.Message);
        };

        var started = participant.Start();
        var first = await _script.Link();
        await first.Send(ScriptedLink.ConnAck());
        await SubAckOf((first, 1));
        await started.WaitAsync(Patience, Cancelled);
        first.EndWriting();

        var refused = new List<ScriptedLink>();

        // * each link's CONNACK of 0x00 and its DISCONNECT of 0x87, in one write
        while (refused.Count < 2)
        {
            var link = await _script.Link();

            refused.Add(link);

            await link.Write([0x20, 0x03, 0x00, 0x00, 0x00, 0xE0, 0x02, 0x87, 0x00]);
            link.EndWriting();
        }

        var last = await _script.Link();
        await last.Send(ScriptedLink.ConnAck());
        await SubAckOf((last, 1));
        await Until(() =>
        {
            return participant.IsLinked;
        });
        Assert.All(refused, (link) =>
        {
            Assert.Empty(link.PacketsOf<MqttSubscribePacket>());
        });
        Assert.Empty(errors);
        last.Cut();
    }

    /// <summary>Fails its start on a disconnect or another packet before its CONNACK.</summary>
    [Fact]
    public async Task Fails_its_start_on_a_disconnect_or_another_packet_before_its_CONNACK()
    {
        var publish = EncodedOf(PublishOf((string.Join('/', Inbox), [7], 9)));

        // * each with a CONNACK and a PUBLISH to its inbox right behind it, which put no link up
        (byte[] Packet, string Reason)[] packets =
        [
            ([0xE0, 0x02, 0x87, 0x00], "DISCONNECT 0x87, Not authorized"),
            ([0xE0, 0x02, 0x8E, 0x05], "DISCONNECT 0x8E, Session taken over"),
            ([0xE0, 0x00], "DISCONNECT 0x00, Normal disconnection"),
            ([0xD0, 0x00], "its broker sent another packet first"),
            (publish, "its broker sent another packet first"),
        ];

        foreach (var (packet, reason) in packets)
        {
            var adapter = AdapterOf();
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (messages, downs) = HeardOf(adapter);
            var starting = adapter.Start();
            var link = await _script.Link();

            await link.Write([.. packet, 0x20, 0x03, 0x00, 0x00, 0x00, .. publish]);
            Assert.Equal($"the link of ada ended before its CONNACK: {reason}", Assert.IsType<IOException>(await FailureOf(() => { return starting; })).Message);
            await link.Closed.WaitAsync(Patience, Cancelled);
            Assert.IsType<MqttConnectPacket>(Assert.Single(link.Packets));
            Assert.False(adapter.IsLinked);
            await Task.Delay(Moment, Cancelled);
            Assert.Empty(downs);
            Assert.Empty(messages);
        }
    }

    /// <summary>Loses its link on a second CONNACK or a malformed packet.</summary>
    [Fact]
    public async Task Loses_its_link_on_a_second_CONNACK_or_a_malformed_packet()
    {
        byte[][] packets = [[0x20, 0x03, 0x00, 0x00, 0x00], [0x41, 0x02, 0x00, 0x01]];

        foreach (var packet in packets)
        {
            var adapter = AdapterOf();
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var link = await LinkUp((adapter, _script));

            await link.Write(packet);
            await link.Closed.WaitAsync(Patience, Cancelled);
            await Until(() => { return !downs.IsEmpty; });
            Assert.Equal([new BrokerDown()], downs);
            Assert.False(adapter.IsLinked);
            Assert.DoesNotContain(link.Packets, (sent) =>
            {
                return sent is MqttDisconnectPacket;
            });
        }
    }

    /// <summary>Fails its start over a WebSocket whose upgrade answers no subprotocol mqtt.</summary>
    [Fact]
    public async Task Fails_its_start_over_a_WebSocket_whose_upgrade_answers_no_subprotocol_mqtt()
    {
        const string Field = "Sec-WebSocket-Protocol: mqtt\r\n";

        // * none, another case, mqtt beside another token, mqtt on two lines, and an empty value
        foreach (var answered in new[] { "", "Sec-WebSocket-Protocol: MQTT\r\n", "Sec-WebSocket-Protocol: mqtt, mqttv3.1\r\n", $"{Field}{Field}", "Sec-WebSocket-Protocol: \r\n" })
        {
            using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var adapter = WebSocketAdapterOf(listener);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var starting = adapter.Start();
            using var upgraded = await UpgradedOf(listener, (head) =>
            {
                return head.Replace(Field, answered, StringComparison.Ordinal);
            });

            Assert.Equal("the link of ada ended before its CONNACK: its broker's upgrade answered no subprotocol mqtt", Assert.IsType<IOException>(await FailureOf(() => { return starting; })).Message);
            Assert.False(adapter.IsLinked);
            Assert.Empty(downs);

            // * no CONNECT, nor a close: no WebSocket opened
            Assert.Empty(await FramesToEndOf(upgraded.Peer.GetStream()));
        }
    }

    /// <summary>Fails its start over a WebSocket whose upgrade is no 101 accepts another key or names an extension.</summary>
    [Fact(Skip = "divergence: an unsolicited WebSocket extension is accepted")]
    public async Task Fails_its_start_over_a_WebSocket_whose_upgrade_is_no_101_accepts_another_key_or_names_an_extension()
    {
        foreach (var fault in new[] { "status", "key", "extension" })
        {
            using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var adapter = WebSocketAdapterOf(listener);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var starting = adapter.Start();
            using var upgraded = await UpgradedOf(listener, (head) =>
            {
                if (fault == "status")
                {
                    return head.Replace("101 Switching Protocols", "200 OK", StringComparison.Ordinal);
                }
                if (fault == "key")
                {
                    return string.Join("\r\n", head.Split("\r\n").Select((line) =>
                    {
                        return line.StartsWith("Sec-WebSocket-Accept:", StringComparison.Ordinal)
                            ? "Sec-WebSocket-Accept: AAAAAAAAAAAAAAAAAAAAAAAAAAA=" : line;
                    }));
                }
                return head.Replace("\r\n\r\n", "\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n", StringComparison.Ordinal)
                    + Encoding.Latin1.GetString([0x82, 5, 0x20, 3, 0, 0, 0]);
            });
            var failure = Assert.IsType<IOException>(await FailureOf(() => { return starting; }));

            Assert.Contains("the link of ada ended before its CONNACK:", failure.Message, StringComparison.Ordinal);
            Assert.Contains(fault == "status" ? "200" : fault == "key" ? "Sec-WebSocket-Accept" : "Sec-WebSocket-Extensions", failure.Message, StringComparison.OrdinalIgnoreCase);
            Assert.False(adapter.IsLinked);
        }
    }

    /// <summary>Opens its WebSocket on a 101 whose Connection lists Upgrade among other tokens reading what came behind it.</summary>
    [Fact(Skip = "divergence: ClientWebSocket rejects the Connection token list")]
    public async Task Opens_its_WebSocket_on_a_101_whose_Connection_lists_Upgrade_among_other_tokens_reading_what_came_behind_it()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        using var upgraded = await UpgradedOf(listener, (head) =>
        {
            return head.Replace("Connection: Upgrade", "Connection: keep-alive, Upgrade", StringComparison.Ordinal)
                + Encoding.Latin1.GetString([0x82, 5, 0x20, 3, 0, 0, 0]);
        });

        await starting.WaitAsync(Patience, Cancelled);
        await ConnectReadOf(upgraded.Broker);
        Assert.True(adapter.IsLinked);
        await adapter.Stop();
    }

    /// <summary>Loses its link once its MQTT WebSocket peer closes or ends without a close frame.</summary>
    [Fact]
    public async Task Loses_its_link_once_its_MQTT_WebSocket_peer_closes_or_ends_without_a_close_frame()
    {
        foreach (var clean in new[] { false, true })
        {
            using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var adapter = WebSocketAdapterOf(listener);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var starting = adapter.Start();
            using var upgraded = await UpgradedOf(listener);
            var stream = upgraded.Peer.GetStream();

            await ConnectReadOf(upgraded.Broker);
            await upgraded.Broker.SendAsync(EncodedOf(ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
            await starting.WaitAsync(Patience, Cancelled);
            Assert.True(adapter.IsLinked);
            if (clean)
            {
                await stream.WriteAsync((byte[])[0x88, 0], Cancelled);
                Assert.Equal((byte[])[0x03, 0xE8], await FramePayloadOf(stream, 8));
            }
            else
            {
                upgraded.Peer.Dispose();
            }
            await Until(() => { return !downs.IsEmpty; });
            Assert.Equal([new BrokerDown()], downs);
            Assert.False(adapter.IsLinked);
        }
    }

    /// <summary>Ends its MQTT WebSocket with a close frame after its DISCONNECT packet.</summary>
    [Fact]
    public async Task Ends_its_MQTT_WebSocket_with_a_close_frame_after_its_DISCONNECT_packet()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        using var upgraded = await UpgradedOf(listener);
        var stream = upgraded.Peer.GetStream();

        await ConnectReadOf(upgraded.Broker);
        await upgraded.Broker.SendAsync(EncodedOf(ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
        await starting.WaitAsync(Patience, Cancelled);
        var stopping = adapter.Stop();

        Assert.Equal((byte[])[0xE0, 2, 0, 0], await FramePayloadOf(stream, 2));
        Assert.Equal((byte[])[0x03, 0xE8], await FramePayloadOf(stream, 8));
        await stream.WriteAsync(CloseOf((1000, "")), Cancelled);
        upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.False(adapter.IsLinked);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Holds_its_stop_over_an_MQTT_WebSocket_until_its_broker_s_close_and_the_end_of_its_connection()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener, (options) =>
        {
            return options with { Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        using var upgraded = await LinkedOf((adapter, listener));
        var stream = upgraded.Peer.GetStream();
        var stopping = adapter.Stop();

        Assert.Equal((byte[])[0xE0, 2, 0, 0], await FramePayloadOf(stream, 2));
        Assert.Equal((byte[])[0x03, 0xE8], await FramePayloadOf(stream, 8));

        // * its close bound runs from its close: at 4,999 ms its broker is still awaited
        Assert.Contains(CloseBound, await clock.UntilArmed(CloseBound, Patience));
        await clock.Advance(CloseBound - TimeSpan.FromMilliseconds(1));
        await Task.Delay(250, Cancelled);
        Assert.False(stopping.IsCompleted);

        // * its broker's close, the connection held: its stop still awaits its end
        await stream.WriteAsync(CloseOf((1000, "")), Cancelled);
        await Task.Delay(250, Cancelled);
        Assert.False(stopping.IsCompleted);

        upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.False(adapter.IsLinked);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Ends_its_stop_over_an_MQTT_WebSocket_once_its_connect_timeout_passed_its_broker_silent_after_its_close()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var connectTimeout = TimeSpan.FromMilliseconds(500);
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener, (options) =>
        {
            return options with { ConnectTimeout = connectTimeout, Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        using var upgraded = await LinkedOf((adapter, listener));
        var stream = upgraded.Peer.GetStream();
        var stopping = adapter.Stop();

        Assert.Equal((byte[])[0xE0, 2, 0, 0], await FramePayloadOf(stream, 2));
        Assert.Equal((byte[])[0x03, 0xE8], await FramePayloadOf(stream, 8));
        Assert.Contains(connectTimeout, await clock.UntilArmed(connectTimeout, Patience));
        await clock.Advance(connectTimeout - TimeSpan.FromMilliseconds(1));
        await Task.Delay(250, Cancelled);
        Assert.False(stopping.IsCompleted);

        await clock.Advance(TimeSpan.FromMilliseconds(1));
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Null(await NextFrameOf(stream));
        await Task.Delay(1_500, Cancelled);
        Assert.False(adapter.IsLinked);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Ends_its_stop_over_an_MQTT_WebSocket_five_seconds_after_its_close_its_broker_silent()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener, (options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(30), Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        using var upgraded = await LinkedOf((adapter, listener));
        var stream = upgraded.Peer.GetStream();
        var stopping = adapter.Stop();

        Assert.Equal((byte[])[0xE0, 2, 0, 0], await FramePayloadOf(stream, 2));
        Assert.Equal((byte[])[0x03, 0xE8], await FramePayloadOf(stream, 8));
        Assert.Contains(CloseBound, await clock.UntilArmed(CloseBound, Patience));
        await clock.Advance(CloseBound - TimeSpan.FromMilliseconds(1));
        await Task.Delay(250, Cancelled);
        Assert.False(stopping.IsCompleted);

        await clock.Advance(TimeSpan.FromMilliseconds(1));
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Null(await NextFrameOf(stream));
        await Task.Delay(1_500, Cancelled);
        Assert.False(adapter.IsLinked);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Sends_one_close_of_1000_at_its_stop_over_an_MQTT_WebSocket_whose_broker_closes_as_it_reads_its_DISCONNECT()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        using var upgraded = await LinkedOf((adapter, listener));
        var stream = upgraded.Peer.GetStream();
        var stopping = adapter.Stop();

        Assert.Equal((byte[])[0xE0, 2, 0, 0], await FramePayloadOf(stream, 2));

        // * what Mosquitto does as it reads a DISCONNECT: its close of 1000, then its end of TCP
        await stream.WriteAsync(CloseOf((1000, "")), Cancelled);
        upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);

        Assert.Equal([(8, "03E8")], await FramesToEndOf(stream));
        await stopping.WaitAsync(Patience, Cancelled);
        await Task.Delay(1_500, Cancelled);
        Assert.False(adapter.IsLinked);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Answers_its_broker_s_close_over_an_MQTT_WebSocket_with_its_code_and_reason_its_link_lost_as_it_reads_it()
    {
        foreach (var (code, reason) in new[] { (1001, "going away"), (1000, ""), (1012, "") })
        {
            using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var adapter = WebSocketAdapterOf(listener);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            using var upgraded = await LinkedOf((adapter, listener));
            var stream = upgraded.Peer.GetStream();

            await stream.WriteAsync(CloseOf((code, reason)), Cancelled);
            Assert.Equal((8, Convert.ToHexString(CloseOf((code, reason))[2..])), await NextFrameOf(stream));

            // * its link lost as it reads that close, its broker still holding the connection
            await Until(() => { return !downs.IsEmpty; });
            Assert.Equal([new BrokerDown()], downs);
            Assert.False(adapter.IsLinked);
            Assert.Empty(await FramesToEndOf(stream));

            upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
            await Task.Delay(1_500, Cancelled);
            Assert.Equal([new BrokerDown()], downs);
        }
    }

    [Fact]
    public async Task Loses_its_link_over_an_MQTT_WebSocket_while_its_answer_to_the_broker_s_close_waits_to_be_written()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        using var upgraded = await LinkedOf((adapter, listener));
        var stream = upgraded.Peer.GetStream();
        var writing = WriterOf(WebSocketOf(adapter));
        var close = CloseOf((1001, "going away"));

        await writing.WaitAsync(Cancelled);
        try
        {
            await stream.WriteAsync(close, Cancelled);
            await Until(() => { return !downs.IsEmpty; });
            Assert.Equal([new BrokerDown()], downs);
            Assert.False(adapter.IsLinked);
        }
        finally
        {
            writing.Release();
        }

        Assert.Equal((8, Convert.ToHexString(close[2..])), await NextFrameOf(stream));
        Assert.Empty(await FramesToEndOf(stream));
        upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        Assert.Equal([new BrokerDown()], downs);
    }

    [Fact]
    public async Task Ends_its_MQTT_WebSocket_five_seconds_after_its_broker_s_close_its_broker_keeping_the_connection_open()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener, (options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(1), Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        using var upgraded = await LinkedOf((adapter, listener));
        var stream = upgraded.Peer.GetStream();

        await stream.WriteAsync(CloseOf((1000, "")), Cancelled);
        Assert.Equal((byte[])[0x03, 0xE8], await FramePayloadOf(stream, 8));
        await Until(() => { return !downs.IsEmpty; });
        Assert.Equal([new BrokerDown()], downs);

        // ! its writing ended once both closes passed, a FIN its broker reads at once: what ends its
        // connection whole is told by bytes its broker writes, read on before it, met by a reset after
        Assert.Contains(CloseBound, await clock.UntilArmed(CloseBound, Patience));
        await clock.Advance(CloseBound - TimeSpan.FromMilliseconds(1));
        Assert.False(await IsResetWithin((upgraded.Peer.Client, TimeSpan.FromMilliseconds(250))));

        await clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.True(await IsResetWithin((upgraded.Peer.Client, Patience)));
    }

    [Fact]
    public async Task Drains_its_MQTT_WebSocket_answering_a_ping_after_its_close()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var upgraded = await LinkedOf((adapter, listener));
        var stream = upgraded.Peer.GetStream();
        var stopping = adapter.Stop();

        Assert.Equal((2, "E0020000"), await NextFrameOf(stream));
        Assert.Equal((8, "03E8"), await NextFrameOf(stream));

        await stream.WriteAsync((byte[])[0x89, 4, .. "beat"u8], Cancelled);
        Assert.Equal((10, "62656174"), await NextFrameOf(stream));
        Assert.False(stopping.IsCompleted);

        await stream.WriteAsync(CloseOf((1000, "")), Cancelled);
        Assert.Equal(0, await stream.ReadAsync(new byte[1], Cancelled).AsTask().WaitAsync(Patience, Cancelled));
        Assert.False(stopping.IsCompleted);
        upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        await stopping.WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Closes_its_MQTT_WebSocket_writer_gate_before_telling_its_link_is_down()
    {
        async Task Gated((byte[] Close, string Answer) lost)
        {
            await using var own = await WebSocketLinkOf();
            var channel = WebSocketOf(own.Adapter);
            var writing = WriterOf(channel);
            using var given = new CancellationTokenSource();

            // * its writer let go as its down is told: the frame that waits on it must not go
            own.Adapter.Down += (_) =>
            {
                writing.Release();
            };
            await writing.WaitAsync(Cancelled);
            var publishing = own.Adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 1 }, CancellationToken = given.Token });

            await Until(() => { return FieldOf<int>(channel, "_packetHeader") == 0x32; });

            if (lost.Close.Length > 0)
            {
                await own.Stream.WriteAsync(lost.Close, Cancelled);
            }
            else
            {
                await given.CancelAsync();
            }

            await FailureOf(() =>
            {
                return publishing;
            });
            Assert.Equal((8, lost.Answer), await NextFrameOf(own.Stream));
            await own.Close((1000, ""));
            Assert.Empty(await FramesToEndOf(own.Stream));
            Assert.Equal([new BrokerDown()], own.Downs);
        }

        await Gated((CloseOf((1001, "")), "03E9"));
        await Gated(([], "03E8"));
    }

    [Fact]
    public async Task Ends_its_MQTT_WebSocket_without_a_reset_when_its_stop_times_out_after_its_DISCONNECT_is_written()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var timeout = TimeSpan.FromMilliseconds(500);
        var adapter = WebSocketAdapterOf(listener, (options) =>
        {
            return options with { ConnectTimeout = timeout, Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var upgraded = await LinkedOf((adapter, listener));
        var stream = upgraded.Peer.GetStream();
        var channel = WebSocketOf(adapter);
        var writing = WriterOf(channel);
        Task stopping;
        Task beforeClose;

        await writing.WaitAsync(Cancelled);
        try
        {
            stopping = adapter.Stop();
            await Until(() => { return FieldOf<int>(channel, "_packetHeader") == 0xE0; });
            Assert.Equal(0xE0, FieldOf<int>(channel, "_packetHeader"));

            // its DISCONNECT waits on the writer first: held again behind it, before its close can take it
            beforeClose = writing.WaitAsync(Cancelled);
        }
        finally
        {
            writing.Release();
        }

        await beforeClose.WaitAsync(Patience, Cancelled);
        try
        {
            Assert.Equal((2, "E0020000"), await NextFrameOf(stream));
            Assert.Contains(CloseBound, await clock.UntilArmed(CloseBound, Patience));
            await clock.Advance(timeout);
            Assert.Equal(0, await stream.ReadAsync(new byte[1], Cancelled).AsTask().WaitAsync(Patience, Cancelled));
            await stopping.WaitAsync(Patience, Cancelled);
        }
        finally
        {
            writing.Release();
        }
    }

    [Fact]
    public async Task Ends_its_MQTT_WebSocket_at_its_close_bound_its_close_never_written()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var adapter = WebSocketAdapterOf(listener, (options) =>
        {
            return options with { Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = FailureOf(() => { return adapter.Start(); });
        using var upgraded = await UpgradedOf(listener);
        var stream = upgraded.Peer.GetStream();

        await ConnectReadOf(upgraded.Broker);
        var writing = WriterOf(WebSocketOf(adapter));

        await writing.WaitAsync(Cancelled);
        try
        {
            // a stop before its CONNACK sends no DISCONNECT: its close of 1000 is left to its
            // closing handshake, which the held writer blocks
            await adapter.Stop().WaitAsync(Patience, Cancelled);
            await starting.WaitAsync(Patience, Cancelled);
            Assert.Contains(CloseBound, await clock.UntilArmed(CloseBound, Patience));

            await clock.Advance(CloseBound);
            Assert.Equal(0, await stream.ReadAsync(new byte[1], Cancelled).AsTask().WaitAsync(Patience, Cancelled));
        }
        finally
        {
            writing.Release();
        }
    }

    /// <summary>Answers its broker's close over an MQTT WebSocket once the frame it is writing is written, and drops the packets queued behind it.</summary>
    [Fact]
    public async Task Answers_its_broker_s_close_over_an_MQTT_WebSocket_once_the_frame_it_is_writing_is_written_and_drops_the_packets_queued_behind_it()
    {
        await using var own = await WebSocketLinkOf();

        // * one message a packet, read whole to its Remaining Length
        var taken = own.Adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 1 } });
        var publish = Convert.FromHexString((await NextFrameOf(own.Stream))?.Payload ?? "");
        Assert.Equal(0x32, publish[0]);
        Assert.Equal(publish.Length, 2 + publish[1]);
        var at = 4 + publish[3];
        await own.Stream.WriteAsync(FrameOf([0x40, 2, publish[at], publish[at + 1]]), Cancelled);
        Assert.Equal(BrokerPublished.Taken, await taken.WaitAsync(Patience, Cancelled));

        var held = await HeldOf(own, isMarked: true);
        var close = CloseOf((1001, "going away"));

        await own.Stream.WriteAsync(close, Cancelled);
        await Until(() => { return !own.Downs.IsEmpty; });
        Assert.Equal([new BrokerDown()], own.Downs);

        Assert.Equal([(8, Convert.ToHexString(close[2..]))], await ReadOnOf(held));
        await DownOnce(own.Downs);
    }

    /// <summary>Closes its MQTT WebSocket with 1000 once the frame it is writing is written when a publication at least once is given up, and drops the packets queued behind it.</summary>
    [Fact]
    public Task Closes_its_MQTT_WebSocket_with_1000_once_the_frame_it_is_writing_is_written_when_a_publication_at_least_once_is_given_up_and_drops_the_packets_queued_behind_it()
    {
        return ClosedOnceGivenUp(BrokerDelivery.AtLeastOnce);
    }

    /// <summary>Closes its MQTT WebSocket with 1000 once the frame it is writing is written when a publication at most once is given up before it is written, and drops the packets queued behind it.</summary>
    [Fact]
    public Task Closes_its_MQTT_WebSocket_with_1000_once_the_frame_it_is_writing_is_written_when_a_publication_at_most_once_is_given_up_before_it_is_written_and_drops_the_packets_queued_behind_it()
    {
        return ClosedOnceGivenUp(BrokerDelivery.AtMostOnce);
    }

    /// <summary>Answers its broker's close behind a ping over an MQTT WebSocket once the frame it is writing is written.</summary>
    [Fact]
    public async Task Answers_its_broker_s_close_behind_a_ping_over_an_MQTT_WebSocket_once_the_frame_it_is_writing_is_written()
    {
        await using var own = await WebSocketLinkOf();
        var held = await HeldOf(own);
        var close = CloseOf((1001, "going away"));

        await own.Stream.WriteAsync((byte[])[.. Beat, .. close], Cancelled);

        // * ClientWebSocket answers the ping inside its read, behind the frame it is writing: the
        // close is read, and its link lost, once that frame is written
        await Task.Delay(AtOnce, Cancelled);
        Assert.Empty(own.Downs);

        Assert.Equal([(10, "62656174"), (8, Convert.ToHexString(close[2..]))], await ReadOnOf(held));
        await DownOnce(own.Downs);
    }

    /// <summary>Ends its stop over an MQTT WebSocket once its connect timeout passed, its DISCONNECT unwritten behind the frame it is writing.</summary>
    [Fact]
    public async Task Ends_its_stop_over_an_MQTT_WebSocket_once_its_connect_timeout_passed_its_DISCONNECT_unwritten_behind_the_frame_it_is_writing()
    {
        async Task Behind()
        {
            var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
            var connectTimeout = TimeSpan.FromMilliseconds(500);
            await using var own = await WebSocketLinkOf((options) =>
            {
                return options with { ConnectTimeout = connectTimeout, Platform = clock };
            });
            var held = await HeldOf(own);
            var stopping = own.Adapter.Stop();

            await clock.Advance(connectTimeout);
            Assert.Contains(connectTimeout, await clock.UntilArmed(connectTimeout, Patience));
            await clock.Advance(connectTimeout - TimeSpan.FromMilliseconds(1));
            await StillPending(stopping);
            await clock.Advance(TimeSpan.FromMilliseconds(1));
            await stopping.WaitAsync(AtOnce, Cancelled);

            Assert.Empty(await ReadOnOf(held));
            Assert.False(held.Broker.IsReset);
            await Task.Delay(AtOnce, Cancelled);
            Assert.Empty(own.Downs);
        }

        // its DISCONNECT the frame under way itself, its send outliving the stop that gave it up
        async Task Alone()
        {
            await using var own = await WebSocketLinkOf((options) =>
            {
                return options with { ConnectTimeout = TimeSpan.FromSeconds(1) };
            });
            var channel = WebSocketOf(own.Adapter);
            var writing = WriterOf(channel);

            await writing.WaitAsync(Cancelled);
            try
            {
                var stopping = own.Adapter.Stop();

                await Until(() => { return FieldOf<int>(channel, "_packetHeader") == 0xE0; });
                await stopping.WaitAsync(TimeSpan.FromSeconds(3), Cancelled);
            }
            finally
            {
                writing.Release();
            }

            Assert.Empty(own.Downs);
        }

        await Behind();
        await Alone();
    }

    /// <summary>Closes its MQTT WebSocket with 1000 once the frame it is writing is written when the publication at most once it carries is given up.</summary>
    [Fact]
    public async Task Closes_its_MQTT_WebSocket_with_1000_once_the_frame_it_is_writing_is_written_when_the_publication_at_most_once_it_carries_is_given_up()
    {
        await using var own = await WebSocketLinkOf((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce };
        });
        var held = await HeldOf(own);

        await Task.Delay(Moment, Cancelled);
        var carried = held.Publications.FindIndex((publishing) =>
        {
            return !publishing.IsCompleted;
        });

        await held.Giving[carried].CancelAsync();
        Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
        {
            return held.Publications[carried];
        }));
        await Until(() => { return !own.Downs.IsEmpty; });
        Assert.Equal([new BrokerDown()], own.Downs);

        var read = 0;
        Assert.Equal([(8, "03E8")], await ReadOnOf(held, () =>
        {
            read = held.Broker.Whole;

            return own.Close((1000, ""));
        }));
        Assert.True(read > carried, "the publication given up went whole");
        await DownOnce(own.Downs);
    }

    /// <summary>Closes its MQTT WebSocket with 1000 once the frame it is writing is written when a ping came behind it and a publication is given up.</summary>
    [Fact]
    public async Task Closes_its_MQTT_WebSocket_with_1000_once_the_frame_it_is_writing_is_written_when_a_ping_came_behind_it_and_a_publication_is_given_up()
    {
        async Task Pinged(bool isReadAtOnce)
        {
            await using var own = await WebSocketLinkOf();
            var held = await HeldOf(own, isMarked: true);

            await own.Stream.WriteAsync(Beat, Cancelled);
            await Task.Delay(Moment, Cancelled);
            await held.GiveUpMarker();
            await Until(() => { return !own.Downs.IsEmpty; });
            Assert.Equal([new BrokerDown()], own.Downs);

            if (!isReadAtOnce)
            {
                await Task.Delay(Moment, Cancelled);
            }

            var controls = await ReadOnOf(held, () =>
            {
                return own.Close((1000, ""));
            });

            Assert.Contains((8, "03E8"), controls);
            Assert.InRange(controls.Count, 1, 2);
            Assert.All(controls.Where((frame) =>
            {
                return frame.Item1 != 8;
            }), (pong) =>
            {
                Assert.Equal((10, "62656174"), pong);
            });
            await DownOnce(own.Downs);
        }

        await Pinged(isReadAtOnce: false);
        await Pinged(isReadAtOnce: true);
    }

    /// <summary>Ends its MQTT WebSocket with no close where the frame it is writing is still unwritten 5 seconds after its broker's close.</summary>
    [Fact]
    public async Task Ends_its_MQTT_WebSocket_with_no_close_where_the_frame_it_is_writing_is_still_unwritten_5_seconds_after_its_broker_s_close()
    {
        async Task Stepped(TimeSpan by)
        {
            var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
            await using var own = await WebSocketLinkOf((options) =>
            {
                return options with { Platform = clock };
            });
            var held = await HeldOf(own);
            var close = CloseOf((1001, "going away"));

            await own.Stream.WriteAsync(close, Cancelled);
            await Until(() => { return !own.Downs.IsEmpty; });
            Assert.Equal([new BrokerDown()], own.Downs);
            Assert.Contains(CloseBound, await clock.UntilArmed(CloseBound, Patience));
            await clock.Advance(by);

            // * past its bound, its connection ends off the test's thread
            await Task.Delay(Moment, Cancelled);

            List<(int, string?)> echoed = [(8, Convert.ToHexString(close[2..]))];

            Assert.Equal(by < CloseBound ? echoed : [], await ReadOnOf(held));
            await DownOnce(own.Downs);
        }

        await Stepped(CloseBound - TimeSpan.FromMilliseconds(1));
        await Stepped(CloseBound);
    }

    /// <summary>Answers a ping its broker sends over an MQTT WebSocket once its link is lost, its close waiting behind the frame it is writing.</summary>
    [Fact]
    public async Task Answers_a_ping_its_broker_sends_over_an_MQTT_WebSocket_once_its_link_is_lost_its_close_waiting_behind_the_frame_it_is_writing()
    {
        await using var own = await WebSocketLinkOf();
        var held = await HeldOf(own, isMarked: true);

        await held.GiveUpMarker();
        await Until(() => { return !own.Downs.IsEmpty; });
        Assert.Equal([new BrokerDown()], own.Downs);
        await own.Stream.WriteAsync(Beat, Cancelled);
        await Task.Delay(Moment, Cancelled);

        var controls = await ReadOnOf(held, () =>
        {
            return own.Close((1000, ""));
        });
        Assert.Equal(2, controls.Count);
        Assert.Contains((8, "03E8"), controls);
        Assert.Contains((10, "62656174"), controls);
        await DownOnce(own.Downs);
    }

    /// <summary>Reads on to its broker's close over an MQTT WebSocket once its link is lost, what its broker sends meanwhile dropped.</summary>
    [Fact]
    public async Task Reads_on_to_its_broker_s_close_over_an_MQTT_WebSocket_once_its_link_is_lost_what_its_broker_sends_meanwhile_dropped()
    {
        async Task Read(bool isBehindMessage)
        {
            await using var own = await WebSocketLinkOf();
            var late = FrameOf(EncodedOf(new MqttPublishPacket { Topic = string.Join('/', Inbox), PayloadSegment = new byte[1_024] }));
            using var given = new CancellationTokenSource();
            var publishing = own.Adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 1 }, CancellationToken = given.Token });

            Assert.StartsWith("32", (await NextFrameOf(own.Stream))?.Payload, StringComparison.Ordinal);

            if (isBehindMessage)
            {
                byte[] behind = [.. FrameOf(EncodedOf(PublishOf((string.Join('/', Inbox), [7], 1)))), .. Enumerable.Repeat(late, 1_024).SelectMany((frame) => { return frame; })];

                await own.Stream.WriteAsync(behind, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
                await Until(() => { return !own.Messages.IsEmpty; });
            }

            var heard = -1;

            own.Adapter.Down += (_) =>
            {
                heard = own.Messages.Count;
            };
            await given.CancelAsync();
            await FailureOf(() =>
            {
                return publishing;
            });
            Assert.Equal((8, "03E8"), await NextFrameOf(own.Stream));

            for (var sent = 0; sent < 3; sent += 1)
            {
                await own.Stream.WriteAsync(late, Cancelled);
            }

            await own.Close((1000, ""));
            var broker = new RawBroker(own.Stream);
            Assert.Empty(await broker.ToEnd().WaitAsync(AtOnce, Cancelled));
            Assert.False(broker.IsReset);
            await DownOnce(own.Downs);
            Assert.Equal(heard, own.Messages.Count);
        }

        await Read(isBehindMessage: false);
        await Read(isBehindMessage: true);
    }

    /// <summary>Ends its stop at once over an MQTT WebSocket where its link is lost before its DISCONNECT is written, its close behind the frame it is writing.</summary>
    [Fact]
    public async Task Ends_its_stop_at_once_over_an_MQTT_WebSocket_where_its_link_is_lost_before_its_DISCONNECT_is_written_its_close_behind_the_frame_it_is_writing()
    {
        async Task Lost((byte[] Sent, bool IsKept) lost)
        {
            var close = CloseOf((1001, "going away"));
            await using var own = await WebSocketLinkOf((options) =>
            {
                return options with { Delivery = BrokerDelivery.AtMostOnce, ConnectTimeout = TimeSpan.FromSeconds(30) };
            });
            var held = await HeldOf(own);
            var stopping = own.Adapter.Stop();

            await StillPending(stopping);
            await own.Stream.WriteAsync(lost.Sent, Cancelled);

            if (lost.IsKept)
            {
                await StillPending(stopping);
                Assert.Empty(own.Messages);
                await own.Stream.WriteAsync(close, Cancelled);
            }

            await stopping.WaitAsync(AtOnce, Cancelled);
            Assert.Equal([(8, "03E8")], await ReadOnOf(held, () =>
            {
                return lost.Sent[0] == 0x88 || lost.IsKept ? Task.CompletedTask : own.Close((1000, ""));
            }));
            await Task.Delay(AtOnce, Cancelled);
            Assert.Empty(own.Downs);
            Assert.Empty(own.Messages);
        }

        await Task.WhenAll(
            Lost((CloseOf((1001, "going away")), false)),
            Lost((FrameOf([0x00, 0x00]), false)),
            Lost((FrameOf([0x40, 0x03, 0x00, 0x01, 0x01]), false)),
            Lost((FrameOf(EncodedOf(PublishOf((string.Join('/', Inbox), [7], 1)))), true)));
    }

    /// <summary>Hears its link's loss behind a ping over an MQTT WebSocket, a write its broker does not read under way.</summary>
    [Fact(Skip = "open: ClientWebSocket answers its broker's ping inside its read, which waits for the frame being written")]
    public async Task Hears_its_link_s_loss_behind_a_ping_over_an_MQTT_WebSocket_a_write_its_broker_does_not_read_under_way()
    {
        static MqttBrokerAdapterOptions Unread(MqttBrokerAdapterOptions options)
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce, KeepAlive = TimeSpan.FromSeconds(60), ConnectTimeout = TimeSpan.FromSeconds(30) };
        }

        async Task Up()
        {
            await using var own = await WebSocketLinkOf(Unread);

            await HeldOf(own);
            await own.Stream.WriteAsync(Beat, Cancelled);
            await Task.Delay(TimeSpan.FromMilliseconds(100), Cancelled);
            own.EndWriting();
            await Until(() => { return !own.Downs.IsEmpty; }, AtOnce);
            await DownOnce(own.Downs);
        }

        async Task Stopping(byte[] lost)
        {
            await using var own = await WebSocketLinkOf(Unread);

            await HeldOf(own);
            var stopping = own.Adapter.Stop();
            await Task.Delay(Moment, Cancelled);
            await own.Stream.WriteAsync(Beat, Cancelled);
            await Task.Delay(TimeSpan.FromMilliseconds(100), Cancelled);

            if (lost.Length == 0)
            {
                own.EndWriting();
            }

            await own.Stream.WriteAsync(lost, Cancelled);
            await stopping.WaitAsync(AtOnce, Cancelled);
            Assert.Empty(own.Downs);
        }

        await Up();
        await Stopping(CloseOf((1001, "going away")));
        await Stopping(FrameOf([0x00, 0x00]));
        await Stopping([]);
    }

    /// <summary>Loses its link over an MQTT WebSocket within its Keep Alive and a half where its reads wait behind a ping and a frame its broker does not read.</summary>
    [Fact]
    public async Task Loses_its_link_over_an_MQTT_WebSocket_within_its_Keep_Alive_and_a_half_where_its_reads_wait_behind_a_ping_and_a_frame_its_broker_does_not_read()
    {
        await using var own = await WebSocketLinkOf((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce, KeepAlive = TimeSpan.FromSeconds(2) };
        });

        await HeldOf(own);

        // * a ping, then a DISCONNECT its reads never reach: its Keep Alive alone tells its link's loss
        await own.Stream.WriteAsync(Beat, Cancelled);
        await Task.Delay(TimeSpan.FromMilliseconds(100), Cancelled);
        await own.Stream.WriteAsync(FrameOf([0xE0, 0x01, 0x8E]), Cancelled);
        await Until(() => { return !own.Downs.IsEmpty; }, TimeSpan.FromSeconds(4));
        Assert.Equal([new BrokerDown()], own.Downs);
    }

    /// <summary>Drops what it reads over an MQTT WebSocket once its DISCONNECT is written, a packet it cannot read among it.</summary>
    [Fact]
    public async Task Drops_what_it_reads_over_an_MQTT_WebSocket_once_its_DISCONNECT_is_written_a_packet_it_cannot_read_among_it()
    {
        const int maximum = 4_096;

        async Task Dropped(byte[] sent)
        {
            await using var own = await WebSocketLinkOf((options) =>
            {
                return options with { ConnectTimeout = TimeSpan.FromSeconds(30), MaximumPacketSize = maximum };
            });
            var stopping = own.Adapter.Stop();

            Assert.Equal((2, "E0020000"), await NextFrameOf(own.Stream));
            Assert.Equal((8, "03E8"), await NextFrameOf(own.Stream));
            await own.Stream.WriteAsync(FrameOf(sent), Cancelled);
            await StillPending(stopping);
            await own.Close((1000, ""));
            await stopping.WaitAsync(AtOnce, Cancelled);
            await Task.Delay(AtOnce, Cancelled);
            Assert.Empty(own.Downs);
            Assert.Empty(own.Messages);
        }

        await Task.WhenAll(
            Dropped([0x00, 0x00]),
            Dropped([0x40, 0x03, 0x00, 0x01, 0x01]),
            Dropped(EncodedOf(PublishOf((string.Join('/', Inbox), new byte[maximum], 1)))));
    }

    /// <summary>Writes a packet whole over an MQTT WebSocket though its send was given up behind a pong.</summary>
    [Fact]
    public async Task Writes_a_packet_whole_over_an_MQTT_WebSocket_though_its_send_was_given_up_behind_a_pong()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var connectTimeout = TimeSpan.FromMilliseconds(500);
        await using var own = await WebSocketLinkOf((options) =>
        {
            return options with { ConnectTimeout = connectTimeout, Platform = clock };
        });

        await HeldInboxOf(own);
        var channel = WebSocketOf(own.Adapter);
        var writing = WriterOf(channel);
        Task stopping;

        await writing.WaitAsync(Cancelled);
        try
        {
            // * its pong waits on the writer, and what it is asked to send behind that pong
            await own.Stream.WriteAsync(Beat, Cancelled);
            await Task.Delay(Moment, Cancelled);
            stopping = own.Adapter.Stop();
            await Until(() => { return FieldOf<int>(channel, "_packetHeader") == 0xA2; });

            // * its UNSUBSCRIBE given up at its first bound, its DISCONNECT then encoded over it
            await clock.Advance(connectTimeout);
            await Until(() => { return FieldOf<int>(channel, "_packetHeader") == 0xE0; });
            Assert.Equal(0xE0, FieldOf<int>(channel, "_packetHeader"));
        }
        finally
        {
            writing.Release();
        }

        Assert.Equal((10, "62656174"), await NextFrameOf(own.Stream));
        var unsubscribe = Convert.FromHexString((await NextFrameOf(own.Stream))?.Payload ?? "");
        Assert.Equal(0xA2, unsubscribe[0]);
        Assert.EndsWith(string.Join('/', Inbox), Encoding.UTF8.GetString(unsubscribe), StringComparison.Ordinal);
        Assert.Equal((2, "E0020000"), await NextFrameOf(own.Stream));
        Assert.Equal((8, "03E8"), await NextFrameOf(own.Stream));
        await own.Close((1000, ""));
        await stopping.WaitAsync(Patience, Cancelled);

        // * and a PUBLISH with no payload, which MQTTnet writes from that same buffer
        await using var emptied = await WebSocketLinkOf((options) => { return options; });
        using var given = new CancellationTokenSource();
        var emptiedChannel = WebSocketOf(emptied.Adapter);
        var emptiedWriting = WriterOf(emptiedChannel);
        byte[] publish = [0x30, 4, 0, 1, (byte)'a', 0];
        byte[] encoding = [0, 0, 0, .. publish, 0, 0];

        await emptiedWriting.WaitAsync(Cancelled);
        try
        {
            await emptied.Stream.WriteAsync(Beat, Cancelled);
            await Task.Delay(Moment, Cancelled);
            var failing = FailureOf(() =>
            {
                return emptiedChannel.WriteAsync(new ReadOnlySequence<byte>(encoding, 3, publish.Length), true, given.Token);
            });

            await given.CancelAsync();
            Assert.IsType<TaskCanceledException>(await failing);
            Array.Fill(encoding, (byte)0xE0);
        }
        finally
        {
            emptiedWriting.Release();
        }

        Assert.Equal((10, "62656174"), await NextFrameOf(emptied.Stream));
        Assert.Equal((2, Convert.ToHexString(publish)), await NextFrameOf(emptied.Stream));
    }

    /// <summary>Answers a ping its broker sent over an MQTT WebSocket before its link is lost, ahead of its close.</summary>
    [Fact]
    public async Task Answers_a_ping_its_broker_sent_over_an_MQTT_WebSocket_before_its_link_is_lost_ahead_of_its_close()
    {
        await using var own = await WebSocketLinkOf();
        using var given = new CancellationTokenSource();
        var writing = WriterOf(WebSocketOf(own.Adapter));
        var publishing = own.Adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 1 }, CancellationToken = given.Token });

        Assert.Equal(2, (await NextFrameOf(own.Stream))?.Opcode);
        await writing.WaitAsync(Cancelled);
        try
        {
            // * its pong waits on the writer as its link is lost, its close behind it
            await own.Stream.WriteAsync(Beat, Cancelled);
            await Task.Delay(Moment, Cancelled);
            await given.CancelAsync();
            await FailureOf(() =>
            {
                return publishing;
            });
            Assert.Equal([new BrokerDown()], own.Downs);
        }
        finally
        {
            writing.Release();
        }

        Assert.Equal((10, "62656174"), await NextFrameOf(own.Stream));
        Assert.Equal((8, "03E8"), await NextFrameOf(own.Stream));
        await own.Close((1000, ""));
        Assert.Empty(await FramesToEndOf(own.Stream));
    }

    /// <summary>Holds its stop over MQTT over TCP until its broker's end, what it wrote and its DISCONNECT read whole though its broker wrote after its stop.</summary>
    [Fact]
    public async Task Holds_its_stop_over_MQTT_over_TCP_until_its_broker_s_end_what_it_wrote_and_its_DISCONNECT_read_whole_though_its_broker_wrote_after_its_stop()
    {
        await using var own = await LinkedTo((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce };
        });
        own.Link.Pause();

        for (var index = 0; index < 8; index += 1)
        {
            Assert.Equal(BrokerPublished.Taken, await own.Adapter.Publish(PublicationOf((index, 16_384))).WaitAsync(Patience, Cancelled));
        }

        var stopping = own.Adapter.Stop();

        // * a PINGRESP its broker writes after its stop, unread by a client that closes at once, which
        // then resets its connection and loses what it wrote
        await Task.Delay(Moment, Cancelled);
        await own.Link.Write([0xD0, 0x00]);
        await StillPending(stopping);

        own.Link.Resume();
        await own.Link.Closed.WaitAsync(Patience, Cancelled);
        Assert.False(own.Link.IsReset);
        Assert.Equal(Enumerable.Range(0, 8), IndexesOf(own.Link));
        Assert.Equal(10, own.Link.Packets.Count);
        Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, Assert.IsType<MqttDisconnectPacket>(own.Link.Packets[^1]).ReasonCode);
        await StillPending(stopping);

        own.Link.EndWriting();
        await stopping.WaitAsync(AtOnce, Cancelled);
        await Task.Delay(AtOnce, Cancelled);
        Assert.Empty(own.Downs);
    }

    /// <summary>Ends its stop over MQTT over TCP five seconds after its DISCONNECT is written or at its connect timeout, its broker silent.</summary>
    [Fact]
    public async Task Ends_its_stop_over_MQTT_over_TCP_five_seconds_after_its_DISCONNECT_is_written_or_at_its_connect_timeout_its_broker_silent()
    {
        async Task Silent((TimeSpan ConnectTimeout, TimeSpan Settled) bounds)
        {
            var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
            await using var own = await LinkedTo((options) =>
            {
                return options with { ConnectTimeout = bounds.ConnectTimeout, Platform = clock };
            });
            var stopping = own.Adapter.Stop();

            await own.Link.Closed.WaitAsync(Patience, Cancelled);
            Assert.False(own.Link.IsReset);
            Assert.IsType<MqttDisconnectPacket>(own.Link.Packets[^1]);
            Assert.Contains(bounds.Settled, await clock.UntilArmed(bounds.Settled, Patience));
            await clock.Advance(bounds.Settled - TimeSpan.FromMilliseconds(1));
            await StillPending(stopping);

            await clock.Advance(TimeSpan.FromMilliseconds(1));
            await stopping.WaitAsync(AtOnce, Cancelled);
            Assert.True(await own.Link.IsClosedWithin(AtOnce));
            await Task.Delay(AtOnce, Cancelled);
            Assert.Empty(own.Downs);
        }

        await Task.WhenAll(
            Silent((TimeSpan.FromSeconds(30), CloseBound)),
            Silent((TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(1))));
    }

    /// <summary>Ends its writing over MQTT over TLS with its close_notify at its stop.</summary>
    [Fact(Skip = "open: MQTTnet disposes the SslStream it wraps the link's stream in, and never shuts it down")]
    public async Task Ends_its_writing_over_MQTT_over_TLS_with_its_close_notify_at_its_stop()
    {
        await using var script = MqttScript.Start(Certificate.Value);
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Uri = new Uri($"mqtts://127.0.0.1:{port}"), Tls = CertifiedOf(isTrusting: true) });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        using var client = await listener.AcceptTcpClientAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled);
        using var server = new System.Net.Sockets.TcpClient();
        await server.ConnectAsync(IPAddress.Loopback, script.Uri.Port, Cancelled);
        using var sent = new MemoryStream();

        async Task Sending()
        {
            var bytes = new byte[4_096];

            while (await client.GetStream().ReadAsync(bytes, Cancelled) is > 0 and var count)
            {
                await sent.WriteAsync(bytes.AsMemory(0, count), Cancelled);
                await server.GetStream().WriteAsync(bytes.AsMemory(0, count), Cancelled);
            }

            server.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        }

        async Task Receiving()
        {
            await server.GetStream().CopyToAsync(client.GetStream(), Cancelled);
            client.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        }

        var relaying = Task.WhenAll(Sending(), Receiving());
        var link = await script.Link();

        await link.Send(ScriptedLink.ConnAck());
        await starting.WaitAsync(Patience, Cancelled);
        await adapter.Stop().WaitAsync(Patience, Cancelled);
        await relaying.WaitAsync(Patience, Cancelled);
        Assert.IsType<MqttDisconnectPacket>(link.Packets[^1]);

        // * its records in their order, the one of the 4 bytes of its DISCONNECT the last of TLS 1.3's
        // 17 bytes more, or of TLS 1.2's 24
        var wire = sent.ToArray();
        List<int> records = [];

        for (var at = 0; at < wire.Length; at += 5 + records[^1])
        {
            records.Add((wire[at + 3] << 8) | wire[at + 4]);
        }

        var disconnect = records.FindLastIndex((length) =>
        {
            return length is 4 + 17 or 4 + 24;
        });

        Assert.True(disconnect >= 0, "its DISCONNECT went under TLS");
        Assert.True(records.Count > disconnect + 1, "nothing came under TLS after its DISCONNECT");
    }

    /// <summary>Fails each MQTT publication its link's loss cuts short with that loss's IOException after its Down.</summary>
    [Fact]
    public async Task Fails_each_MQTT_publication_its_link_s_loss_cuts_short_with_that_loss_s_IOException_after_its_Down()
    {
        // what a publication gave, and how many downs were told by then
        static async Task<(Exception? Failure, int Downs)> GivenBy(Task<BrokerPublished> publishing, ConcurrentQueue<BrokerDown> downs)
        {
            var failure = await Record.ExceptionAsync(() =>
            {
                return publishing.WaitAsync(TimeSpan.FromSeconds(15), Cancelled);
            });

            return (failure, downs.Count);
        }

        static void Lost((Exception? Failure, int Downs) given)
        {
            Assert.IsType<IOException>(given.Failure);
            Assert.Equal(1, given.Downs);
        }

        async Task KeptAlive()
        {
            await using var own = await LinkedTo((options) =>
            {
                return options with { Delivery = BrokerDelivery.AtMostOnce, KeepAlive = TimeSpan.FromSeconds(2) };
            });
            own.Link.Pause();
            var given = await Task.WhenAll(Enumerable.Range(0, 8).Select((index) =>
            {
                return GivenBy(own.Adapter.Publish(PublicationOf((index, RawBroker.HeldBytes))), own.Downs);
            }));

            var failed = given.Where((one) =>
            {
                return one.Failure is not null;
            }).ToList();

            Assert.NotEmpty(failed);
            Assert.All(failed, Lost);
            Assert.Equal([new BrokerDown()], own.Downs);
        }

        async Task TakenOver()
        {
            await using var own = await LinkedTo();
            var giving = GivenBy(own.Adapter.Publish(PublicationOf((0, 16))), own.Downs);

            await own.Link.Next<MqttPublishPacket>();
            await own.Link.Write([0xE0, 0x01, 0x8E]);
            own.Link.EndWriting();
            Lost(await giving);
            Assert.Equal([new BrokerDown { IsTakenOver = true }], own.Downs);
        }

        async Task GivenUp()
        {
            await using var own = await LinkedTo();
            using var given = new CancellationTokenSource();
            var giving = GivenBy(own.Adapter.Publish(PublicationOf((0, 16)) with { CancellationToken = given.Token }), own.Downs);

            await own.Link.Next<MqttPublishPacket>();
            await given.CancelAsync();
            own.Link.Cut();
            Assert.Equal(given.Token, Assert.IsAssignableFrom<OperationCanceledException>((await giving).Failure).CancellationToken);
        }

        async Task Reset()
        {
            await using var own = await LinkedTo((options) =>
            {
                return options with { Delivery = BrokerDelivery.AtMostOnce };
            });
            own.Link.Pause();
            var (_, unwritten) = await StalledOf(own.Adapter);
            var giving = GivenBy(unwritten, own.Downs);

            own.Link.Cut();
            Lost(await giving);
            Assert.Equal([new BrokerDown()], own.Downs);
        }

        await Task.WhenAll(Enumerable.Range(0, 5).Select((_) =>
        {
            return KeptAlive();
        }));

        for (var round = 0; round < 20; round += 1)
        {
            await TakenOver();
            await GivenUp();
            await Reset();
        }
    }

    /// <summary>Settles each publication at most once left unwritten at its stop by what comes of it, taken as it is written and failed where its link ends first.</summary>
    [Theory]
    [InlineData(true, HeldPublications, RawBroker.HeldBytes)]
    [InlineData(false, HeldPublications, RawBroker.HeldBytes)]
    // * small ones, many to what its socket takes at once
    [InlineData(false, 32_768, 1_024)]
    public async Task Settles_each_publication_at_most_once_left_unwritten_at_its_stop_by_what_comes_of_it_taken_as_it_is_written_and_failed_where_its_link_ends_first_spec_15_24(bool isRead, int count, int size)
    {
        await using var own = await LinkedTo((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce, ConnectTimeout = isRead ? TimeSpan.FromSeconds(30) : TimeSpan.FromMilliseconds(500) };
        });

        own.Link.Pause();

        var publishing = Enumerable.Range(0, count).Select((index) =>
        {
            return own.Adapter.Publish(PublicationOf((index, size)));
        }).ToArray();
        var stopping = own.Adapter.Stop();
        // * the first byte of each one's payload, in their order
        var indexes = Enumerable.Range(0, count).Select((index) => { return index % 256; });

        await StillPending(stopping);

        // * its broker reads on once its stop is asked, or never does
        if (isRead)
        {
            own.Link.Resume();
            Assert.All(await Task.WhenAll(publishing).WaitAsync(TimeSpan.FromSeconds(30), Cancelled), (published) => { Assert.Equal(BrokerPublished.Taken, published); });
            await own.Link.Next<MqttDisconnectPacket>(TimeSpan.FromSeconds(30));
            Assert.Equal(indexes, IndexesOf(own.Link));
            own.Link.EndWriting();
            await stopping.WaitAsync(Patience, Cancelled);
        }
        else
        {
            await stopping.WaitAsync(Patience, Cancelled);

            var failures = await Task.WhenAll(publishing.Select((one) =>
            {
                return Record.ExceptionAsync(() => { return one.WaitAsync(Patience, Cancelled); }).AsTask();
            }));
            var taken = failures.TakeWhile((failure) => { return failure is null; }).Count();

            Assert.True(taken < count);
            Assert.All(failures.Skip(taken), (failure) => { Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(failure).Message); });

            // * none told failed was read whole, but the one its socket was writing
            own.Link.Resume();
            await own.Link.Closed.WaitAsync(Patience, Cancelled);
            Assert.InRange(IndexesOf(own.Link).Count, taken, taken + 1);
            Assert.Equal(indexes.Take(taken), IndexesOf(own.Link).Take(taken));
        }

        await Task.Delay(Moment, Cancelled);
        Assert.Empty(own.Downs);
    }

    /// <summary>Ends its connection over MQTT over TCP at its connect timeout where its DISCONNECT is still unwritten, or at once where its link is lost first.</summary>
    [Fact]
    public async Task Ends_its_connection_over_MQTT_over_TCP_at_its_connect_timeout_where_its_DISCONNECT_is_still_unwritten_or_at_once_where_its_link_is_lost_first()
    {
        // each publication taken read whole, no DISCONNECT, then its connection's end, no reset
        static async Task ReadOn((OwnLink Own, int Taken) read)
        {
            var link = read.Own.Link;

            link.Resume();
            await link.Closed.WaitAsync(Patience, Cancelled);
            Assert.False(link.IsReset);
            Assert.Equal(Enumerable.Range(0, read.Taken), IndexesOf(link).Take(read.Taken));
            Assert.Empty(link.PacketsOf<MqttDisconnectPacket>());
        }

        async Task Bounded()
        {
            var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
            await using var own = await LinkedTo((options) =>
            {
                return options with { Delivery = BrokerDelivery.AtMostOnce, ConnectTimeout = TimeSpan.FromSeconds(1), Platform = clock };
            });
            own.Link.Pause();
            var (taken, unwritten) = await StalledOf(own.Adapter);
            var stopping = own.Adapter.Stop();

            await clock.Advance(TimeSpan.FromMilliseconds(999));
            await StillPending(stopping);
            await clock.Advance(TimeSpan.FromMilliseconds(1));
            await stopping.WaitAsync(AtOnce, Cancelled);
            Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(await FailureOf(() =>
            {
                return unwritten;
            })).Message);
            await ReadOn((own, taken));
            Assert.True(await own.Link.IsClosedWithin(AtOnce));
            await Task.Delay(AtOnce, Cancelled);
            Assert.Empty(own.Downs);
        }

        async Task Lost((byte[] Written, bool IsKept) lost)
        {
            await using var own = await LinkedTo((options) =>
            {
                return options with { Delivery = BrokerDelivery.AtMostOnce, ConnectTimeout = TimeSpan.FromSeconds(30) };
            });
            own.Link.Pause();
            var (taken, unwritten) = await StalledOf(own.Adapter);
            var stopping = own.Adapter.Stop();

            await StillPending(stopping);
            await own.Link.Write(lost.Written);

            if (lost.IsKept)
            {
                await StillPending(stopping);
                Assert.Empty(own.Messages);
            }

            if (lost.IsKept || lost.Written.Length == 0)
            {
                own.Link.EndWriting();
            }

            await stopping.WaitAsync(AtOnce, Cancelled);

            // * no down told, so what is left fails by its stop, never by a loss
            Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(await FailureOf(() =>
            {
                return unwritten;
            })).Message);
            await ReadOn((own, taken));

            if (!lost.IsKept && lost.Written.Length > 0)
            {
                Assert.True(await own.Link.IsClosedWithin(AtOnce));
            }

            await Task.Delay(AtOnce, Cancelled);
            Assert.Empty(own.Downs);
            Assert.Empty(own.Messages);
        }

        await Task.WhenAll(
            Bounded(),
            Lost(([], false)),
            Lost(([0x00, 0x00], false)),
            Lost(([0x40, 0x03, 0x00, 0x01, 0x01], false)),
            Lost(([0xE0, 0x01, 0x8E], false)),
            Lost((EncodedOf(PublishOf((string.Join('/', Inbox), [7], 1))), true)));
    }

    /// <summary>Drops what it reads over MQTT over TCP once its stop ended its writing, a packet it cannot read and a publication at least once among it.</summary>
    [Fact]
    public async Task Drops_what_it_reads_over_MQTT_over_TCP_once_its_stop_ended_its_writing_a_packet_it_cannot_read_and_a_publication_at_least_once_among_it()
    {
        const int maximum = 4_096;

        async Task Dropped((byte[] Written, bool IsEnded) dropped)
        {
            await using var own = await LinkedTo((options) =>
            {
                return options with { ConnectTimeout = TimeSpan.FromSeconds(30), MaximumPacketSize = maximum };
            });
            var stopping = own.Adapter.Stop();

            await own.Link.Closed.WaitAsync(Patience, Cancelled);
            Assert.IsType<MqttDisconnectPacket>(own.Link.Packets[^1]);
            await own.Link.Write(dropped.Written);

            if (!dropped.IsEnded)
            {
                await StillPending(stopping);
            }

            own.Link.EndWriting();
            await stopping.WaitAsync(AtOnce, Cancelled);
            await Task.Delay(AtOnce, Cancelled);
            Assert.False(own.Link.IsReset);
            Assert.Empty(own.Downs);
            Assert.Empty(own.Messages);
            Assert.Empty(own.Link.PacketsOf<MqttPubAckPacket>());
        }

        var topic = string.Join('/', Inbox);
        var atMostOnce = EncodedOf(new MqttPublishPacket { Topic = topic, PayloadSegment = new byte[1_024] });

        await Task.WhenAll(
            Dropped(([0x00, 0x00], false)),
            Dropped(([0x40, 0x03, 0x00, 0x01, 0x01], false)),
            Dropped((EncodedOf(PublishOf((topic, new byte[maximum], 1))), false)),
            Dropped(([.. EncodedOf(PublishOf((topic, [7], 1))), .. Enumerable.Repeat(atMostOnce, 1_024).SelectMany((bytes) => { return bytes; })], true)),
            // a Topic Alias of 1, its topic empty
            Dropped(([0x30, 0x07, 0x00, 0x00, 0x03, 0x23, 0x00, 0x01, 0x78], false)));
    }

    /// <summary>Sends no PINGREQ and waits on past its Keep Alive over MQTT over TCP once its stop asked its DISCONNECT.</summary>
    [Fact]
    public async Task Sends_no_PINGREQ_and_waits_on_past_its_Keep_Alive_over_MQTT_over_TCP_once_its_stop_asked_its_DISCONNECT()
    {
        async Task Library()
        {
            await using var own = await LinkedTo((options) =>
            {
                return options with { KeepAlive = TimeSpan.FromSeconds(1), ConnectTimeout = TimeSpan.FromSeconds(30) };
            });
            var stopping = own.Adapter.Stop();

            await own.Link.Closed.WaitAsync(Patience, Cancelled);
            await Task.Delay(TimeSpan.FromSeconds(3), Cancelled);
            Assert.False(stopping.IsCompleted);
            Assert.Collection(
                own.Link.Packets,
                (packet) => { Assert.IsType<MqttConnectPacket>(packet); },
                (packet) => { Assert.IsType<MqttDisconnectPacket>(packet); });

            own.Link.EndWriting();
            await stopping.WaitAsync(AtOnce, Cancelled);
            Assert.Empty(own.Downs);
        }

        // the adapter's own timer, for a Server Keep Alive shorter than its own: its PINGREQ, begun
        // before its stop and unanswered as its DISCONNECT is asked, loses nothing
        async Task Own()
        {
            var connAck = ScriptedLink.ConnAck();
            connAck.ServerKeepAlive = 2;
            await using var own = await LinkedTo(
                (options) =>
                {
                    return options with { Delivery = BrokerDelivery.AtMostOnce, KeepAlive = TimeSpan.FromSeconds(60), ConnectTimeout = TimeSpan.FromSeconds(30) };
                },
                connAck);
            own.Link.Pause();
            var (_, unwritten) = await StalledOf(own.Adapter);

            await Task.Delay(TimeSpan.FromMilliseconds(2_250), Cancelled);
            var stopping = own.Adapter.Stop();
            await Task.Delay(TimeSpan.FromMilliseconds(4_500), Cancelled);
            Assert.False(stopping.IsCompleted);

            own.Link.EndWriting();
            await stopping.WaitAsync(AtOnce, Cancelled);
            await FailureOf(() =>
            {
                return unwritten;
            });
            Assert.Empty(own.Downs);
        }

        await Task.WhenAll(Library(), Own());
    }

    /// <summary>Loses its link at once at its broker's end over MQTT, a write its broker does not read under way.</summary>
    [Fact]
    public async Task Loses_its_link_at_once_at_its_broker_s_end_over_MQTT_a_write_its_broker_does_not_read_under_way()
    {
        static MqttBrokerAdapterOptions Unread(MqttBrokerAdapterOptions options)
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce, KeepAlive = TimeSpan.FromSeconds(60) };
        }

        static async Task Told((ConcurrentQueue<BrokerDown> Downs, Task<BrokerPublished> Unwritten) lost)
        {
            await Until(() => { return !lost.Downs.IsEmpty; }, AtOnce);
            Assert.Equal([new BrokerDown()], lost.Downs);
            Assert.IsType<IOException>(await FailureOf(() => { return lost.Unwritten; }));
        }

        await using (var own = await LinkedTo(Unread))
        {
            own.Link.Pause();
            var (taken, unwritten) = await StalledOf(own.Adapter);

            own.Link.EndWriting();
            await Told((own.Downs, unwritten));
            own.Link.Resume();
            await own.Link.Closed.WaitAsync(Patience, Cancelled);
            Assert.False(own.Link.IsReset);
            Assert.Equal(Enumerable.Range(0, taken), IndexesOf(own.Link).Take(taken));
            await Task.Delay(AtOnce, Cancelled);
            Assert.Single(own.Downs);
        }

        await using (var own = await WebSocketLinkOf(Unread))
        {
            var (taken, unwritten) = await StalledOf(own.Adapter);

            // * its broker's end of the connection, with no close
            own.EndWriting();
            await Told((own.Downs, unwritten));

            var broker = new RawBroker(own.Stream);
            var frames = await broker.ToEnd();

            Assert.False(broker.IsReset);
            Assert.Equal(Enumerable.Range(0, taken), frames.Where((frame) => { return frame.IsWhole && frame.Opcode == 2; }).Select((frame) => { return frame.Index ?? -1; }).Take(taken));
            Assert.All(frames.SkipLast(1), (frame) => { Assert.True(frame.IsWhole && frame.Opcode == 2); });
            Assert.True(frames[^1] is { Opcode: 2 } or { Opcode: 8, Text: "03E8" });
            await Task.Delay(AtOnce, Cancelled);
            Assert.Single(own.Downs);
        }
    }

    /// <summary>Acknowledges each MQTT publication it handed on as it stops before its DISCONNECT goes.</summary>
    [Fact]
    public async Task Acknowledges_each_MQTT_publication_it_handed_on_as_it_stops_before_its_DISCONNECT_goes()
    {
        async Task Acknowledged((bool IsPublishedFirst, bool IsSettledLater) sent)
        {
            await using var script = MqttScript.Start();
            var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (messages, _) = HeardOf(adapter);

            adapter.Message += (message) =>
            {
                if (sent.IsSettledLater)
                {
                    _ = Task.Run(message.Settle);
                }
                else
                {
                    message.Settle();
                }
            };

            var link = await LinkUp((adapter, script));
            var subscribing = adapter.Subscribe(Inbox);

            await SubAckOf((link, 1));
            await subscribing.WaitAsync(Patience, Cancelled);
            script.IsHoldingUnsubscribes = true;

            var stopping = adapter.Stop();
            var unsubscribe = await link.Next<MqttUnsubscribePacket>();
            var publish = EncodedOf(PublishOf((string.Join('/', Inbox), [7], 37)));
            var ack = EncodedOf(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] });

            await link.Write(sent.IsPublishedFirst ? [.. publish, .. ack] : [.. ack, .. publish]);
            await stopping.WaitAsync(Patience, Cancelled);
            await link.Closed.WaitAsync(Patience, Cancelled);

            var after = link.Packets.SkipWhile((packet) =>
            {
                return packet is not MqttUnsubscribePacket;
            }).Skip(1).ToList();
            var acknowledged = after.SkipLast(1).ToList();

            Assert.IsType<MqttDisconnectPacket>(after[^1]);
            Assert.All(acknowledged, (packet) =>
            {
                Assert.Equal(37, Assert.IsType<MqttPubAckPacket>(packet).PacketIdentifier);
            });
            Assert.Equal(messages.Count, acknowledged.Count);
            Assert.InRange(messages.Count, sent.IsPublishedFirst ? 1 : 0, 1);
            Assert.Equal(0, adapter.Unsettled);
        }

        await Acknowledged((true, false));
        await Acknowledged((true, true));
        await Acknowledged((false, true));
    }

    /// <summary>Acknowledges nothing it settles once its MQTT stop asked its DISCONNECT, the message counted until its link ends.</summary>
    [Fact]
    public async Task Acknowledges_nothing_it_settles_once_its_MQTT_stop_asked_its_DISCONNECT_the_message_counted_until_its_link_ends()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var connectTimeout = TimeSpan.FromMilliseconds(500);
        await using var own = await WebSocketLinkOf((options) =>
        {
            return options with { ConnectTimeout = connectTimeout, Platform = clock };
        });

        await HeldInboxOf(own);
        await own.Stream.WriteAsync(FrameOf(EncodedOf(PublishOf((string.Join('/', Inbox), [7], 1)))), Cancelled);
        await Until(() => { return !own.Messages.IsEmpty; });
        var message = Assert.Single(own.Messages);

        var stopping = own.Adapter.Stop();

        Assert.False(own.Adapter.IsLinked);
        await LetGoOver(own);

        // * a message unsettled holds its DISCONNECT to its first bound
        var reading = NextFrameOf(own.Stream);

        await clock.Advance(connectTimeout - TimeSpan.FromMilliseconds(1));
        await StillPending(reading);
        await clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal((2, "E0020000"), await reading);

        // * what its broker sends from then on is read and dropped, 1 MiB of it
        var late = FrameOf(EncodedOf(new MqttPublishPacket { Topic = string.Join('/', Inbox), PayloadSegment = new byte[1_024] }));

        await own.Stream.WriteAsync(Enumerable.Repeat(late, 1_024).SelectMany((frame) => { return frame; }).ToArray(), Cancelled).AsTask().WaitAsync(Patience, Cancelled);
        Assert.Equal((8, "03E8"), await NextFrameOf(own.Stream));
        Assert.Equal(1, own.Adapter.Unsettled);

        message.Settle();
        await Task.Delay(Moment, Cancelled);
        Assert.Equal(1, own.Adapter.Unsettled);

        await own.Close((1000, ""));
        await stopping.WaitAsync(AtOnce, Cancelled);
        Assert.Empty(await FramesToEndOf(own.Stream));
        Assert.Single(own.Messages);
        Assert.Equal(0, own.Adapter.Unsettled);
    }

    /// <summary>Drops an MQTT publication read before its DISCONNECT is asked and not handed on by then.</summary>
    [Fact]
    public async Task Drops_an_MQTT_publication_read_before_its_DISCONNECT_is_asked_and_not_handed_on_by_then()
    {
        await using var own = await WebSocketLinkOf();
        var dispatch = DispatchOf(own.Adapter);
        var acknowledgements = 0;

        Task Acknowledged()
        {
            Interlocked.Increment(ref acknowledgements);

            return Task.CompletedTask;
        }

        dispatch(1, Acknowledged);
        Assert.Single(own.Messages).Settle();
        Assert.Equal(1, acknowledgements);

        var stopping = own.Adapter.Stop();

        Assert.Equal((2, "E0020000"), await NextFrameOf(own.Stream));

        // * a PUBLISH MQTTnet read before its DISCONNECT was asked, dispatched only now
        dispatch(2, Acknowledged);
        Assert.Single(own.Messages);
        Assert.Equal(1, acknowledgements);

        Assert.Equal((8, "03E8"), await NextFrameOf(own.Stream));
        await own.Close((1000, ""));
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Empty(await FramesToEndOf(own.Stream));
    }

    /// <summary>Writes an MQTT PUBACK under way before its DISCONNECT or no DISCONNECT once its bound passed.</summary>
    [Fact]
    public async Task Writes_an_MQTT_PUBACK_under_way_before_its_DISCONNECT_or_no_DISCONNECT_once_its_bound_passed()
    {
        var connectTimeout = TimeSpan.FromMilliseconds(500);
        var millisecond = TimeSpan.FromMilliseconds(1);

        MqttBrokerAdapterOptions Clocked(MqttBrokerAdapterOptions options)
        {
            return options with { ConnectTimeout = connectTimeout };
        }

        // a message handed on and settled, its acknowledgement under way until the test ends it
        static TaskCompletionSource Acknowledging((MqttBrokerAdapter Adapter, ConcurrentQueue<BrokerMessage> Messages) own)
        {
            var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            DispatchOf(own.Adapter)(1, () =>
            {
                return released.Task;
            });
            Assert.Single(own.Messages).Settle();

            return released;
        }

        async Task OverWebSocket(bool isReleased)
        {
            var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
            await using var own = await WebSocketLinkOf((options) =>
            {
                return Clocked(options) with { Platform = clock };
            });
            var released = Acknowledging((own.Adapter, own.Messages));
            var stopping = own.Adapter.Stop();
            var reading = NextFrameOf(own.Stream);

            await clock.Advance(connectTimeout);
            await StillPending(reading);

            if (isReleased)
            {
                released.SetResult();
                Assert.Equal((2, "E0020000"), await reading);
                Assert.Equal((8, "03E8"), await NextFrameOf(own.Stream));
                await own.Close((1000, ""));
                await stopping.WaitAsync(Patience, Cancelled);

                return;
            }

            Assert.Contains(connectTimeout, await clock.UntilArmed(connectTimeout, Patience));
            await clock.Advance(connectTimeout - millisecond);
            await StillPending(stopping);
            Assert.False(reading.IsCompleted);
            await clock.Advance(millisecond);
            await stopping.WaitAsync(AtOnce, Cancelled);
            Assert.Null(await reading);
            released.SetResult();
        }

        async Task OverTcp()
        {
            var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
            await using var own = await LinkedTo((options) =>
            {
                return Clocked(options) with { Platform = clock };
            });
            var released = Acknowledging((own.Adapter, own.Messages));
            var stopping = own.Adapter.Stop();

            await clock.Advance(connectTimeout);
            Assert.Contains(connectTimeout, await clock.UntilArmed(connectTimeout, Patience));
            await clock.Advance(connectTimeout - millisecond);
            await StillPending(stopping);
            Assert.IsType<MqttConnectPacket>(Assert.Single(own.Link.Packets));
            await clock.Advance(millisecond);
            await stopping.WaitAsync(AtOnce, Cancelled);
            await own.Link.Closed.WaitAsync(AtOnce, Cancelled);
            Assert.IsType<MqttConnectPacket>(Assert.Single(own.Link.Packets));
            released.SetResult();
        }

        async Task Lost()
        {
            var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
            await using var own = await LinkedTo((options) =>
            {
                return Clocked(options) with { Platform = clock };
            });
            var released = Acknowledging((own.Adapter, own.Messages));
            var stopping = own.Adapter.Stop();

            await clock.Advance(connectTimeout);
            Assert.Contains(connectTimeout, await clock.UntilArmed(connectTimeout, Patience));
            own.Link.EndWriting();
            await stopping.WaitAsync(AtOnce, Cancelled);
            await own.Link.Closed.WaitAsync(AtOnce, Cancelled);
            Assert.IsType<MqttConnectPacket>(Assert.Single(own.Link.Packets));
            released.SetResult();
        }

        async Task KeptAlive()
        {
            var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
            await using var own = await LinkedTo((options) =>
            {
                return Clocked(options) with { KeepAlive = TimeSpan.FromSeconds(1), Platform = clock };
            });
            var released = Acknowledging((own.Adapter, own.Messages));
            var stopping = own.Adapter.Stop();

            await clock.Advance(connectTimeout);

            // * a PINGREQ begun as its DISCONNECT is asked may still come
            await Task.Delay(TimeSpan.FromMilliseconds(100), Cancelled);
            var pinged = own.Link.PacketsOf<MqttPingReqPacket>().Count;

            await Task.Delay(TimeSpan.FromSeconds(3), Cancelled);
            Assert.False(stopping.IsCompleted);
            Assert.Equal(pinged, own.Link.PacketsOf<MqttPingReqPacket>().Count);
            Assert.Contains(connectTimeout, await clock.UntilArmed(connectTimeout, Patience));
            await clock.Advance(connectTimeout);
            await stopping.WaitAsync(AtOnce, Cancelled);
            released.SetResult();
        }

        await OverWebSocket(isReleased: true);
        await OverWebSocket(isReleased: false);
        await OverTcp();

        for (var round = 0; round < 5; round += 1)
        {
            await Lost();
        }

        await KeptAlive();
    }

    /// <summary>Hands on an MQTT publication MQTTnet dispatches after its stop's last UNSUBACK before its DISCONNECT.</summary>
    [Fact]
    public async Task Hands_on_an_MQTT_publication_MQTTnet_dispatches_after_its_stop_s_last_UNSUBACK_before_its_DISCONNECT()
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                ConnectTimeout = TimeSpan.FromSeconds(30),
                ClientOf = (client) =>
                {
                    client.ApplicationMessageReceivedAsync += async (_) =>
                    {
                        entered.TrySetResult();
                        await released.Task.WaitAsync(Patience, Cancelled);
                    };

                    return client;
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, _) = HeardOf(adapter);

        adapter.Message += (message) =>
        {
            message.Settle();
        };

        var link = await LinkUp((adapter, _script));
        var subscribing = adapter.Subscribe(Inbox);

        await SubAckOf((link, 1));
        await subscribing.WaitAsync(Patience, Cancelled);
        _script.IsHoldingUnsubscribes = true;

        var stopping = adapter.Stop();
        var unsubscribe = await link.Next<MqttUnsubscribePacket>();

        try
        {
            await link.Write([
                .. EncodedOf(PublishOf((string.Join('/', Inbox), [7], 37))),
                .. EncodedOf(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] }),
            ]);
            await entered.Task.WaitAsync(Patience, Cancelled);
            await Task.Delay(TimeSpan.FromMilliseconds(500), Cancelled);
            Assert.Empty(link.PacketsOf<MqttDisconnectPacket>());
        }
        finally
        {
            released.TrySetResult();
        }

        await stopping.WaitAsync(Patience, Cancelled);
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.Single(messages);
        Assert.IsType<MqttPubAckPacket>(link.Packets[^2]);
        Assert.IsType<MqttDisconnectPacket>(link.Packets[^1]);
    }

    /// <summary>Acknowledges each MQTT publication it heard before its DISCONNECT where its broker keeps sending during its stop.</summary>
    [Fact]
    public async Task Acknowledges_each_MQTT_publication_it_heard_before_its_DISCONNECT_where_its_broker_keeps_sending_during_its_stop()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var connectTimeout = TimeSpan.FromMilliseconds(500);
        await using var script = MqttScript.Start();
        var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, ConnectTimeout = connectTimeout, Platform = clock });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var heard = new ConcurrentQueue<int>();
        var settled = new ConcurrentQueue<int>();

        // each message's Packet Identifier is its payload
        async Task SettledLater(BrokerMessage message)
        {
            await Task.Delay(TimeSpan.FromMilliseconds(50), Cancelled);
            message.Settle();
            settled.Enqueue(message.Payload.Span[0]);
        }

        adapter.Message += (message) =>
        {
            heard.Enqueue(message.Payload.Span[0]);
            _ = SettledLater(message);
        };

        var link = await LinkUp((adapter, script));
        var subscribing = adapter.Subscribe(Inbox);

        await SubAckOf((link, 1));
        await subscribing.WaitAsync(Patience, Cancelled);
        script.IsHoldingUnsubscribes = true;

        byte[] Published(byte identifier)
        {
            return EncodedOf(PublishOf((string.Join('/', Inbox), [identifier], identifier)));
        }

        var stopping = adapter.Stop();
        var unsubscribe = await link.Next<MqttUnsubscribePacket>();

        await link.Write([.. Published(1), .. EncodedOf(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] })]);

        var watch = Stopwatch.StartNew();

        async Task Publishing()
        {
            for (byte identifier = 2; identifier < byte.MaxValue && !stopping.IsCompleted; identifier += 1)
            {
                await link.Write(Published(identifier));
                await Task.Delay(TimeSpan.FromMilliseconds(10), Cancelled);
            }
        }

        var publishing = Publishing();

        while (watch.Elapsed < connectTimeout && !stopping.IsCompleted)
        {
            await Task.Delay(TimeSpan.FromMilliseconds(5), Cancelled);
        }

        // * its stop held to its bound, or its count read as 0 before it: either way what was settled
        // by then has its PUBACK, ahead of its DISCONNECT
        var before = settled.ToArray();

        await clock.Advance(connectTimeout);
        await stopping.WaitAsync(Patience, Cancelled);
        await publishing.WaitAsync(Patience, Cancelled);
        await link.Closed.WaitAsync(Patience, Cancelled);

        var acknowledged = link.PacketsOf<MqttPubAckPacket>().Select((ack) =>
        {
            return (int)ack.PacketIdentifier;
        }).ToList();

        Assert.IsType<MqttDisconnectPacket>(link.Packets[^1]);
        Assert.Contains(1, acknowledged);
        Assert.Empty(acknowledged.Except(heard));
        Assert.Empty(before.Except(acknowledged));
    }

    /// <summary>Ends its MQTT stop at once where its link is lost while it waits for a message to be settled.</summary>
    [Fact]
    public async Task Ends_its_MQTT_stop_at_once_where_its_link_is_lost_while_it_waits_for_a_message_to_be_settled()
    {
        async Task Settled((MqttBrokerAdapter Adapter, ConcurrentQueue<BrokerMessage> Messages, ConcurrentQueue<BrokerDown> Downs) own, Func<Task> lose)
        {
            await Until(() => { return !own.Messages.IsEmpty; });
            Assert.Equal(1, own.Adapter.Unsettled);

            var stopping = own.Adapter.Stop();

            await StillPending(stopping);
            await lose();
            await stopping.WaitAsync(AtOnce, Cancelled);
            await Task.Delay(AtOnce, Cancelled);
            Assert.Empty(own.Downs);
            Assert.Equal(0, own.Adapter.Unsettled);
        }

        static MqttBrokerAdapterOptions FarOff(MqttBrokerAdapterOptions options)
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(30) };
        }

        async Task OverTcp(Func<ScriptedLink, Task> lose)
        {
            await using var own = await LinkedTo(FarOff);

            await own.Link.Send(PublishOf((string.Join('/', Inbox), [7], 1)));
            await Settled((own.Adapter, own.Messages, own.Downs), () =>
            {
                return lose(own.Link);
            });
        }

        async Task OverWebSocket(byte[] loss)
        {
            await using var own = await WebSocketLinkOf(FarOff);

            await own.Stream.WriteAsync(FrameOf(EncodedOf(PublishOf((string.Join('/', Inbox), [7], 1)))), Cancelled);
            await Settled((own.Adapter, own.Messages, own.Downs), () =>
            {
                return own.Stream.WriteAsync(loss, Cancelled).AsTask();
            });
        }

        // * a packet its client does not read, its broker's DISCONNECT, its connection kept open, and
        // over a WebSocket its broker's close and a message of text
        await Task.WhenAll([
            .. Losses.Select(OverTcp),
            OverTcp((link) => { return link.Write([0x36]); }),
            OverTcp((link) => { return link.Write([0xE0, 0x01, 0x8E]); }),
            OverWebSocket(CloseOf((1001, "going away"))),
            OverWebSocket(Text)]);
    }

    /// <summary>Ends its MQTT stop at once where its link is lost while it waits for a PUBACK, what it awaited failing with that loss.</summary>
    [Fact]
    public async Task Ends_its_MQTT_stop_at_once_where_its_link_is_lost_while_it_waits_for_a_PUBACK_what_it_awaited_failing_with_that_loss()
    {
        async Task Awaited((Func<ScriptedLink, Task> Lose, bool IsTakenOver) loss)
        {
            await using var own = await LinkedTo((options) =>
            {
                return options with { ConnectTimeout = TimeSpan.FromSeconds(30) };
            });
            var publishing = own.Adapter.Publish(PublicationOf((0, 16)));

            await own.Link.Next<MqttPublishPacket>();
            var stopping = own.Adapter.Stop();

            await StillPending(stopping);
            await loss.Lose(own.Link);
            await stopping.WaitAsync(AtOnce, Cancelled);

            var failure = Assert.IsType<IOException>(await FailureOf(() =>
            {
                return publishing;
            }));

            if (loss.IsTakenOver)
            {
                Assert.Equal("the link of ada was taken over", failure.Message);
            }
            else
            {
                Assert.True(failure.Message.StartsWith("the link of ada went down", StringComparison.Ordinal) || failure.Message.StartsWith("the link of ada was lost", StringComparison.Ordinal), failure.Message);
            }

            Assert.Equal(loss.IsTakenOver, Assert.Single(own.Downs).IsTakenOver);
            Assert.Empty(own.Link.PacketsOf<MqttDisconnectPacket>());
        }

        // * its broker's DISCONNECT of 0x8E among them, its connection kept open
        await Task.WhenAll([
            .. Losses.Select((lose) => { return Awaited((lose, false)); }),
            Awaited(((link) => { return link.Write([0xE0, 0x01, 0x8E]); }, true))]);
    }

    /// <summary>Settles a stop of its MQTT link asked again with the one under way, its start refused meanwhile.</summary>
    [Fact]
    public async Task Settles_a_stop_of_its_MQTT_link_asked_again_with_the_one_under_way_its_start_refused_meanwhile()
    {
        static async Task Refused(MqttBrokerAdapter adapter)
        {
            Assert.Equal("the link of ada is up already", Assert.IsType<InvalidOperationException>(await FailureOf(() =>
            {
                return adapter.Start();
            })).Message);
        }

        static MqttBrokerAdapterOptions AtMostOnce(MqttBrokerAdapterOptions options)
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce, ConnectTimeout = TimeSpan.FromSeconds(30) };
        }

        async Task Unwritten()
        {
            var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
            await using var own = await LinkedTo((options) =>
            {
                return AtMostOnce(options) with { ConnectTimeout = TimeSpan.FromSeconds(1), Platform = clock };
            });
            own.Link.Pause();
            var (_, unwritten) = await StalledOf(own.Adapter);
            var stopping = own.Adapter.Stop();

            await clock.Advance(TimeSpan.FromMilliseconds(500));
            var again = own.Adapter.Stop();
            await Refused(own.Adapter);
            await clock.Advance(TimeSpan.FromMilliseconds(499));
            await StillPending(Task.WhenAny(stopping, again));

            await clock.Advance(TimeSpan.FromMilliseconds(1));
            await Task.WhenAll(stopping, again).WaitAsync(AtOnce, Cancelled);
            await FailureOf(() =>
            {
                return unwritten;
            });
            await Task.Delay(AtOnce, Cancelled);
            Assert.Empty(own.Downs);
        }

        async Task Written()
        {
            await using var own = await LinkedTo(AtMostOnce);
            var stopping = own.Adapter.Stop();

            await own.Link.Closed.WaitAsync(Patience, Cancelled);
            Assert.IsType<MqttDisconnectPacket>(own.Link.Packets[^1]);
            var again = own.Adapter.Stop();
            await Refused(own.Adapter);
            await StillPending(Task.WhenAny(stopping, again));

            own.Link.EndWriting();
            await Task.WhenAll(stopping, again).WaitAsync(AtOnce, Cancelled);
            Assert.Empty(own.Downs);

            await LinkUp((own.Adapter, own.Script));
            Assert.True(own.Adapter.IsLinked);
        }

        async Task OverWebSocket()
        {
            await using var own = await WebSocketLinkOf(AtMostOnce);
            var stopping = own.Adapter.Stop();

            Assert.Equal((2, "E0020000"), await NextFrameOf(own.Stream));
            Assert.Equal((8, "03E8"), await NextFrameOf(own.Stream));
            var again = own.Adapter.Stop();
            await Refused(own.Adapter);
            await StillPending(Task.WhenAny(stopping, again));

            await own.Close((1000, ""));
            await Task.WhenAll(stopping, again).WaitAsync(AtOnce, Cancelled);
            Assert.Empty(own.Downs);

            using var next = await LinkedOf((own.Adapter, own.Listener));
            Assert.True(own.Adapter.IsLinked);
        }

        await Task.WhenAll(Unwritten(), Written(), OverWebSocket());
    }

    /// <summary>Loses its MQTT link where a write of its fails and nothing it reads tells that end.</summary>
    [Fact]
    public async Task Loses_its_MQTT_link_where_a_write_of_its_fails_and_nothing_it_reads_tells_that_end()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var connectTimeout = TimeSpan.FromMilliseconds(500);
        HeldConnectedClient? held = null;
        await using var own = await LinkedTo((options) =>
        {
            return options with
            {
                ConnectTimeout = connectTimeout,
                Platform = clock,
                ClientOf = (client) =>
                {
                    return held = new HeldConnectedClient(client);
                },
            };
        });

        // a send its system refuses for want of buffers, its connection still whole
        Assert.NotNull(held);
        held.SendFailure = new MqttCommunicationException(new System.Net.Sockets.SocketException((int)System.Net.Sockets.SocketError.NoBufferSpaceAvailable));

        var publishing = own.Adapter.Publish(PublicationOf((0, 16)));

        Assert.Contains(connectTimeout, await clock.UntilArmed(connectTimeout, Patience));
        await clock.Advance(connectTimeout - TimeSpan.FromMilliseconds(1));
        await StillPending(publishing);
        Assert.Empty(own.Downs);

        await clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal("the link of ada was lost: a write of its failed", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return publishing;
        })).Message);
        Assert.Equal([new BrokerDown()], own.Downs);
        Assert.False(own.Adapter.IsLinked);
    }

    /// <summary>Loses its MQTT link where a PUBCOMP of its library's or a PUBACK fails and nothing it reads tells that end.</summary>
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Loses_its_MQTT_link_where_a_PUBCOMP_of_its_library_s_or_a_PUBACK_fails_and_nothing_it_reads_tells_that_end(bool isCompleting)
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var connectTimeout = TimeSpan.FromMilliseconds(500);
        await using var own = await LinkedTo((options) =>
        {
            return options with { ConnectTimeout = connectTimeout, Platform = clock };
        });
        var link = FieldOf<object>(own.Adapter, "_link");
        var streams = Assert.IsType<RacingStreamProvider>(link.GetType().GetProperty("Streams")?.GetValue(link));

        // * each write of its connection fails from here, and each read goes on
        Assert.NotNull(streams.Connected);
        streams.Connected.Seal();

        if (isCompleting)
        {
            await own.Link.Write([0x62, 0x02, 0x00, 0x07]);
        }
        else
        {
            await own.Link.Send(PublishOf((string.Join('/', Inbox), [7], 8)));
            await Until(() => { return !own.Messages.IsEmpty; });
            Assert.Single(own.Messages).Settle();
        }

        Assert.Contains(connectTimeout, await clock.UntilArmed(connectTimeout, Patience));
        await clock.Advance(connectTimeout - TimeSpan.FromMilliseconds(1));

        var handed = own.Messages.Count;

        await own.Link.Send(PublishOf((string.Join('/', Inbox), [7], 9)));
        await Until(() => { return own.Messages.Count > handed; });
        Assert.Empty(own.Downs);

        await clock.Advance(TimeSpan.FromMilliseconds(1));
        await Until(() => { return !own.Downs.IsEmpty; }, AtOnce);
        Assert.Equal([new BrokerDown()], own.Downs);
        Assert.False(own.Adapter.IsLinked);
    }

    /// <summary>Loses its MQTT link, or ends its stop, on a PUBREL of a Packet Identifier of 0, which no PUBCOMP answers.</summary>
    [Fact]
    public async Task Loses_its_MQTT_link_or_ends_its_stop_on_a_PUBREL_of_a_Packet_Identifier_of_0_no_DISCONNECT_spec_15_29()
    {
        // * its link up; its stop waiting for a message to be settled; a write its broker leaves unread;
        // and a stop's DISCONNECT asked behind that write
        foreach (var when in new[] { "up", "settling", "unread", "asked" })
        {
            await using var own = await LinkedTo((options) =>
            {
                return options with { Delivery = when is "unread" or "asked" ? BrokerDelivery.AtMostOnce : options.Delivery };
            });
            var stopping = Task.CompletedTask;
            Task unwritten = Task.CompletedTask;
            var isStopping = when is "settling" or "asked";

            if (when == "settling")
            {
                await own.Link.Send(PublishOf((string.Join('/', Inbox), [7], 9)));
                await Until(() => { return !own.Messages.IsEmpty; });
            }
            else if (when is "unread" or "asked")
            {
                own.Link.Pause();
                (_, unwritten) = await StalledOf(own.Adapter);
            }

            if (isStopping)
            {
                stopping = own.Adapter.Stop();
                await StillPending(stopping);
            }

            var handedOn = own.Messages.Count;

            // * a PUBLISH to its inbox behind it in one write, never handed on
            await own.Link.Write([0x62, 0x02, 0x00, 0x00, .. EncodedOf(PublishOf((string.Join('/', Inbox), [7], 10)))]);
            await stopping.WaitAsync(AtOnce, Cancelled);
            await Until(() => { return isStopping || !own.Downs.IsEmpty; }, AtOnce);
            Assert.False(own.Adapter.IsLinked);
            own.Link.Resume();
            await own.Link.Closed.WaitAsync(Patience, Cancelled);
            Assert.True(await own.Link.IsClosedWithin(AtOnce));

            if (when == "unread")
            {
                Assert.Equal("the link of ada went down: its broker sent a malformed packet: a Packet Identifier of 0", Assert.IsType<IOException>(await FailureOf(() => { return unwritten; })).Message);
            }

            await Task.WhenAny(unwritten).WaitAsync(Patience, Cancelled);
            Assert.Equal(isStopping ? [] : [new BrokerDown()], own.Downs);
            Assert.Equal(handedOn, own.Messages.Count);
            Assert.All(own.Link.Packets, (packet) =>
            {
                Assert.True(packet is MqttConnectPacket or MqttPublishPacket, $"{packet}");
            });
        }
    }

    /// <summary>Loses its MQTT link on a packet too short for its Packet Identifier, or of one of 0.</summary>
    [Fact]
    public async Task Loses_its_link_no_DISCONNECT_on_a_packet_too_short_for_its_Packet_Identifier_or_of_a_Packet_Identifier_of_0_spec_15_29()
    {
        var kept = new List<string>();

        foreach (var name in Vectors.NamesOf("mqttMalformed"))
        {
            var bytes = Vectors.FromHexadecimal(Vectors.Of("mqttMalformed", name.Data).GetProperty("bytes").GetString()!);
            await using var own = await LinkedTo((options) => { return options; });

            // * a PUBLISH to its inbox behind it in one write, never handed on
            await own.Link.Write([.. bytes, .. EncodedOf(PublishOf((string.Join('/', Inbox), [7], 10)))]);
            await Until(() => { return !own.Downs.IsEmpty || !own.Messages.IsEmpty; });

            if (own.Downs.Count != 1 || !own.Messages.IsEmpty || own.Adapter.IsLinked)
            {
                kept.Add(name.Data);
            }

            Assert.DoesNotContain(own.Link.Packets, (packet) => { return packet is MqttDisconnectPacket; });
        }

        Assert.Empty(kept);
    }

    /// <summary>Refuses what is asked of a link MQTTnet knows down once that link's down is told, never before.</summary>
    [Fact]
    public async Task Refuses_what_is_asked_of_a_link_its_library_knows_down_once_its_down_is_told_spec_15_24()
    {
        HeldConnectedClient? held = null;
        await using var own = await LinkedTo((options) =>
        {
            return options with
            {
                ClientOf = (client) =>
                {
                    return held = new HeldConnectedClient(client);
                },
            };
        });

        Assert.NotNull(held);
        held.IsKnownDown = true;

        Task[] asked = [own.Adapter.Subscribe(["bead", "s", "echo"]), own.Adapter.Unsubscribe(["bead", "s", "echo"]), own.Adapter.Publish(PublicationOf((0, 16)))];

        foreach (var asking in asked)
        {
            await StillPending(asking);
        }

        Assert.Empty(own.Downs);
        own.Link.Cut();

        foreach (var asking in asked)
        {
            var failure = await FailureOf(() =>
            {
                return asking;
            });

            Assert.Equal("the link of ada is not up", Assert.IsType<InvalidOperationException>(failure).Message);
            Assert.Equal([new BrokerDown()], own.Downs);
        }
    }

    /// <summary>Fails what is asked of a link MQTTnet knows down, its end never told, and tells that link down, within its connect timeout.</summary>
    [Fact]
    public async Task Fails_what_is_asked_of_a_link_its_library_knows_down_whose_end_it_never_tells_within_its_connectTimeout_that_link_told_down_spec_15_24()
    {
        HeldConnectedClient? held = null;
        await using var own = await LinkedTo((options) =>
        {
            return options with
            {
                ConnectTimeout = TimeSpan.FromMilliseconds(500),
                ClientOf = (client) =>
                {
                    return held = new HeldConnectedClient(client);
                },
            };
        });

        Assert.NotNull(held);
        held.IsKnownDown = true;

        Task[] asked = [own.Adapter.Subscribe(["bead", "s", "echo"]), own.Adapter.Unsubscribe(["bead", "s", "echo"]), own.Adapter.Publish(PublicationOf((0, 16)))];

        foreach (var asking in asked)
        {
            var failure = await FailureOf(() =>
            {
                return asking;
            });

            Assert.Equal("the link of ada is not up", Assert.IsType<InvalidOperationException>(failure).Message);
        }

        Assert.Equal([new BrokerDown()], own.Downs);
        Assert.False(own.Adapter.IsLinked);
    }

    /// <summary>Takes what is asked of a link from the time it says it is up, MQTTnet's connect not returned yet.</summary>
    [Fact]
    public async Task Takes_what_is_asked_of_a_link_from_the_time_it_says_it_is_up_its_library_still_connecting_spec_15_24()
    {
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                ClientOf = (client) =>
                {
                    return new HeldConnectedClient(client) { Connecting = released.Task };
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        var link = await _script.Link();

        await link.Send(ScriptedLink.ConnAck());
        await Until(() =>
        {
            return adapter.IsLinked;
        });

        var subscribing = adapter.Subscribe(Name);

        await StillPending(subscribing);
        released.SetResult();
        await SubAckOf((link, 1));
        await subscribing.WaitAsync(Patience, Cancelled);
        await starting.WaitAsync(Patience, Cancelled);
        await adapter.Stop().WaitAsync(Patience, Cancelled);
    }

    /// <summary>Fails the start of a name its broker refuses as it ends the link, however it says so.</summary>
    [Fact]
    public async Task Fails_a_start_whose_name_its_MQTT_broker_refuses_as_it_ends_the_link_by_a_SUBACK_of_0x87_a_DISCONNECT_of_0x87_or_both_at_once_and_links_again_without_it_spec_15_21_15_27()
    {
        foreach (var (isAcknowledged, isDisconnected) in RefusingBroker.Endings)
        {
            foreach (var isRefusedFirst in new[] { false, true })
            {
                await using var refusing = new RefusingBroker((isAcknowledged, isDisconnected), 1);
                await using var participant = ParticipantOf(refusing);
                var reported = new ConcurrentQueue<string>();

                string[] names = isRefusedFirst ? ["admin", "interop"] : ["interop", "admin"];

                // ! both begun from one turn, so that their names are asked in this order
                var starts = await participant.Scheduler.Run(() =>
                {
                    return Task.FromResult(names.Select((name) =>
                    {
                        var server = participant.Server(new BrokerTransportServerOptions { Names = [name] });

                        server.Error += (reason, _) =>
                        {
                            reported.Enqueue(reason.Message);
                        };

                        return server.Start();
                    }).ToList());
                });
                var failures = new List<string?>();

                foreach (var start in starts)
                {
                    failures.Add((await Record.ExceptionAsync(() =>
                    {
                        return start.WaitAsync(Patience, Cancelled);
                    }))?.Message);
                }

                // * a DISCONNECT names no subscription: alone, it refuses each one it leaves unanswered
                var isEachRefused = isRefusedFirst && !isAcknowledged;
                var refused = isEachRefused
                    ? "the broker of ada refused one of the 2 subscriptions it left unanswered, bead/s/admin among them: DISCONNECT 0x87, Not authorized"
                    : $"the broker of ada refused the subscription to bead/s/admin: {(isAcknowledged ? "0x87" : "DISCONNECT 0x87, Not authorized")}";
                var permitted = isEachRefused ? "the broker of ada refused one of the 2 subscriptions it left unanswered, bead/s/interop among them: DISCONNECT 0x87, Not authorized" : null;

                Assert.Equal(isRefusedFirst ? [refused, permitted] : [permitted, refused], failures);
                await Until(() =>
                {
                    return refusing.Links.Count == 2 && participant.IsLinked;
                });
                Assert.Empty(reported);
                Assert.Equal(isEachRefused ? [] : ["interop"], participant.Names);
            }
        }
    }

    /// <summary>Asks a started server's refused name again at each link, however its broker says no.</summary>
    [Fact]
    public async Task Asks_again_at_each_link_a_name_its_MQTT_broker_refuses_a_started_server_as_it_ends_the_link_by_a_SUBACK_of_0x87_a_DISCONNECT_of_0x87_or_both_at_once_and_serves_it_once_granted_spec_15_21_15_27()
    {
        foreach (var (isAcknowledged, isDisconnected) in RefusingBroker.Endings)
        {
            await using var refusing = new RefusingBroker((isAcknowledged, isDisconnected), 0);
            await using var participant = ParticipantOf(refusing);
            var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop", "admin"] });
            var reported = new ConcurrentQueue<string>();

            server.Error += (reason, _) =>
            {
                reported.Enqueue(reason.Message);
            };
            await server.Start().WaitAsync(Patience, Cancelled);
            refusing.Refuse(2);
            Assert.Single(refusing.Links).Cut();
            await Until(() =>
            {
                return participant.Names.Count == 2 && refusing.Links.Count == 4 && participant.IsLinked;
            });

            var refusal = $"the name admin is not served: the broker of ada refused the subscription to bead/s/admin: {(isAcknowledged ? "0x87" : "DISCONNECT 0x87, Not authorized")}";

            Assert.Equal([refusal, refusal], reported);
        }
    }

    /// <summary>Reports a DISCONNECT that leaves several names unanswered once on each server, never once a name.</summary>
    [Fact]
    public async Task Reports_once_on_each_server_a_DISCONNECT_of_0x87_that_leaves_several_of_its_names_unanswered_naming_how_many_spec_15_21_15_27()
    {
        await using var refusing = new RefusingBroker((false, true), 0) { Refused = ["admin", "interop", "echo", "other"] };
        await using var participant = ParticipantOf(refusing);
        var reported = new List<ConcurrentQueue<string>>();

        foreach (var names in new string[][] { ["admin", "interop", "echo"], ["other"] })
        {
            var server = participant.Server(new BrokerTransportServerOptions { Names = names });
            var words = new ConcurrentQueue<string>();

            server.Error += (reason, _) =>
            {
                words.Enqueue(reason.Message);
            };
            reported.Add(words);
            await server.Start().WaitAsync(Patience, Cancelled);
        }

        refusing.Refuse(2);
        Assert.Single(refusing.Links).Cut();
        await Until(() =>
        {
            return participant.Names.Count == 4 && refusing.Links.Count == 4 && participant.IsLinked;
        });

        static string RefusalOf(string name)
        {
            return $"the name {name} is not served: the broker of ada refused one of the 4 subscriptions it left unanswered, bead/s/{name} among them: DISCONNECT 0x87, Not authorized";
        }

        // * by whichever of its names it hears refused first
        Assert.Equal(2, reported[0].Count);
        Assert.All(reported[0], (words) =>
        {
            Assert.Contains(words, new[] { RefusalOf("admin"), RefusalOf("interop"), RefusalOf("echo") });
        });
        Assert.Equal([RefusalOf("other"), RefusalOf("other")], reported[1]);
    }

    /// <summary>Takes a DISCONNECT that may refuse a publication for a loss, which refuses no name.</summary>
    [Fact]
    public async Task Refuses_no_name_by_a_DISCONNECT_of_0x87_that_may_refuse_a_publication_unanswered_refused_just_before_by_its_PUBACK_or_of_QoS_0_and_serves_each_at_its_next_link_spec_15_21_15_27()
    {
        foreach (var (isAcknowledged, delivery) in new[] { (false, BrokerDelivery.AtLeastOnce), (true, BrokerDelivery.AtLeastOnce), (false, BrokerDelivery.AtMostOnce) })
        {
            await using var script = MqttScript.Start();
            await using var participant = new BrokerParticipant(new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, Delivery = delivery }), new BrokerParticipantOptions
            {
                Heartbeat = Timeout.InfiniteTimeSpan,
                Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.FromMilliseconds(50)) },
            });
            var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
            var reported = new ConcurrentQueue<string>();

            server.Error += (reason, _) =>
            {
                reported.Enqueue(reason.Message);
            };

            var linking = participant.Start();
            var first = await script.Link();

            await first.Send(ScriptedLink.ConnAck());
            await SubAckOf((first, 1));
            await linking.WaitAsync(Patience, Cancelled);

            // * an OPEN to a name it may not reach, ahead of its own name's SUBSCRIBE
            await using var client = participant.Client();
            var connecting = Record.ExceptionAsync(() =>
            {
                return client.Connect(new BrokerTransportClientConnectOptions { Server = "forbidden", CancellationToken = Cancelled });
            });
            var identifier = (await first.Next<MqttPublishPacket>()).PacketIdentifier;
            var starting = server.Start();

            await first.Next<MqttSubscribePacket>();

            byte[] acknowledged = isAcknowledged ? [0x40, 3, (byte)(identifier >> 8), (byte)identifier, 0x87] : [];

            await first.Write([.. acknowledged, 0xE0, 2, 0x87, 0]);
            first.EndWriting();
            await starting.WaitAsync(Patience, Cancelled);
            Assert.NotNull(await connecting.AsTask().WaitAsync(Patience, Cancelled));

            var second = await script.Link();

            await second.Send(ScriptedLink.ConnAck());
            await SubAckOf((second, 1));
            await SubAckOf((second, 1));
            await Until(() =>
            {
                return participant.IsLinked;
            });
            Assert.Equal(["interop"], participant.Names);
            Assert.Empty(reported);
        }
    }

    /// <summary>Takes a DISCONNECT for the refusal of the name left unanswered, whatever was published behind its SUBSCRIBE.</summary>
    [Fact]
    public async Task Refuses_a_name_by_a_DISCONNECT_of_0x87_whatever_its_participant_published_behind_its_SUBSCRIBE_spec_15_21_15_27()
    {
        foreach (var delivery in new[] { BrokerDelivery.AtLeastOnce, BrokerDelivery.AtMostOnce })
        {
            await using var script = MqttScript.Start();
            await using var participant = new BrokerParticipant(new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, Delivery = delivery }), new BrokerParticipantOptions
            {
                Heartbeat = Timeout.InfiniteTimeSpan,
                Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.FromMilliseconds(50)) },
            });
            var starting = participant.Server(new BrokerTransportServerOptions { Names = ["admin"] }).Start();
            var first = await script.Link();

            await first.Send(ScriptedLink.ConnAck());
            await SubAckOf((first, 1));
            await first.Next<MqttSubscribePacket>();

            await using var client = participant.Client();
            var connecting = Record.ExceptionAsync(() =>
            {
                return client.Connect(new BrokerTransportClientConnectOptions { Server = "elsewhere", CancellationToken = Cancelled });
            });

            await first.Next<MqttPublishPacket>();
            await first.Write([0xE0, 2, 0x87, 0]);
            first.EndWriting();

            var refused = await Record.ExceptionAsync(() =>
            {
                return starting.WaitAsync(Patience, Cancelled);
            });

            Assert.Equal("the broker of ada refused the subscription to bead/s/admin: DISCONNECT 0x87, Not authorized", refused?.Message);
            Assert.NotNull(await connecting.AsTask().WaitAsync(Patience, Cancelled));

            var second = await script.Link();

            await second.Send(ScriptedLink.ConnAck());
            await SubAckOf((second, 1));
            await Until(() =>
            {
                return participant.IsLinked;
            });
            Assert.Empty(participant.Names);
        }
    }

    /// <summary>Links again at a start behind a stop, both asked while its last link's down is told to another listener.</summary>
    [Fact]
    public async Task Stays_linked_at_a_start_behind_a_stop_asked_while_its_last_link_s_down_is_being_told_spec_15_24()
    {
        var adapter = AdapterOf();
        var heard = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var told = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var returned = new ManualResetEventSlim();

        // * one of the application's own, heard ahead of its participant's, which takes its time
        adapter.Down += (_) =>
        {
            heard.TrySetResult();
            returned.Wait(TimeSpan.FromMilliseconds(500));
        };

        await using var participant = new BrokerParticipant(adapter, new BrokerParticipantOptions { Heartbeat = Timeout.InfiniteTimeSpan });

        // * heard behind its participant's: that down was told to it
        adapter.Down += (_) =>
        {
            told.TrySetResult();
        };

        var starting = participant.Start();
        var first = await _script.Link();

        await first.Send(ScriptedLink.ConnAck());
        await SubAckOf((first, 1));
        await starting.WaitAsync(Patience, Cancelled);
        first.Cut();
        await heard.Task.WaitAsync(Patience, Cancelled);
        await participant.Stop().WaitAsync(Patience, Cancelled);

        var again = participant.Start();
        var second = await _script.Link();

        await second.Send(ScriptedLink.ConnAck());
        await SubAckOf((second, 1));
        await again.WaitAsync(Patience, Cancelled);
        returned.Set();
        await told.Task.WaitAsync(Patience, Cancelled);
        await Task.Delay(300, Cancelled);
        Assert.Equal((true, true), (participant.IsLinked, adapter.IsLinked));
    }

    /// <summary>Tells its down to each listener, so that its participant links again though one ahead of it throws.</summary>
    [Fact]
    public async Task Tells_its_down_to_each_of_its_listeners_though_one_throws_its_participant_linked_again_spec_15_24()
    {
        var adapter = AdapterOf();

        adapter.Down += (_) =>
        {
            throw new InvalidOperationException("a listener that throws");
        };

        await using var participant = new BrokerParticipant(adapter, new BrokerParticipantOptions { Heartbeat = Timeout.InfiniteTimeSpan });
        var starting = participant.Start();
        var first = await _script.Link();

        await first.Send(ScriptedLink.ConnAck());
        await SubAckOf((first, 1));
        await starting.WaitAsync(Patience, Cancelled);
        first.Cut();

        var second = await _script.Link();

        await second.Send(ScriptedLink.ConnAck());
        await SubAckOf((second, 1));
        await Until(() =>
        {
            return participant.IsLinked;
        });
        Assert.Equal((true, true), (participant.IsLinked, adapter.IsLinked));
    }

    /// <summary>Takes a DISCONNECT behind answered publications for the refusal of the name left unanswered.</summary>
    [Fact]
    public async Task Refuses_a_name_by_a_DISCONNECT_of_0x87_once_each_publication_before_it_was_answered_by_a_PUBACK_of_two_bytes_of_three_or_of_another_failure_spec_15_21_15_27()
    {
        // * each PUBACK's Reason Code, none where it is of two bytes; the last refused a publication, and
        // another was taken since
        foreach (var codes in new byte?[][] { [null], [0x00], [0x97], [0x87, 0x00] })
        {
            await using var script = MqttScript.Start();
            await using var participant = new BrokerParticipant(new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri }), new BrokerParticipantOptions
            {
                Heartbeat = Timeout.InfiniteTimeSpan,
                Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.FromMilliseconds(50)) },
            });
            var permitted = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
            var refused = participant.Server(new BrokerTransportServerOptions { Names = ["admin"] });
            var reported = new ConcurrentQueue<string>();

            foreach (var server in new[] { permitted, refused })
            {
                server.Error += (reason, _) =>
                {
                    reported.Enqueue(reason.Message);
                };
            }

            var starting = permitted.Start();
            var first = await script.Link();

            await first.Send(ScriptedLink.ConnAck());
            await SubAckOf((first, 1));
            await SubAckOf((first, 1));
            await starting.WaitAsync(Patience, Cancelled);

            var connecting = new List<Task<Exception?>>();

            foreach (var code in codes)
            {
                connecting.Add(Record.ExceptionAsync(() =>
                {
                    return participant.Client().Connect(new BrokerTransportClientConnectOptions { Server = "elsewhere", CancellationToken = Cancelled });
                }).AsTask());

                var identifier = (await first.Next<MqttPublishPacket>()).PacketIdentifier;
                byte[] answered = [(byte)(identifier >> 8), (byte)identifier, .. code is { } told ? [told] : Array.Empty<byte>()];

                await first.Write([0x40, (byte)answered.Length, .. answered]);
            }

            var failing = refused.Start();

            await first.Next<MqttSubscribePacket>();
            await first.Write([0xE0, 2, 0x87, 0]);
            first.EndWriting();
            Assert.Equal("the broker of ada refused the subscription to bead/s/admin: DISCONNECT 0x87, Not authorized", (await FailureOf(() =>
            {
                return failing.WaitAsync(Patience, Cancelled);
            })).Message);
            Assert.All(await Task.WhenAll(connecting).WaitAsync(Patience, Cancelled), Assert.NotNull);

            var second = await script.Link();

            await second.Send(ScriptedLink.ConnAck());
            await SubAckOf((second, 1));
            await SubAckOf((second, 1));
            await Until(() =>
            {
                return participant.IsLinked;
            });
            Assert.Equal(["interop"], participant.Names);
            Assert.Empty(reported);
        }
    }

    /// <summary>Hears a refusal its broker wrote behind a message, whatever ends the WebSocket behind it.</summary>
    [Fact]
    public async Task Fails_a_start_whose_name_its_MQTT_broker_refuses_behind_a_message_over_a_WebSocket_it_closes_behind_that_refusal_spec_15_21_15_27()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        await using var participant = new BrokerParticipant(WebSocketAdapterOf(listener), new BrokerParticipantOptions
        {
            Heartbeat = Timeout.InfiniteTimeSpan,
            Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.FromMilliseconds(50)) },
        });
        var starting = participant.Server(new BrokerTransportServerOptions { Names = ["admin"] }).Start();
        using var upgraded = await UpgradedOf(listener);

        await ReadOf<MqttConnectPacket>(upgraded.Broker);
        await Sent(EncodedOf(ScriptedLink.ConnAck()));

        var inbox = await ReadOf<MqttSubscribePacket>(upgraded.Broker);

        await Sent(EncodedOf(new MqttSubAckPacket { PacketIdentifier = inbox.PacketIdentifier, ReasonCodes = [MqttSubscribeReasonCode.GrantedQoS1] }));

        var name = await ReadOf<MqttSubscribePacket>(upgraded.Broker);

        // * a PUBLISH of QoS 1 to its inbox, the refusal, then its close
        await Sent(
        [
            .. EncodedOf(PublishOf((string.Join('/', Inbox), [2], 9))),
            .. EncodedOf(new MqttSubAckPacket { PacketIdentifier = name.PacketIdentifier, ReasonCodes = [MqttSubscribeReasonCode.NotAuthorized] }),
        ]);
        await upgraded.Broker.CloseOutputAsync(System.Net.WebSockets.WebSocketCloseStatus.NormalClosure, null, Cancelled);

        Assert.Equal("the broker of ada refused the subscription to bead/s/admin: 0x87", (await FailureOf(() =>
        {
            return starting.WaitAsync(Patience, Cancelled);
        })).Message);

        Task Sent(byte[] bytes)
        {
            return upgraded.Broker.SendAsync(bytes, System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
        }
    }

    /// <summary>Lets a caller give up what it asked of a link MQTTnet knows down, its end not told yet.</summary>
    [Fact]
    public async Task Settles_what_is_asked_of_a_link_its_library_knows_down_as_its_caller_gives_it_up_never_once_its_connectTimeout_passed()
    {
        HeldConnectedClient? held = null;
        await using var own = await LinkedTo((options) =>
        {
            return options with
            {
                ConnectTimeout = TimeSpan.FromMinutes(30),
                ClientOf = (client) =>
                {
                    return held = new HeldConnectedClient(client);
                },
            };
        });

        Assert.NotNull(held);
        held.IsKnownDown = true;

        using var given = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        Task[] asked =
        [
            own.Adapter.Subscribe(["bead", "s", "echo"], new BrokerSubscription { CancellationToken = given.Token }),
            own.Adapter.Publish(PublicationOf((0, 16)) with { CancellationToken = given.Token }),
        ];

        foreach (var asking in asked)
        {
            await StillPending(asking);
        }

        await given.CancelAsync();

        foreach (var asking in asked)
        {
            Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
            {
                return asking.WaitAsync(Patience, Cancelled);
            }));
        }

        Assert.Empty(own.Downs);
        held.IsKnownDown = false;
    }

    /// <summary>Loses its MQTT link where a write is cancelled that its caller did not cancel, as a socket ended under it does.</summary>
    [Fact]
    public async Task Loses_its_MQTT_link_where_a_write_is_cancelled_that_its_caller_did_not_cancel()
    {
        HeldConnectedClient? held = null;
        await using var own = await LinkedTo((options) =>
        {
            return options with
            {
                ConnectTimeout = TimeSpan.FromMilliseconds(500),
                ClientOf = (client) =>
                {
                    return held = new HeldConnectedClient(client);
                },
            };
        });

        Assert.NotNull(held);
        held.SendFailure = new OperationCanceledException();

        Assert.Equal("the link of ada was lost: a write of its failed", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return own.Adapter.Publish(PublicationOf((0, 16)));
        })).Message);
        Assert.Equal([new BrokerDown()], own.Downs);
        Assert.False(own.Adapter.IsLinked);
    }

    /// <summary>Leaves its MQTT link to its stop where a write of its failed and nothing it read tells that end.</summary>
    [Fact]
    public async Task Leaves_its_MQTT_link_to_its_stop_where_a_write_of_its_failed_and_nothing_it_read_tells_that_end()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var connectTimeout = TimeSpan.FromMilliseconds(500);
        var half = connectTimeout / 2;
        HeldConnectedClient? held = null;
        await using var own = await LinkedTo((options) =>
        {
            return options with
            {
                ConnectTimeout = connectTimeout,
                Platform = clock,
                ClientOf = (client) =>
                {
                    return held = new HeldConnectedClient(client);
                },
            };
        });

        Assert.NotNull(held);
        held.SendFailure = new MqttCommunicationException(new System.Net.Sockets.SocketException((int)System.Net.Sockets.SocketError.NoBufferSpaceAvailable));

        var publishing = own.Adapter.Publish(PublicationOf((0, 16)));

        Assert.Contains(connectTimeout, await clock.UntilArmed(connectTimeout, Patience));
        await clock.Advance(half);

        var stopping = own.Adapter.Stop();

        // * the wait of its failed write ends first, inside its stop's first bound
        await clock.Advance(half);
        await StillPending(Task.WhenAny(publishing, stopping));
        Assert.Empty(own.Link.PacketsOf<MqttDisconnectPacket>());

        await clock.Advance(half);
        await own.Link.Closed.WaitAsync(Patience, Cancelled);
        Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, Assert.Single(own.Link.PacketsOf<MqttDisconnectPacket>()).ReasonCode);
        own.Link.EndWriting();
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return publishing;
        })).Message);
        Assert.Empty(own.Downs);
    }

    /// <summary>Tells its MQTT link taken over though a publication its library failed for that link's end came first.</summary>
    [Fact]
    public async Task Tells_its_MQTT_link_taken_over_though_a_publication_its_library_failed_for_that_link_s_end_came_first()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var connectTimeout = TimeSpan.FromMilliseconds(500);
        HeldConnectedClient? held = null;
        await using var own = await LinkedTo((options) =>
        {
            return options with
            {
                ConnectTimeout = connectTimeout,
                Platform = clock,
                ClientOf = (client) =>
                {
                    return held = new HeldConnectedClient(client);
                },
            };
        });

        Assert.NotNull(held);
        held.SendFailure = new MqttClientDisconnectedException(new IOException("its connection ended"));

        var publishing = own.Adapter.Publish(PublicationOf((0, 16)));

        await StillPending(publishing);
        await clock.Advance(connectTimeout);
        await StillPending(publishing);
        Assert.Empty(own.Downs);

        await own.Link.Write([0xE0, 0x01, 0x8E]);
        own.Link.EndWriting();
        Assert.Equal("the link of ada was taken over", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return publishing;
        })).Message);
        Assert.Equal([new BrokerDown { IsTakenOver = true }], own.Downs);
    }

    [Fact]
    public async Task Stops_before_its_MQTT_WebSocket_receives_its_CONNACK()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var starting = FailureOf(() => { return adapter.Start(); });
        using var upgraded = await UpgradedOf(listener);
        var stream = upgraded.Peer.GetStream();

        await ConnectReadOf(upgraded.Broker);
        await adapter.Stop().WaitAsync(Patience, Cancelled);
        await starting.WaitAsync(Patience, Cancelled);
        Assert.Equal((8, "03E8"), await NextFrameOf(stream));
        Assert.False(adapter.IsLinked);
        Assert.Empty(downs);

        await stream.WriteAsync(CloseOf((1000, "")), Cancelled);
        upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        Assert.Empty(await FramesToEndOf(stream));
    }

    [Fact]
    public async Task Hands_on_and_acknowledges_nothing_its_broker_sends_over_an_MQTT_WebSocket_once_its_DISCONNECT_went()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        using var upgraded = await LinkedOf((adapter, listener));
        var stream = upgraded.Peer.GetStream();
        var stopping = adapter.Stop();

        Assert.Equal((byte[])[0xE0, 2, 0, 0], await FramePayloadOf(stream, 2));

        // * a PUBLISH of QoS 1 to its inbox as its DISCONNECT is read, then its close awaited
        var publish = EncodedOf(PublishOf((string.Join('/', Inbox), (byte[])[7], 1)));
        await stream.WriteAsync((byte[])[0x82, (byte)publish.Length, .. publish], Cancelled);

        List<(int Opcode, string Payload)> frames = [];

        while (frames is not [.., (8, _)])
        {
            frames.Add(await NextFrameOf(stream) ?? throw new Xunit.Sdk.XunitException("its connection ended before its close"));
        }

        await stream.WriteAsync(CloseOf((1000, "")), Cancelled);
        frames.AddRange(await FramesToEndOf(stream));
        upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        await stopping.WaitAsync(Patience, Cancelled);

        Assert.Equal([(8, "03E8")], frames);
        Assert.Empty(messages);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Sends_one_close_of_1000_over_its_MQTT_WebSocket_when_its_start_gets_no_CONNACK()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener, (options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(300) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var watch = Stopwatch.StartNew();

        async Task<TimeSpan> FailedAfter()
        {
            await FailureOf(() =>
            {
                return adapter.Start();
            });

            return watch.Elapsed;
        }

        var failing = FailedAfter();
        using var upgraded = await UpgradedOf(listener);
        var stream = upgraded.Peer.GetStream();

        await ConnectReadOf(upgraded.Broker);
        Assert.Equal((8, "03E8"), await NextFrameOf(stream));
        await stream.WriteAsync(CloseOf((1000, "")), Cancelled);
        upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        Assert.Empty(await FramesToEndOf(stream));
        Assert.InRange(await failing.WaitAsync(Patience, Cancelled), TimeSpan.Zero, TimeSpan.FromMilliseconds(800));
        Assert.False(adapter.IsLinked);
    }

    [Fact]
    public async Task Sends_one_close_of_1000_over_its_MQTT_WebSocket_when_it_loses_its_link_on_a_packet_it_cannot_read()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        using var upgraded = await LinkedOf((adapter, listener));
        var stream = upgraded.Peer.GetStream();

        // * a packet of the reserved type 0
        await stream.WriteAsync((byte[])[0x82, 2, 0x00, 0x00], Cancelled);
        Assert.Equal((8, "03E8"), await NextFrameOf(stream));
        await stream.WriteAsync(CloseOf((1000, "")), Cancelled);
        upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        Assert.Empty(await FramesToEndOf(stream));

        await Until(() => { return !downs.IsEmpty; });
        Assert.Equal([new BrokerDown()], downs);
        Assert.False(adapter.IsLinked);
    }

    [Fact]
    public async Task Answers_its_broker_s_close_behind_a_DISCONNECT_of_0x8E_over_an_MQTT_WebSocket_its_link_taken_over()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        using var upgraded = await LinkedOf((adapter, listener));
        var stream = upgraded.Peer.GetStream();

        // * Mosquitto's takeover in one write: a DISCONNECT of 0x8E, a close of 1000, then its FIN
        await stream.WriteAsync((byte[])[0x82, 3, 0xE0, 1, 0x8E, .. CloseOf((1000, ""))], Cancelled);
        upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);

        Assert.Equal([(8, "03E8")], await FramesToEndOf(stream));
        await Until(() => { return !downs.IsEmpty; });
        await Task.Delay(1_500, Cancelled);
        Assert.Equal([new BrokerDown { IsTakenOver = true }], downs);
        Assert.False(adapter.IsLinked);
    }

    /// <summary>Loses its link where its broker reads nothing under a steady flow at most once its Keep Alive counted from what was written.</summary>
    [Fact]
    public async Task Loses_its_link_where_its_broker_reads_nothing_under_a_steady_flow_at_most_once_its_Keep_Alive_counted_from_what_was_written()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce, KeepAlive = TimeSpan.FromSeconds(1), ConnectTimeout = TimeSpan.FromMilliseconds(500) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var link = await LinkUp((adapter, _script));
        var payload = new byte[1_048_576];
        var publishing = new List<Task<BrokerPublished>>();
        link.Pause();
        for (var index = 0; index < 64; index += 1)
        {
            publishing.Add(adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = payload }));
        }
        var started = Stopwatch.StartNew();
        try
        {
            while (downs.IsEmpty && started.Elapsed < Patience)
            {
                publishing.Add(adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[1] }));
                await Task.Delay(200, Cancelled);
            }
            Assert.Equal([new BrokerDown()], downs);
            Assert.True(started.Elapsed < TimeSpan.FromSeconds(3));
            var failed = 0;
            foreach (var sent in publishing)
            {
                var failure = await Record.ExceptionAsync(() => { return sent.WaitAsync(Patience, Cancelled); });
                if (failure is null) { Assert.Equal(BrokerPublished.Taken, await sent); }
                else
                {
                    Assert.Contains("no PINGRESP within half its Keep Alive", failure.Message, StringComparison.Ordinal);
                    failed += 1;
                }
            }
            Assert.True(failed > 0);
        }
        finally
        {
            link.Resume();
            await adapter.Stop();
        }
    }

    /// <summary>Holds what waits for its broker to maximumUnsentBytes over a link at most once whose broker reads nothing and loses the connection with a CLOSE of 4000 past it.</summary>
    [Fact]
    public async Task Holds_what_waits_for_its_broker_to_maximumUnsentBytes_over_a_link_at_most_once_whose_broker_reads_nothing_and_loses_the_connection_with_a_CLOSE_of_4000_past_it()
    {
        const long Bound = 1_048_576;
        const int Size = 60_000;
        var adapter = AdapterOf((options) => { return options with { Delivery = BrokerDelivery.AtMostOnce }; });
        await using var participant = new BrokerParticipant(adapter, new BrokerParticipantOptions { Heartbeat = Timeout.InfiniteTimeSpan });
        await using var client = participant.Client(new BrokerTransportClientOptions { MaximumUnsentBytes = Bound });
        var errors = new ConcurrentQueue<string>();
        client.Error += (error) => { errors.Enqueue(error.Message); };
        var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        var link = await _script.Link();
        await link.Send(ScriptedLink.ConnAck());
        var subscribe = await link.Next<MqttSubscribePacket>();
        await link.Send(new MqttSubAckPacket { PacketIdentifier = subscribe.PacketIdentifier, ReasonCodes = [MqttSubscribeReasonCode.GrantedQoS1] });
        var opened = await link.Next<MqttPublishPacket>();
        var open = BrokerParcels.Read(opened.Payload.ToArray()).Parcel!;
        Assert.Equal("bead/s/interop", opened.Topic);
        link.Pause();
        await link.Send(new MqttPublishPacket
        {
            Topic = "bead/i/ada",
            QualityOfServiceLevel = MqttQualityOfServiceLevel.AtMostOnce,
            PayloadSegment = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Accept, Opener = open.Opener, Acceptor = 0xB0B, Sequence = 1, Id = "bob", Incarnation = 0xB0B, Bound = 65_536 }).ToArray(),
        });
        await connecting.WaitAsync(Patience, Cancelled);
        long largest = 0;
        try
        {
            for (var sent = 0; sent * Size < 64 * 1_048_576 && errors.IsEmpty && client.ReadyState == ReadyState.Open; sent += 1)
            {
                try { await client.Send(new TransportMessage(new byte[Size], false)); }
                catch (DisconnectException) { break; }
                // separate writes need real I/O turns while the broker reads nothing
                await Task.Delay(1, Cancelled);
                // ! the send is posted to its participant's turns: the gauge counts it once a turn behind it ran
                await participant.Scheduler.Run(() => { return Task.CompletedTask; });
                var unsent = participant.Gauges().Counts["largestUnsentBytes"];
                Assert.True(unsent <= Bound);
                largest = Math.Max(largest, unsent);
            }
            await Until(() => { return !errors.IsEmpty; });
            Assert.Equal(["the connection to bob is closed with 4000: what waits for its broker would pass maximumUnsentBytes, 1048576 bytes"], errors);
            Assert.True(largest + Size > Bound);
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            Assert.True(adapter.IsLinked);
        }
        finally { link.Resume(); }
        await Until(() =>
        {
            return link.PacketsOf<MqttPublishPacket>().Any((packet) =>
        {
            return packet.Topic == "bead/i/bob" && BrokerParcels.Read(packet.Payload.ToArray()).Parcel?.Kind == BrokerParcelKinds.Close;
        });
        });
        var parcels = link.PacketsOf<MqttPublishPacket>().Where((packet) => { return packet.Topic == "bead/i/bob"; })
            .Select((packet) => { return BrokerParcels.Read(packet.Payload.ToArray()).Parcel!; }).ToArray();
        var data = parcels.Where((parcel) => { return parcel.Kind == BrokerParcelKinds.Data; }).ToArray();
        Assert.NotEmpty(data);
        Assert.Equal(Enumerable.Range(3, data.Length).Select((sequence) => { return (ulong)sequence; }), data.Select((parcel) => { return parcel.Sequence; }));
        Assert.Equal((BrokerParcelKinds.Close, 4000, (ulong)data.Length + 3), (parcels[^1].Kind, parcels[^1].Code, parcels[^1].Sequence));
    }

    /// <summary>Takes a publication at most once once its packet is written holding it while its broker reads nothing.</summary>
    [Fact]
    public async Task Takes_a_publication_at_most_once_once_its_packet_is_written_holding_it_while_its_broker_reads_nothing()
    {
        var adapter = AdapterOf((options) =>
        {
            // The scripted broker reads no packets during the pause. Keep the MQTT heartbeat on
            // the test clock while the actual TCP writes and the test's patience use real time.
            return options with
            {
                Delivery = BrokerDelivery.AtMostOnce,
                Platform = new SteppingClock(DateTimeOffset.UnixEpoch),
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, _script));
        var payload = new byte[1_048_576];
        link.Pause();
        var publishing = Enumerable.Range(0, 64).Select((_) =>
        {
            return adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = payload });
        }).ToArray();

        try
        {
            // the socket's write completion needs real I/O while its broker reads nothing
            await Task.Delay(300, Cancelled);
            Assert.True(publishing.Count((sent) => { return sent.IsCompleted; }) < 64);
            Assert.False(publishing[^1].IsCompleted);
            Assert.True(adapter.IsLinked);
        }
        finally
        {
            link.Resume();
        }
        foreach (var sent in publishing)
        {
            Assert.Equal(BrokerPublished.Taken, await sent.WaitAsync(Patience, Cancelled));
        }
        await adapter.Stop();
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.Equal(64 * payload.Length, link.PacketsOf<MqttPublishPacket>().Sum((packet) =>
        {
            return packet.Payload.Length;
        }));
    }

    /// <summary>Answers a ping with a pong of its payload between a message's fragments.</summary>
    [Fact]
    public async Task Answers_a_ping_with_a_pong_of_its_payload_between_a_message_s_fragments()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        using var upgraded = await UpgradedOf(listener);
        var stream = upgraded.Peer.GetStream();

        Assert.Equal(0x10, (await FramePayloadOf(stream, 2))[0]);
        await stream.WriteAsync((byte[])[0x02, 2, 0x20, 3, 0x89, 4, 0x62, 0x65, 0x61, 0x74, 0x80, 3, 0, 0, 0], Cancelled);
        await starting.WaitAsync(Patience, Cancelled);
        Assert.True(adapter.IsLinked);
        Assert.Equal("beat"u8.ToArray(), await FramePayloadOf(stream, 10));
    }

    /// <summary>Catches a password provider's panic as it is called or polled before any socket opens.</summary>
    [Fact]
    public async Task Catches_a_password_provider_s_panic_as_it_is_called_or_polled_before_any_socket_opens()
    {
        var thrown = new InvalidOperationException("the vault panics");
        Func<CancellationToken, ValueTask<string>>[] providers =
        [
            (_) => { throw thrown; },
            (_) => { return ValueTask.FromException<string>(thrown); },
        ];

        foreach (var provider in providers)
        {
            var adapter = AdapterOf((options) =>
            {
                return options with { Password = null, PasswordProvider = provider };
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var failure = Assert.IsType<IOException>(await FailureOf(() =>
            {
                return adapter.Start();
            }));

            Assert.Equal("the password provider failed", failure.Message);
            Assert.Same(thrown, failure.InnerException);
            Assert.False(adapter.IsLinked);
        }

        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return _script.Link(TimeSpan.FromMilliseconds(50));
        });
    }

    [Fact]
    public async Task Connects_a_link_that_keeps_no_session_its_id_its_Client_Identifier_its_password_under_its_id_or_none_under_a_certificate_Topic_Alias_Maximum_0_its_Maximum_Packet_Size_and_its_Keep_Alive_spec_15_26()
    {
        var asked = 0;
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                KeepAlive = TimeSpan.FromMilliseconds(1_500),
                MaximumPacketSize = 2_048,
                Password = null,
                PasswordProvider = (_) =>
                {
                    return ValueTask.FromResult($"{Password}-{Interlocked.Increment(ref asked)}");
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connect = (await LinkUp((adapter, _script))).Connect;

        Assert.Equal(
            (true, Id, (ushort)2, 2_048u, (ushort)65_535, (ushort)0, Id, $"{Password}-1", 0u),
            (connect.CleanSession, connect.ClientId, connect.KeepAlivePeriod, connect.MaximumPacketSize, connect.ReceiveMaximum, connect.TopicAliasMaximum, connect.Username, Encoding.UTF8.GetString(connect.Password), connect.SessionExpiryInterval));
        Assert.Equal(TransportTypes.Mqtt, adapter.Type);
        await adapter.Stop();

        // * a password asked at each link's start, renewed with each incarnation
        var again = (await LinkUp((adapter, _script))).Connect;

        Assert.Equal($"{Password}-2", Encoding.UTF8.GetString(again.Password));
        await adapter.Stop();

        // under a client certificate its broker ties to its id, over TLS: neither User Name nor Password
        await using (var secured = MqttScript.Start(Certificate.Value))
        {
            var certified = new MqttBrokerAdapter(new MqttBrokerAdapterOptions
            {
                Id = Id,
                Tls = CertifiedOf(true),
                Uri = secured.Uri,
            });
            await using var certifiedEnd = AdapterEnd.Of(certified);
            var bare = (await LinkUp((certified, secured))).Connect;

            Assert.Equal((Id, (string?)null, (byte[]?)null, true), (bare.ClientId, bare.Username, bare.Password, certified.IsSecure));
            await certified.Stop();
        }

        // * under the authorities alone, its broker judged by them: its User Name and its Password
        await using (var secured = MqttScript.Start(Certificate.Value))
        {
            secured.IsTakingNoCertificate = true;

            var trusting = new MqttBrokerAdapter(new MqttBrokerAdapterOptions
            {
                Id = Id,
                Password = Password,
                Tls = new TlsOptions { Authorities = SelfSigned.Value.Pem },
                Uri = secured.Uri,
            });
            await using var trustingEnd = AdapterEnd.Of(trusting);
            var named = (await LinkUp((trusting, secured))).Connect;

            Assert.Equal((Id, Password, true), (named.Username, Encoding.UTF8.GetString(named.Password), trusting.IsSecure));
            await trusting.Stop();
        }

        // a certificate in the clear is refused as it is built, and so are authorities alone: its URL
        // and its TLS are one record (spec 15.39)
        foreach (var tls in new[] { CertifiedOf(false), new TlsOptions { Authorities = SelfSigned.Value.Pem } })
        {
            Assert.StartsWith("an adapter's tls is carried over mqtts or wss", Assert.Throws<ArgumentException>(() =>
            {
                return new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Tls = tls, Uri = _script.Uri });
            }).Message, StringComparison.Ordinal);
        }
    }


    [Fact]
    public async Task Fails_its_start_on_a_refusing_CONNACK_naming_its_code_and_its_MQTT_5_name()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);

        foreach (var (code, name) in new (byte, string?)[]
        {
            (0x80, "Unspecified error"),
            (0x81, "Malformed Packet"),
            (0x82, "Protocol Error"),
            (0x83, "Implementation specific error"),
            (0x84, "Unsupported Protocol Version"),
            (0x85, "Client Identifier not valid"),
            (0x86, "Bad User Name or Password"),
            (0x87, "Not authorized"),
            (0x88, "Server unavailable"),
            (0x89, "Server busy"),
            (0x8A, "Banned"),
            (0x8C, "Bad authentication method"),
            (0x90, "Topic Name invalid"),
            (0x95, "Packet too large"),
            (0x97, "Quota exceeded"),
            (0x99, "Payload format invalid"),
            (0x9A, "Retain not supported"),
            (0x9B, "QoS not supported"),
            (0x9C, "Use another server"),
            (0x9D, "Server moved"),
            (0x9F, "Connection rate exceeded"),
            (0x01, null),
        })
        {
            var starting = adapter.Start();
            var link = await _script.Link();

            await link.Send(new MqttConnAckPacket
            {
                ReasonCode = (MqttConnectReasonCode)code,
                MaximumQoS = MqttQualityOfServiceLevel.ExactlyOnce,
                RetainAvailable = true,
                SharedSubscriptionAvailable = true,
            });
            var reason = string.Create(CultureInfo.InvariantCulture, $"0x{code:X2}") + (name is null ? "" : $", {name}");
            var refused = Assert.IsType<IOException>(await FailureOf(() =>
            {
                return starting;
            }));

            Assert.Equal($"its broker refused the link of ada: CONNACK {reason}", refused.Message);
            Assert.False(adapter.IsLinked);
            await link.Closed.WaitAsync(Patience, Cancelled);
            Assert.IsType<MqttConnectPacket>(Assert.Single(link.Packets));
        }

        Assert.Empty(downs);
    }

    [Fact]
    public async Task Fails_its_start_on_a_CONNACK_whose_Session_Present_is_1_its_DISCONNECT_of_0x82_sent_before_it_closes_spec_15_26()
    {
        // * a PUBLISH behind its CONNACK in one write, dropped
        byte[] answer = [0x20, 0x03, 0x01, 0x00, 0x00, .. EncodedOf(PublishOf((string.Join('/', Inbox), [7], 9)))];
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        var link = await _script.Link();

        await link.Write(answer);
        Assert.Contains("Session Present 1", (await FailureOf(() => { return starting; })).Message, StringComparison.Ordinal);
        Assert.False(adapter.IsLinked);
        Assert.Equal(MqttDisconnectReasonCode.ProtocolError, (await link.Next<MqttDisconnectPacket>()).ReasonCode);
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.False(link.IsReset);
        Assert.Equal(2, link.Packets.Count);
        Assert.Empty(downs);
        Assert.Empty(messages);

        await LinkUp((adapter, _script));
        Assert.True(adapter.IsLinked);
        await adapter.Stop();
        Assert.Empty(downs);

        // * over a WebSocket, its close of 1000 behind its DISCONNECT
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var web = WebSocketAdapterOf(listener);
        await using var webEnd = AdapterEnd.Of(web);
        var opening = web.Start();
        using var upgraded = await UpgradedOf(listener);
        var stream = upgraded.Peer.GetStream();

        await ConnectReadOf(upgraded.Broker);
        await stream.WriteAsync(FrameOf(answer), Cancelled);
        Assert.Contains("Session Present 1", (await FailureOf(() => { return opening; })).Message, StringComparison.Ordinal);
        Assert.StartsWith("E0", (await NextFrameOf(stream))?.Payload, StringComparison.Ordinal);
        Assert.Equal((8, "03E8"), await NextFrameOf(stream));
        await stream.WriteAsync(CloseOf((1000, "")), Cancelled);
        upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        Assert.Empty(await FramesToEndOf(stream));
    }

    [Fact]
    public async Task Ends_its_connection_five_seconds_after_its_start_failed_on_a_Session_Present_of_1_its_broker_silent_behind_its_DISCONNECT_spec_15_26()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        await using var script = MqttScript.Start(options: new MqttScriptOptions { IsHalfOpen = true });
        var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, Platform = clock });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        var link = await script.Link();

        await link.Write([0x20, 0x03, 0x01, 0x00, 0x00]);
        await FailureOf(() => { return starting; });
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.False(link.IsReset);
        Assert.IsType<MqttDisconnectPacket>(link.Packets[^1]);
        Assert.Contains(CloseBound, await clock.UntilArmed(CloseBound, Patience));

        // * its broker's end still read, 1 ms before its bound
        await clock.Advance(CloseBound - TimeSpan.FromMilliseconds(1));
        Assert.False(await link.IsClosedWithin(Moment));
        await clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.True(await link.IsClosedWithin(AtOnce));
    }

    [Fact]
    public async Task Fails_its_start_on_a_CONNACK_whose_Maximum_QoS_is_0_naming_it_spec_15_26()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var limited = ScriptedLink.ConnAck();

        limited.MaximumQoS = MqttQualityOfServiceLevel.AtMostOnce;

        var limiting = adapter.Start();
        var link = await _script.Link();

        await link.Send(limited);
        Assert.Contains("the broker of ada says Maximum QoS 0, and its link is of QoS 1", (await FailureOf(() =>
        {
            return limiting;
        })).Message, StringComparison.Ordinal);
        Assert.Empty(downs);

        // * a start that fails sends nothing: no DISCONNECT
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.IsType<MqttConnectPacket>(Assert.Single(link.Packets));

        // a CONNACK that refuses fails it too, naming its reason
        var starting = adapter.Start();
        var refused = await _script.Link();

        await refused.Send(new MqttConnAckPacket { ReasonCode = MqttConnectReasonCode.BadUserNameOrPassword, MaximumQoS = MqttQualityOfServiceLevel.ExactlyOnce, RetainAvailable = true, SharedSubscriptionAvailable = true });
        Assert.Contains("CONNACK 0x86, Bad User Name or Password", (await FailureOf(() =>
        {
            return starting;
        })).Message, StringComparison.Ordinal);

        // and so does no CONNACK within connectTimeout
        var waiting = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(200) };
        });
        await using var waitingEnd = AdapterEnd.Of(waiting);

        Assert.Contains("no CONNACK within 200 ms", Assert.IsType<TimeoutException>(await FailureOf(() =>
        {
            return waiting.Start();
        })).Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Fails_its_start_where_its_broker_cannot_be_reached_over_TCP_TLS_or_a_WebSocket_naming_why()
    {
        // a port no one listens on
        using var closed = new ClosedPort();
        var port = closed.Port;

        foreach (var uri in new[] { $"mqtt://127.0.0.1:{port}", $"mqtts://127.0.0.1:{port}", $"ws://127.0.0.1:{port}/mqtt", $"wss://127.0.0.1:{port}/mqtt" })
        {
            var adapter = AdapterOf((options) =>
            {
                return options with { Uri = new Uri(uri) };
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);

            Assert.Contains("the link of ada ended before its CONNACK", Assert.IsType<IOException>(await FailureOf(() =>
            {
                return adapter.Start();
            })).Message, StringComparison.Ordinal);
            Assert.Equal((false, 0), (adapter.IsLinked, downs.Count));
        }
    }

    // spec 13.4.2: the platform's resolver stood in for, process-wide, as the broker's classes run alone
    [Fact]
    public async Task Reaches_a_localhost_name_on_the_loopback_whatever_the_platforms_resolver_answers_over_TCP()
    {
        using var resolver = new StandInResolver();
        await using var listener = new HeadListener();
        var adapter = AdapterOf((options) =>
        {
            return options with { Uri = new Uri($"mqtt://bead-probe.localhost:{listener.Port}") };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);

        // * its CONNECT reaches the listener, which answers nothing
        await FailureOf(() =>
        {
            return adapter.Start();
        });

        Assert.All(await listener.Next(), (connect) =>
        {
            Assert.Equal(0x10, connect[0]);
        });
        Assert.Empty(resolver.Asked);
    }

    // spec 13.4.2
    [Fact]
    public async Task Reaches_a_localhost_name_on_the_loopback_whatever_the_platforms_resolver_answers_over_a_WebSocket()
    {
        using var resolver = new StandInResolver();
        await using var listener = new HeadListener();
        var adapter = AdapterOf((options) =>
        {
            return options with { Uri = new Uri($"ws://bead-probe.localhost:{listener.Port}/mqtt") };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);

        // * its upgrade reaches the listener, which answers nothing
        await FailureOf(() =>
        {
            return adapter.Start();
        });

        Assert.All(await listener.Next(), (head) =>
        {
            Assert.StartsWith("GET /mqtt HTTP/1.1\r\n", head, StringComparison.Ordinal);
            Assert.Contains($"Host: bead-probe.localhost:{listener.Port}\r\n", head, StringComparison.Ordinal);
        });
        Assert.Empty(resolver.Asked);
    }

    // spec 13.4.2
    [Fact]
    public async Task Connects_a_host_written_127_0_0_1_or_127_1_to_the_loopback_asking_no_resolver_and_names_it_127_0_0_1()
    {
        using var resolver = new StandInResolver();

        foreach (var host in new[] { "127.0.0.1.", "127.1" })
        {
            await using var listener = new HeadListener();
            var tcp = AdapterOf((options) =>
            {
                return options with { Uri = new Uri($"mqtt://{host}:{listener.Port}") };
            });
            await using var tcpEnd = AdapterEnd.Of(tcp);
            var webSocket = AdapterOf((options) =>
            {
                return options with { Uri = new Uri($"ws://{host}:{listener.Port}/mqtt") };
            });
            await using var webSocketEnd = AdapterEnd.Of(webSocket);

            // * its CONNECT, then its upgrade, reach the listener on 127.0.0.1, which answers nothing
            await FailureOf(() =>
            {
                return tcp.Start();
            });
            await FailureOf(() =>
            {
                return webSocket.Start();
            });

            var heads = await listener.Next();

            Assert.Equal(0x10, heads[0][0]);
            Assert.Contains($"Host: 127.0.0.1:{listener.Port}\r\n", heads[^1], StringComparison.Ordinal);
            Assert.True(tcp.IsSecure);
        }

        Assert.Empty(resolver.Asked);
    }

    // spec 13.4; RFC 3696 §2
    [Fact]
    public void Refuses_a_host_the_URL_Standard_fails_on_foo_123_or_x_20_localhost_before_any_socket_opens()
    {
        using var resolver = new StandInResolver();

        foreach (var uri in new[] { "mqtt://foo.123:1883", "ws://foo.123:9001/mqtt" })
        {
            var refused = Assert.Throws<ArgumentException>(() =>
            {
                return new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Uri = new Uri(uri) });
            });

            Assert.Equal("an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host (Parameter 'options')", refused.Message);
        }

        // ! .NET's Uri, which the options take, refuses a percent-escaped host as it parses it
        Assert.Throws<UriFormatException>(() =>
        {
            return new Uri("mqtt://x%20.localhost:1883");
        });
        Assert.Empty(resolver.Asked);
    }

    // spec 13.4.2: the platform's proxy stood in for, process-wide, as the broker's classes run alone
    [Fact]
    public async Task Sends_nothing_through_the_platforms_proxy_to_a_host_on_the_loopback()
    {
        await using var proxy = new StandInProxy();

        foreach (var host in new[] { "bead-probe.localhost", "127.0.0.1" })
        {
            await using var listener = new HeadListener();
            var adapter = AdapterOf((options) =>
            {
                return options with { Uri = new Uri($"ws://{host}:{listener.Port}/mqtt") };
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);

            await FailureOf(() =>
            {
                return adapter.Start();
            });

            Assert.All(await listener.Next(), (head) =>
            {
                Assert.Contains($"Host: {host}:{listener.Port}\r\n", head, StringComparison.Ordinal);
            });
        }

        Assert.Empty(proxy.Asked);
        Assert.Empty(proxy.Listener.Heads);
    }

    [Fact]
    public async Task Fails_its_start_over_TLS_where_its_broker_s_certificate_chains_to_no_authority_it_trusts()
    {
        await using var secured = MqttScript.Start(Certificate.Value);
        var untrusting = new MqttBrokerAdapter(new MqttBrokerAdapterOptions
        {
            Id = Id,
            Tls = CertifiedOf(false),
            Uri = secured.Uri,
        });
        await using var untrustingEnd = AdapterEnd.Of(untrusting);

        Assert.Contains("the link of ada ended before its CONNACK", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return untrusting.Start();
        })).Message, StringComparison.Ordinal);

        // * no CONNECT went: its broker's certificate was refused before it
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return secured.Link(TimeSpan.FromMilliseconds(200));
        });
    }

    // spec 15.39
    [Fact]
    public async Task Links_over_TLS_by_a_host_its_broker_s_certificate_names_and_fails_its_start_by_one_it_does_not()
    {
        var tls = new TlsOptions { Authorities = Pki.Read("root.pem") };

        // * each leaf names one host alone, which takes it, and the other host of the same script refuses it
        foreach (var (serving, named, other) in new[] { ("named-server", "localhost", "127.0.0.1"), ("addressed-server", "127.0.0.1", "localhost") })
        {
            using var certificate = Pki.Serving(serving);
            await using var secured = MqttScript.Start(certificate);

            secured.IsTakingNoCertificate = true;

            var taken = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Tls = tls, Uri = new Uri($"mqtts://{named}:{secured.Uri.Port}") });
            await using var takenEnd = AdapterEnd.Of(taken);

            await LinkUp((taken, secured));
            await taken.Stop();

            var refused = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Tls = tls, Uri = new Uri($"mqtts://{other}:{secured.Uri.Port}") });
            await using var refusedEnd = AdapterEnd.Of(refused);

            Assert.Contains("the link of ada ended before its CONNACK", Assert.IsType<IOException>(await FailureOf(() =>
            {
                return refused.Start();
            })).Message, StringComparison.Ordinal);

            // * no CONNECT went: its broker's certificate was refused before it
            await Assert.ThrowsAsync<TimeoutException>(() =>
            {
                return secured.Link(TimeSpan.FromMilliseconds(200));
            });
        }
    }

    // spec 15.39
    [Fact]
    public async Task Links_over_wss_to_a_broker_under_the_authorities_it_is_given()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);

        listener.Start();

        // * the test kit's TLS front, under a leaf of the PKI's root, before a WebSocket answered by hand
        await using var front = TlsFront.Start(((IPEndPoint)listener.LocalEndpoint).Port, new TlsFrontOptions { IsRequiring = false, Serving = "named-server" });
        var adapter = WebSocketAdapterOf(listener, (options) =>
        {
            return options with { Tls = new TlsOptions { Authorities = Pki.Read("root.pem") }, Uri = new Uri($"wss://localhost:{front.Port}/mqtt") };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        using var upgraded = await UpgradedOf(listener);

        await ConnectReadOf(upgraded.Broker);
        await upgraded.Broker.SendAsync(EncodedOf(ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
        await starting.WaitAsync(Patience, Cancelled);
        Assert.True(adapter.IsSecure);
        await StoppedOver((adapter, upgraded));
    }

    // spec 15.39; decision 0003
    [Fact]
    public async Task Presents_its_client_certificate_at_each_MQTT_link_and_holds_its_key_until_that_link_s_end_alone()
    {
        // * the script takes no link without a certificate
        await using var secured = MqttScript.Start(Certificate.Value);
        var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Tls = CertifiedOf(true), Uri = secured.Uri });
        await using var adapterEnd = AdapterEnd.Of(adapter);

        for (var link = 0; link < 3; link += 1)
        {
            await LinkUp((adapter, secured));
            var key = KeyOf(adapter);

            Assert.NotEqual(IntPtr.Zero, key.Handle);
            await adapter.Stop().WaitAsync(Patience, Cancelled);
            await LetGoOf(key);
        }

        // * and at its loss, whatever a listener of that loss throws
        adapter.Down += (_) =>
        {
            throw new InvalidOperationException("a listener's own");
        };

        var lost = await LinkUp((adapter, secured));
        var lostKey = KeyOf(adapter);

        lost.Cut();
        await LetGoOf(lostKey);

        // * and at the end of a start stopped within its handshake, which its broker never answers
        using var silent = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);

        silent.Start();

        foreach (var scheme in new[] { "mqtts", "wss" })
        {
            var stopped = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Tls = CertifiedOf(true), Uri = new Uri($"{scheme}://127.0.0.1:{((IPEndPoint)silent.LocalEndpoint).Port}/mqtt") });
            await using var stoppedEnd = AdapterEnd.Of(stopped);
            var starting = FailureOf(() => { return stopped.Start(); });
            using var peer = await silent.AcceptTcpClientAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled);

            Assert.NotEqual(0, await peer.GetStream().ReadAsync(new byte[1], Cancelled).AsTask().WaitAsync(Patience, Cancelled));
            var held = KeyOf(stopped);

            await stopped.Stop().WaitAsync(Patience, Cancelled);
            Assert.IsType<IOException>(await starting);
            await LetGoOf(held);
        }
    }

    // spec 15.39
    [Fact]
    public async Task Presents_its_client_certificate_at_each_link_over_an_MQTT_WebSocket()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);

        listener.Start();
        await using var front = TlsFront.Start(((IPEndPoint)listener.LocalEndpoint).Port, new TlsFrontOptions { Serving = "named-server" });
        var adapter = WebSocketAdapterOf(listener, (options) =>
        {
            return options with { Password = null, Tls = Pki.Client(), Uri = new Uri($"wss://localhost:{front.Port}/mqtt") };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);

        for (var link = 0; link < 2; link += 1)
        {
            var starting = adapter.Start();
            using var upgraded = await UpgradedOf(listener);

            await ConnectReadOf(upgraded.Broker);
            await upgraded.Broker.SendAsync(EncodedOf(ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
            await starting.WaitAsync(Patience, Cancelled);
            var key = KeyOf(adapter);

            await StoppedOver((adapter, upgraded));
            await LetGoOf(key);
        }
    }

    // spec 13.4, 15.39; RFC 6066 §3: the platform's resolver stood in for, process-wide, as the broker's classes run alone
    [Fact]
    public async Task Links_over_TLS_naming_its_broker_without_its_final_dot()
    {
        // * localhost. is off the loopback, so a resolver is asked, which answers the loopback
        using var resolver = new StandInResolver(IPAddress.Loopback);
        // ! TLS 1.2 beside 1.3: on Windows, after TLS 1.2 to a host, a front of TLS 1.3 alone at that
        // host refuses a client given authorities alone, its alert ProtocolVersion
        var serving = new TlsFrontOptions { IsRequiring = false, Protocol = SslProtocols.Tls12 | SslProtocols.Tls13, Serving = "named-server" };

        MqttBrokerAdapter AdapterTo(string host, int port)
        {
            return new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Tls = new TlsOptions { Authorities = Pki.Read("root.pem") }, Uri = new Uri($"mqtts://{host}:{port}") });
        }

        // * the leaf names localhost alone, which the handshake checked
        await using (var front = TlsFront.Start(_script.Uri.Port, serving))
        {
            var adapter = AdapterTo("localhost.", front.Port);
            await using var adapterEnd = AdapterEnd.Of(adapter);

            await LinkUp((adapter, _script));
            await adapter.Stop();

            Assert.Equal(["localhost."], resolver.Asked.Distinct());
            Assert.Equal(["localhost"], front.ServerNames.Distinct());
        }

        // * a name the leaf does not hold refused on it, no CONNECT reaching the broker: its own
        // callback refuses it, which names no reason, and the chain is the one taken above
        await using (var front = TlsFront.Start(_script.Uri.Port, serving))
        {
            var adapter = AdapterTo("other.localhost.", front.Port);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var refused = await FailureOf(() =>
            {
                return adapter.Start();
            });

            await front.Ended(1).WaitAsync(Patience, Cancelled);
            Assert.NotEmpty(TlsRefusals.Of(refused));
            Assert.Equal(["other.localhost"], front.ServerNames.Distinct());
            Assert.Equal(0, front.Piped);
        }
    }

    // spec 13.4, 15.39; RFC 6066 §3
    [Fact]
    public async Task Links_over_a_secure_WebSocket_naming_its_broker_without_its_final_dot()
    {
        using var resolver = new StandInResolver(IPAddress.Loopback);
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        var serving = new TlsFrontOptions { IsRequiring = false, Protocol = SslProtocols.Tls12 | SslProtocols.Tls13, Serving = "named-server" };

        listener.Start();

        MqttBrokerAdapter AdapterTo(string host, int port)
        {
            return WebSocketAdapterOf(listener, (options) =>
            {
                return options with { Tls = new TlsOptions { Authorities = Pki.Read("root.pem") }, Uri = new Uri($"wss://{host}:{port}/mqtt") };
            });
        }

        // * the leaf names localhost alone, which the handshake checked, and the upgrade's Host keeps the dot
        await using (var front = TlsFront.Start(((IPEndPoint)listener.LocalEndpoint).Port, serving))
        {
            var adapter = AdapterTo("localhost.", front.Port);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var starting = adapter.Start();
            using var upgraded = await UpgradedOf(listener);

            await ConnectReadOf(upgraded.Broker);
            await upgraded.Broker.SendAsync(EncodedOf(ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
            await starting.WaitAsync(Patience, Cancelled);
            await adapter.Stop();

            Assert.Contains($"Host: localhost.:{front.Port}\r\n", upgraded.Head, StringComparison.Ordinal);
            Assert.Equal(["localhost."], resolver.Asked.Distinct());
            Assert.Equal(["localhost"], front.ServerNames.Distinct());
        }

        // * a name the leaf does not hold refused on it, no upgrade reaching the broker
        await using (var front = TlsFront.Start(((IPEndPoint)listener.LocalEndpoint).Port, serving))
        {
            var adapter = AdapterTo("other.localhost.", front.Port);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var refused = await FailureOf(() =>
            {
                return adapter.Start();
            });

            await front.Ended(1).WaitAsync(Patience, Cancelled);
            Assert.Contains(TlsRefusals.Of(refused), (message) =>
            {
                return message.Contains("RemoteCertificateNameMismatch", StringComparison.Ordinal);
            });
            Assert.Equal(["other.localhost"], front.ServerNames.Distinct());
            Assert.Equal(0, front.Piped);
        }
    }

    [Fact]
    public async Task Keeps_a_Server_Keep_Alive_shorter_than_its_own_a_PINGREQ_once_nothing_went_for_that_long_spec_15_26()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { KeepAlive = TimeSpan.FromSeconds(30) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var answer = ScriptedLink.ConnAck();

        answer.ServerKeepAlive = 1;

        var link = await LinkUp((adapter, _script), (answer, null));
        var watch = Stopwatch.StartNew();

        await link.Next<MqttPingReqPacket>(TimeSpan.FromSeconds(3));
        Assert.True(watch.Elapsed < TimeSpan.FromMilliseconds(2_500), $"its PINGREQ went after {watch.ElapsedMilliseconds} ms");
        await link.Send(MqttPingRespPacket.Instance);
        await adapter.Stop();
    }

    // spec 15.26: MQTTnet's loop on its own period keeps it; a bump that applies the Server Keep Alive fails here
    [Fact]
    public async Task Keeps_its_own_Keep_Alive_under_a_Server_Keep_Alive_of_0_or_longer_than_its_own_spec_15_26()
    {
        foreach (var server in new byte[] { 0, 3 })
        {
            var adapter = AdapterOf((options) =>
            {
                return options with { KeepAlive = TimeSpan.FromSeconds(1) };
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var starting = adapter.Start();
            var link = await _script.Link();

            // * a CONNACK written by hand, its Server Keep Alive (0x13) on the wire: MQTTnet's encoder
            // writes none of 0
            await link.Write([0x20, 0x06, 0, 0, 0x03, 0x13, 0, server]);
            await starting.WaitAsync(Patience, Cancelled);

            var watch = Stopwatch.StartNew();

            await link.Next<MqttPingReqPacket>(TimeSpan.FromSeconds(3));
            Assert.True(watch.Elapsed < TimeSpan.FromMilliseconds(2_500), $"{server}: its PINGREQ went after {watch.ElapsedMilliseconds} ms");
            await link.Send(MqttPingRespPacket.Instance);
            await adapter.Stop();
        }
    }

    [Fact]
    public async Task Loses_its_link_once_its_PINGREQ_has_no_PINGRESP_within_half_its_Keep_Alive_in_force_spec_15_26()
    {
        // * a CONNACK of 0x00 that names no Server Keep Alive, one of 2 under a Keep Alive of 30,
        // and one of 0 (0x13), each on a script of its own
        await Task.WhenAll(
            LostUnanswered(("none", TimeSpan.FromSeconds(2), [0x20, 0x03, 0, 0, 0])),
            LostUnanswered(("2 of 30", TimeSpan.FromSeconds(30), [0x20, 0x06, 0, 0, 0x03, 0x13, 0, 2])),
            LostUnanswered(("0", TimeSpan.FromSeconds(2), [0x20, 0x06, 0, 0, 0x03, 0x13, 0, 0])));

        // * a SUBSCRIBE and two QoS 1 PUBLISHes awaiting, one each side of it: its link told down
        // first, then each failed in the loss's words, none in a refusal's
        {
            await using var script = MqttScript.Start();
            var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, KeepAlive = TimeSpan.FromSeconds(1) });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var log = new ConcurrentQueue<string>();

            adapter.Down += (_) =>
            {
                log.Enqueue("down");
            };

            var link = await LinkUp((adapter, script));

            Task Logged(Task call)
            {
                return call.ContinueWith(
                    (settled) =>
                    {
                        log.Enqueue(settled.Exception is { } failed ? $"failed: {failed.InnerException?.Message}" : "settled");
                    },
                    CancellationToken.None,
                    TaskContinuationOptions.ExecuteSynchronously,
                    TaskScheduler.Default);
            }

            var before = Logged(adapter.Publish(new BrokerPublication { Topic = ["bead", "i", "bob"], Payload = (byte[])[1] }));

            await link.Next<MqttPublishPacket>();

            var subscribing = Logged(adapter.Subscribe(Name));

            await link.Next<MqttSubscribePacket>();

            var after = Logged(adapter.Publish(new BrokerPublication { Topic = ["bead", "i", "bob"], Payload = (byte[])[2] }));

            await link.Next<MqttPublishPacket>();
            await link.Next<MqttPingReqPacket>(TimeSpan.FromSeconds(4));
            await Task.WhenAll(before, subscribing, after).WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
            Assert.Equal("down", log.First());
            Assert.Equal(4, log.Count);
            Assert.All(log.Skip(1), (line) =>
            {
                Assert.StartsWith("failed: ", line, StringComparison.Ordinal);
                Assert.DoesNotContain("refused", line, StringComparison.Ordinal);
            });
        }

        // * a server's start on an up link, its SUBACK withheld: told down, then started, nothing
        // reported
        {
            await using var script = MqttScript.Start();
            await using var participant = new BrokerParticipant(new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, KeepAlive = TimeSpan.FromSeconds(1) }), new BrokerParticipantOptions { Heartbeat = Timeout.InfiniteTimeSpan });
            await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
            var told = new ConcurrentQueue<string>();
            var reported = new ConcurrentQueue<string>();

            participant.Debug += (debugEvent) =>
            {
                if (debugEvent.Event is "link" or "report")
                {
                    told.Enqueue(debugEvent.Event == "link" ? $"link {debugEvent.State}" : $"report {debugEvent.Report}");
                }
            };
            participant.Error += (reason) =>
            {
                reported.Enqueue(reason.Message);
            };
            server.Error += (reason, _) =>
            {
                reported.Enqueue(reason.Message);
            };

            var linking = participant.Start();
            var link = await script.Link();

            await link.Send(ScriptedLink.ConnAck());
            await SubAckOf((link, 1));
            await linking.WaitAsync(Patience, Cancelled);

            var starting = server.Start();

            await link.Next<MqttSubscribePacket>();
            await starting.WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
            Assert.Equal(["link up", "link down"], told);
            Assert.Empty(reported);
        }
    }

    [Fact]
    public async Task Counts_its_first_Keep_Alive_from_its_CONNECT_however_long_its_CONNACK_takes_spec_15_26()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var adapter = AdapterOf((options) =>
        {
            return options with { KeepAlive = TimeSpan.FromSeconds(2), Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        var link = await _script.Link();

        await Task.Delay(TimeSpan.FromMilliseconds(20), Cancelled);
        await clock.Advance(TimeSpan.FromMilliseconds(1_500));
        await link.Send(ScriptedLink.ConnAck());
        await starting.WaitAsync(Patience, Cancelled);
        await clock.Advance(TimeSpan.FromMilliseconds(499));
        await Task.Delay(Moment, Cancelled);
        Assert.Empty(link.PacketsOf<MqttPingReqPacket>());
        await clock.Advance(TimeSpan.FromMilliseconds(1));
        await link.Next<MqttPingReqPacket>(Patience);
    }

    [Fact]
    public async Task Dates_its_Keep_Alive_from_the_last_packet_it_wrote_whatever_it_reads_and_takes_a_PINGRESP_alone_for_the_answer_to_its_PINGREQ_spec_15_26()
    {
        // * its own Keep Alive, then a shorter Server Keep Alive, the same timer
        foreach (var (keepAlive, told) in new[] { (2, 0), (30, 2) })
        {
            var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
            var connAck = ScriptedLink.ConnAck();

            connAck.ServerKeepAlive = (ushort)told;

            await using var own = await LinkedTo((options) =>
            {
                return options with { Delivery = BrokerDelivery.AtMostOnce, KeepAlive = TimeSpan.FromSeconds(keepAlive), Platform = clock };
            }, connAck);

            Assert.Equal(keepAlive, own.Link.Connect.KeepAlivePeriod);

            // * a publication each 1,500 ms, no answer to any: no PINGREQ
            for (var index = 0; index < 4; index += 1)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(20), Cancelled);
                await clock.Advance(TimeSpan.FromMilliseconds(1_500));
                Assert.Equal(BrokerPublished.Taken, await own.Adapter.Publish(PublicationOf((index, 16))));
            }

            await Task.Delay(TimeSpan.FromMilliseconds(20), Cancelled);
            await clock.Advance(TimeSpan.FromMilliseconds(1_999));
            await Task.Delay(Moment, Cancelled);
            Assert.Empty(own.Link.PacketsOf<MqttPingReqPacket>());

            // * what it reads dates nothing: a message, then a PINGREQ 2,000 ms after its last write
            await own.Link.Send(PublishOf((string.Join('/', Inbox), [7], 9)));
            await Until(() => { return !own.Messages.IsEmpty; });
            await clock.Advance(TimeSpan.FromMilliseconds(1));
            await own.Link.Next<MqttPingReqPacket>(AtOnce);

            // * a SUBACK is no PINGRESP
            var subscribing = own.Adapter.Subscribe(Inbox);

            await SubAckOf((own.Link, 1));
            await subscribing.WaitAsync(Patience, Cancelled);
            await clock.Advance(TimeSpan.FromMilliseconds(999));
            await Task.Delay(Moment, Cancelled);
            Assert.Empty(own.Downs);
            await clock.Advance(TimeSpan.FromMilliseconds(1));
            await Until(() => { return !own.Downs.IsEmpty; });
            Assert.Equal([new BrokerDown()], own.Downs);
            Assert.Empty(own.Link.PacketsOf<MqttDisconnectPacket>());
        }
    }

    [Fact]
    public async Task Runs_a_Keep_Alive_under_a_second_as_its_CONNECT_announces_it_a_whole_second_rounded_up_spec_15_26()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { KeepAlive = TimeSpan.FromMilliseconds(200) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var link = await LinkUp((adapter, _script));
        var watch = Stopwatch.StartNew();

        Assert.Equal(1, link.Connect.KeepAlivePeriod);
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return link.Next<MqttPingReqPacket>(TimeSpan.FromMilliseconds(700) - watch.Elapsed);
        });
        await link.Next<MqttPingReqPacket>(TimeSpan.FromMilliseconds(2_000) - watch.Elapsed);
        Assert.True(watch.Elapsed >= TimeSpan.FromMilliseconds(900), $"its PINGREQ went after {watch.ElapsedMilliseconds} ms");

        // * half of the second it runs, not of 200 ms
        await Task.Delay(TimeSpan.FromMilliseconds(300), Cancelled);
        Assert.Empty(downs);
        await link.Send(MqttPingRespPacket.Instance);
        Assert.Single(link.PacketsOf<MqttPingReqPacket>());
        await adapter.Stop();
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Leaves_a_will_of_its_GONE_QoS_1_RETAIN_0_and_a_Will_Delay_Interval_of_0_and_stops_with_a_DISCONNECT_of_0x00_spec_15_26()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var gone = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Gone, Id = Id, Incarnation = UInt128.MaxValue / 3 });
        var link = await LinkUp((adapter, _script), (null, new BrokerPublication { Topic = ["bead", "d", Id], Payload = gone }));
        var connect = link.Connect;

        Assert.Equal(
            (true, 0u, MqttQualityOfServiceLevel.AtLeastOnce, false, $"bead/d/{Id}", Convert.ToHexString(gone)),
            (connect.WillFlag, connect.WillDelayInterval, connect.WillQoS, connect.WillRetain, connect.WillTopic, Convert.ToHexString(connect.WillMessage)));

        var (_, downs) = HeardOf(adapter);

        // what its stop finds unsettled fails, nothing of it left to a later link
        var pending = adapter.Subscribe(Inbox);

        await link.Next<MqttSubscribePacket>();
        await adapter.Stop();

        // * its SUBSCRIBE under way let go before its DISCONNECT
        Assert.Equal(["bead/i/ada"], LetGoOf(link));
        Assert.Equal("the link of ada stopped", (await FailureOf(() =>
        {
            return pending;
        })).Message);

        var disconnect = await link.Next<MqttDisconnectPacket>();

        Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, disconnect.ReasonCode);
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Ends_a_participant_s_link_with_a_DISCONNECT_of_0x00_when_its_stop_meets_its_inbox_s_SUBSCRIBE_spec_15_21()
    {
        await using var participant = new BrokerParticipant(AdapterOf());
        var starting = participant.Start();
        var link = await _script.Link();

        // its CONNACK granted, its inbox's SUBSCRIBE left unanswered
        await link.Send(ScriptedLink.ConnAck());
        await link.Next<MqttSubscribePacket>();
        await participant.Stop().WaitAsync(Patience, Cancelled);

        // * its adapter's stop ends that SUBSCRIBE, cleanly, its broker letting its filter go: no
        // will goes
        Assert.Equal("the participant ada stopped as it started", (await FailureOf(() =>
        {
            return starting;
        })).Message);

        var disconnect = await link.Next<MqttDisconnectPacket>();

        Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, disconnect.ReasonCode);
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.Equal([typeof(MqttConnectPacket), typeof(MqttSubscribePacket), typeof(MqttUnsubscribePacket), typeof(MqttDisconnectPacket)], link.Packets.Select((packet) =>
        {
            return packet.GetType();
        }));
        Assert.Equal(["bead/i/ada"], Assert.Single(link.PacketsOf<MqttUnsubscribePacket>()).TopicFilters);
    }

    [Fact]
    public async Task Tells_its_link_taken_over_on_a_DISCONNECT_of_0x8E_and_lost_on_any_other_end_spec_15_26()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var first = await LinkUp((adapter, _script));

        await first.Send(new MqttDisconnectPacket { ReasonCode = MqttDisconnectReasonCode.SessionTakenOver });
        first.End();
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        Assert.Equal([new BrokerDown { IsTakenOver = true }], downs);

        // a DISCONNECT of another reason, and a cut, are a link lost
        var second = await LinkUp((adapter, _script));

        await second.Send(new MqttDisconnectPacket { ReasonCode = MqttDisconnectReasonCode.PacketTooLarge });
        second.End();
        await Until(() =>
        {
            return downs.Count > 1;
        });

        var third = await LinkUp((adapter, _script));

        third.Cut();
        await Until(() =>
        {
            return downs.Count > 2;
        });
        Assert.Equal([new BrokerDown { IsTakenOver = true }, new BrokerDown(), new BrokerDown()], downs);
    }

    [Fact]
    public async Task Tells_its_link_taken_over_on_a_DISCONNECT_of_0x8E_whatever_else_it_carries_a_Session_Expiry_Interval_among_it_spec_15_21()
    {
        // * judged by its code alone, which its broker closes behind ([MQTT-3.14.4-2]): a Session Expiry
        // Interval, which a broker never sends ([MQTT-3.14.2-2]), and a Reason String; a Property
        // Length past its body; a property no DISCONNECT has; one twice; a Reason String that is no UTF-8
        byte[][] behind =
        [
            [0x09, 0x11, 0x00, 0x00, 0x00, 0x00, 0x1F, 0x00, 0x01, (byte)'n'],
            [0x05],
            [0x02, 0x24, 0x01],
            [0x0A, 0x11, 0x00, 0x00, 0x00, 0x00, 0x11, 0x00, 0x00, 0x00, 0x00],
            [0x05, 0x1F, 0x00, 0x02, 0xC3, 0x28],
        ];

        foreach (var carried in behind)
        {
            var adapter = AdapterOf();
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var link = await LinkUp((adapter, _script));

            await link.Write([0xE0, (byte)(1 + carried.Length), 0x8E, .. carried]);
            await Until(() => { return !downs.IsEmpty; }, AtOnce);
            Assert.Equal([new BrokerDown { IsTakenOver = true }], downs);
            Assert.False(adapter.IsLinked);
            await link.Closed.WaitAsync(Patience, Cancelled);
            Assert.IsType<MqttConnectPacket>(Assert.Single(link.Packets));
        }
    }

    [Fact]
    public async Task Subscribes_at_QoS_1_No_Local_0_Retain_As_Published_0_and_Retain_Handling_2_a_group_as_its_shared_subscription_held_once_its_SUBACK_grants_QoS_1_refused_on_QoS_0_or_2_granted_its_filter_kept_and_on_0x80_or_more_spec_15_27()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, _script));
        var subscribing = adapter.Subscribe(Inbox);
        var subscribe = await link.Next<MqttSubscribePacket>();
        var filter = Assert.Single(subscribe.TopicFilters);

        Assert.Equal(
            ("bead/i/ada", MqttQualityOfServiceLevel.AtLeastOnce, false, false, MqttRetainHandling.DoNotSendOnSubscribe),
            (filter.Topic, filter.QualityOfServiceLevel, filter.NoLocal, filter.RetainAsPublished, filter.RetainHandling));
        await Task.Delay(50, Cancelled);
        Assert.False(subscribing.IsCompleted);
        await link.Send(new MqttSubAckPacket { PacketIdentifier = subscribe.PacketIdentifier, ReasonCodes = [MqttSubscribeReasonCode.GrantedQoS1] });
        await subscribing.WaitAsync(Patience, Cancelled);

        // * a group's own filter, which its UNSUBSCRIBE names again
        var grouped = adapter.Subscribe(Name, new BrokerSubscription { Group = "interop" });
        var shared = await SubAckOf((link, 1));

        await grouped.WaitAsync(Patience, Cancelled);
        Assert.Equal("$share/interop/bead/s/interop", shared.TopicFilters[0].Topic);
        _script.IsHoldingUnsubscribes = true;

        var leaving = adapter.Unsubscribe(Name);
        var unsubscribe = await link.Next<MqttUnsubscribePacket>();

        Assert.Equal(["$share/interop/bead/s/interop"], unsubscribe.TopicFilters);
        await link.Send(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] });
        await leaving.WaitAsync(Patience, Cancelled);
        _script.IsHoldingUnsubscribes = false;

        // * QoS 0 or 2 granted is refused, its filter kept, as one its broker holds; any code of
        // 0x80 or more refused, its filter forgotten, 0x95 among them, which SUBACK's table does
        // not name
        foreach (var (peer, code) in new[] { ("bob", 0x00), ("cyd", 0x02), ("eve", 0x87), ("fay", 0x95) })
        {
            var refused = adapter.Subscribe(["bead", "d", peer]);

            await SubAckOf((link, code));
            Assert.Equal(string.Create(CultureInfo.InvariantCulture, $"the broker of ada refused the subscription to bead/d/{peer}: 0x{code:X2}"), (await FailureOf(() =>
            {
                return refused;
            })).Message);
        }

        Assert.True(adapter.IsLinked);
        await adapter.Stop();

        // * its stop lets go of what its broker holds, QoS 0 and 2 granted among it, and of nothing
        // refused of 0x80 or more or let go before it
        Assert.Equal(["bead/d/bob", "bead/d/cyd", "bead/i/ada"], LetGoOf(link).Skip(1).Order(StringComparer.Ordinal));
    }

    [Fact]
    public async Task Lets_a_subscription_go_once_its_UNSUBACK_came_naming_the_topic_itself_where_it_held_none_and_refuses_it_on_a_code_of_0x80_or_more_spec_15_27()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, _script));

        _script.IsHoldingUnsubscribes = true;

        async Task<string> Answered((string[] Topic, MqttUnsubscribeReasonCode Code) answer)
        {
            var leaving = adapter.Unsubscribe(answer.Topic);
            var unsubscribe = await link.Next<MqttUnsubscribePacket>();

            await link.Send(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [answer.Code] });
            await leaving.WaitAsync(Patience, Cancelled);

            return Assert.Single(unsubscribe.TopicFilters);
        }

        // * one its broker held none of is let go all the same, 0x11
        Assert.Equal("bead/d/bob", await Answered((["bead", "d", "bob"], MqttUnsubscribeReasonCode.NoSubscriptionExisted)));
        Assert.Equal("bead/d/bob", await Answered((["bead", "d", "bob"], MqttUnsubscribeReasonCode.Success)));

        var subscribing = adapter.Subscribe(["bead", "d", "eve"]);

        await SubAckOf((link, 1));
        await subscribing.WaitAsync(Patience, Cancelled);

        // * a code of 0x80 or more, 0x95 among them, which UNSUBACK's table does not name; one under
        // 0x80 it does not name loses the link (spec 15.29)
        foreach (var code in new[] { 0x80, 0x83, 0x87, 0x8F, 0x91, 0x95 })
        {
            var refused = string.Create(CultureInfo.InvariantCulture, $"UNSUBACK 0x{code:X2}");

            Assert.Contains(refused, (await FailureOf(() =>
            {
                return Answered((["bead", "d", "eve"], (MqttUnsubscribeReasonCode)code));
            })).Message, StringComparison.Ordinal);
        }

        // its link kept, and the filter refused its stop's to let go
        Assert.True(adapter.IsLinked);
        _script.IsHoldingUnsubscribes = false;
        await adapter.Stop();
        Assert.Equal("bead/d/eve", LetGoOf(link)[^1]);
        Assert.Equal(9, LetGoOf(link).Count);
    }

    [Fact]
    public async Task Fails_an_unsubscription_whose_UNSUBACK_has_not_come_within_connectTimeout_its_link_kept_and_no_will_gone_then_reads_the_late_UNSUBACK_spec_15_27()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(300) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var link = await LinkUp((adapter, _script));
        var subscribing = adapter.Subscribe(Name);

        await SubAckOf((link, 1));
        await subscribing.WaitAsync(Patience, Cancelled);
        _script.IsHoldingUnsubscribes = true;

        // * no UNSUBACK within its connectTimeout of its UNSUBSCRIBE: it fails, naming it, its link
        // kept
        var leaving = adapter.Unsubscribe(Name);
        var unsubscribe = await link.Next<MqttUnsubscribePacket>();
        var failure = await FailureOf(() =>
        {
            return leaving;
        });

        Assert.IsType<TimeoutException>(failure);
        Assert.Equal("the subscription of ada to bead/s/interop had no UNSUBACK within 300 ms, its connectTimeout", failure.Message);
        Assert.True(adapter.IsLinked);

        // * its UNSUBACK, come late, read: its link kept, its filter its link's no more, so that its
        // stop lets go of nothing more, then its DISCONNECT, no will
        await link.Send(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] });
        await Task.Delay(200, Cancelled);
        Assert.True(adapter.IsLinked);
        Assert.Empty(downs);
        _script.IsHoldingUnsubscribes = false;
        await adapter.Stop().WaitAsync(Patience, Cancelled);
        Assert.Equal(["bead/s/interop"], LetGoOf(link));
        Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, (await link.Next<MqttDisconnectPacket>()).ReasonCode);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Fails_a_subscription_whose_SUBACK_has_not_come_within_connectTimeout_its_link_kept_lets_its_filter_go_by_an_UNSUBSCRIBE_sent_then_and_holds_nothing_of_the_late_SUBACK_spec_15_27()
    {
        const string PastBound = "the subscription of ada to {0} had no SUBACK within 1000 ms, its connectTimeout";
        var oneSecond = (Func<MqttBrokerAdapterOptions, MqttBrokerAdapterOptions>)((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(1) };
        });

        // its subscription to `topic` failed past its bound, naming it, its link kept, and the
        // UNSUBSCRIBE that went then
        async Task<(MqttSubscribePacket Subscribe, MqttUnsubscribePacket Unsubscribe)> PastItsBound((MqttBrokerAdapter Adapter, ScriptedLink Link) on, string[] topic)
        {
            var subscribing = on.Adapter.Subscribe(topic);
            var subscribe = await on.Link.Next<MqttSubscribePacket>();
            var failure = await FailureOf(() =>
            {
                return subscribing.WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
            });

            Assert.IsType<TimeoutException>(failure);
            Assert.Equal(string.Format(CultureInfo.InvariantCulture, PastBound, string.Join('/', topic)), failure.Message);
            Assert.True(on.Adapter.IsLinked);

            return (subscribe, await on.Link.Next<MqttUnsubscribePacket>());
        }

        // * granted late: read, holding nothing; its UNSUBSCRIBE's UNSUBACK lets it go, and its
        // stop lets go of nothing more
        {
            var adapter = AdapterOf(oneSecond);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var link = await LinkUp((adapter, _script));

            _script.IsHoldingUnsubscribes = true;

            var (subscribe, unsubscribe) = await PastItsBound((adapter, link), Name);

            Assert.Equal(["bead/s/interop"], unsubscribe.TopicFilters);
            await link.Send(new MqttSubAckPacket { PacketIdentifier = subscribe.PacketIdentifier, ReasonCodes = [MqttSubscribeReasonCode.GrantedQoS1] });
            await link.Send(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] });
            await Task.Delay(200, Cancelled);
            _script.IsHoldingUnsubscribes = false;

            // * the same link takes a second subscription, its script granting it
            var second = adapter.Subscribe(Inbox);

            await SubAckOf((link, 1));
            await second.WaitAsync(Patience, Cancelled);
            Assert.True(adapter.IsLinked);
            Assert.Empty(downs);
            await adapter.Stop().WaitAsync(Patience, Cancelled);
            Assert.Equal(["bead/s/interop", "bead/i/ada"], LetGoOf(link));
            Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, (await link.Next<MqttDisconnectPacket>()).ReasonCode);
            Assert.Empty(downs);
        }

        // * refused late, 0x87: nothing more told
        {
            const string Bob = "bead/d/bob";
            var adapter = AdapterOf(oneSecond);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var link = await LinkUp((adapter, _script));
            var (subscribe, unsubscribe) = await PastItsBound((adapter, link), ["bead", "d", "bob"]);

            Assert.Equal([Bob], unsubscribe.TopicFilters);
            await link.Send(new MqttSubAckPacket { PacketIdentifier = subscribe.PacketIdentifier, ReasonCodes = [MqttSubscribeReasonCode.NotAuthorized] });
            var second = adapter.Subscribe(Inbox);

            await SubAckOf((link, 1));
            await second.WaitAsync(Patience, Cancelled);
            Assert.True(adapter.IsLinked);
            Assert.Empty(downs);
            await adapter.Stop().WaitAsync(Patience, Cancelled);

            // * stop lets Bob go too if neither acknowledgement has removed its filter
            var stopFilters = link.PacketsOf<MqttUnsubscribePacket>().Skip(1).Select((packet) =>
            {
                return Assert.Single(packet.TopicFilters);
            }).ToArray();

            Assert.InRange(stopFilters.Length, 1, 2);
            Assert.Equal(["bead/i/ada"], stopFilters.Where((filter) =>
            {
                return filter != Bob;
            }));
        }

        // * asked again before the late UNSUBACK came: held, that UNSUBACK letting go only the
        // record its own UNSUBSCRIBE named, so that its stop lets the second go
        {
            var adapter = AdapterOf(oneSecond);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var link = await LinkUp((adapter, _script));

            _script.IsHoldingUnsubscribes = true;

            var (_, unsubscribe) = await PastItsBound((adapter, link), Name);
            var again = adapter.Subscribe(Name);

            await SubAckOf((link, 1));
            await again.WaitAsync(Patience, Cancelled);
            await link.Send(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] });
            await Task.Delay(200, Cancelled);
            _script.IsHoldingUnsubscribes = false;
            await adapter.Stop().WaitAsync(Patience, Cancelled);
            Assert.Equal(["bead/s/interop", "bead/s/interop"], LetGoOf(link));
        }

        // * a participant's name whose SUBACK is withheld as it links anew: reported in those
        // words, then up with its other name
        {
            await using var participant = new BrokerParticipant(AdapterOf(oneSecond), new BrokerParticipantOptions
            {
                Heartbeat = Timeout.InfiniteTimeSpan,
                Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.Zero) },
            });
            await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["alpha", "beta"] });
            var states = new ConcurrentQueue<string>();
            var reported = new ConcurrentQueue<string>();

            participant.Debug += (debugEvent) =>
            {
                if (debugEvent.Event == "link")
                {
                    states.Enqueue(debugEvent.State!);
                }
            };
            server.Error += (reason, _) =>
            {
                reported.Enqueue(reason.Message);
            };

            var starting = server.Start();
            var first = await _script.Link();

            await first.Send(ScriptedLink.ConnAck());
            await SubAckOf((first, 1));
            await SubAckOf((first, 1));
            await SubAckOf((first, 1));
            await starting.WaitAsync(Patience, Cancelled);
            first.Cut();

            var second = await _script.Link();

            await second.Send(ScriptedLink.ConnAck());
            await SubAckOf((second, 1));

            // * alpha granted, beta's SUBACK withheld
            foreach (var _ in new[] { 0, 1 })
            {
                var subscribe = await second.Next<MqttSubscribePacket>();

                if (subscribe.TopicFilters[0].Topic == "bead/s/alpha")
                {
                    await second.Send(new MqttSubAckPacket { PacketIdentifier = subscribe.PacketIdentifier, ReasonCodes = [MqttSubscribeReasonCode.GrantedQoS1] });
                }
            }

            await Until(() =>
            {
                return states.Count == 3;
            });
            Assert.Equal(["up", "down", "up"], states);
            Assert.Equal([$"the name beta is not served: {string.Format(CultureInfo.InvariantCulture, PastBound, "bead/s/beta")}"], reported);
            Assert.Equal(["alpha"], participant.Names);
        }

        // * a participant's inbox whose SUBACK is withheld as it links anew: that attempt fails, its
        // adapter's stop ending that link, DISCONNECT and all, and the next attempt links
        {
            await using var participant = new BrokerParticipant(AdapterOf(oneSecond), new BrokerParticipantOptions
            {
                Heartbeat = Timeout.InfiniteTimeSpan,
                Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.Zero) },
            });
            var states = new ConcurrentQueue<string>();
            var reported = new ConcurrentQueue<string>();

            participant.Debug += (debugEvent) =>
            {
                if (debugEvent.Event == "link")
                {
                    states.Enqueue(debugEvent.State!);
                }
            };
            participant.Error += (reason) =>
            {
                reported.Enqueue(reason.Message);
            };

            var starting = participant.Start();
            var first = await _script.Link();

            await first.Send(ScriptedLink.ConnAck());
            await SubAckOf((first, 1));
            await starting.WaitAsync(Patience, Cancelled);
            first.Cut();

            var withheld = await _script.Link();

            await withheld.Send(ScriptedLink.ConnAck());
            await withheld.Next<MqttSubscribePacket>();
            Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, (await withheld.Next<MqttDisconnectPacket>(TimeSpan.FromSeconds(10))).ReasonCode);

            var third = await _script.Link(TimeSpan.FromSeconds(10));

            await third.Send(ScriptedLink.ConnAck());
            await SubAckOf((third, 1));
            await Until(() =>
            {
                return states.Count == 3;
            });
            Assert.Equal(["up", "down", "up"], states);
            Assert.Empty(reported);
        }
    }

    [Fact(Skip = "open: MQTTnet 5.2 chooses each identifier itself, and gives one again while a request that took it awaits its answer")]
    public async Task Keeps_the_Packet_Identifier_of_a_request_its_broker_has_not_answered_out_of_every_later_request_on_its_link_and_fails_a_request_that_finds_none_free_spec_15_27()
    {
        // * a SUBSCRIBE and its UNSUBSCRIBE never answered, then 65,535 QoS 1 PUBLISHes, each
        // acknowledged at once: none takes their identifiers
        {
            var adapter = AdapterOf((options) =>
            {
                return options with { ConnectTimeout = TimeSpan.FromSeconds(1) };
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var link = await LinkUp((adapter, _script));

            _script.IsHoldingUnsubscribes = true;

            var subscribing = adapter.Subscribe(Name);
            var subscribe = await link.Next<MqttSubscribePacket>();

            Assert.IsType<TimeoutException>(await FailureOf(() =>
            {
                return subscribing.WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
            }));

            var unsubscribe = await link.Next<MqttUnsubscribePacket>();

            _script.IsAnsweringPublishes = true;

            for (var sent = 0; sent < 65_535; sent += 1_000)
            {
                await Task.WhenAll(Enumerable.Range(0, Math.Min(1_000, 65_535 - sent)).Select((_) =>
                {
                    return adapter.Publish(new BrokerPublication { Topic = ["bead", "i", "bob"], Payload = (byte[])[1] });
                }));
            }

            Assert.DoesNotContain(link.PacketsOf<MqttPublishPacket>(), (publish) =>
            {
                return publish.PacketIdentifier == subscribe.PacketIdentifier || publish.PacketIdentifier == unsubscribe.PacketIdentifier;
            });
            _script.IsAnsweringPublishes = false;
            _script.IsHoldingUnsubscribes = false;
        }

        // * a Receive Maximum of 65,535, nothing answered: one SUBSCRIBE and 65,534 QoS 1 PUBLISHes
        // awaiting take every identifier, and a further subscription fails at once
        {
            var adapter = AdapterOf((options) =>
            {
                return options with { ConnectTimeout = TimeSpan.FromSeconds(60) };
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var link = await LinkUp((adapter, _script), (ConnAckOf(65_535), null));
            var subscribing = adapter.Subscribe(Name);

            await link.Next<MqttSubscribePacket>();

            var publishing = Enumerable.Range(0, 65_534).Select((_) =>
            {
                return adapter.Publish(new BrokerPublication { Topic = ["bead", "i", "bob"], Payload = (byte[])[1] });
            }).ToList();

            var watch = Stopwatch.StartNew();

            while (link.PacketsOf<MqttPublishPacket>().Count < 65_534 && watch.Elapsed < TimeSpan.FromSeconds(60))
            {
                await Task.Delay(50, Cancelled);
            }

            Assert.Equal("every Packet Identifier of its link awaits an answer", (await FailureOf(() =>
            {
                return adapter.Subscribe(["bead", "d", "bob"]).WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
            })).Message);
            Assert.False(subscribing.IsCompleted);
            Assert.DoesNotContain(publishing, (publication) =>
            {
                return publication.IsCompleted;
            });
        }
    }

    [Fact]
    public async Task Refuses_a_group_once_its_CONNACK_says_Shared_Subscription_Available_0_or_its_SUBACK_0x9E_spec_15_25()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var unshared = ScriptedLink.ConnAck();

        unshared.SharedSubscriptionAvailable = false;

        var link = await LinkUp((adapter, _script), (unshared, null));

        Assert.Contains("no shared subscription", (await FailureOf(() =>
        {
            return adapter.Subscribe(Name, new BrokerSubscription { Group = "interop" });
        })).Message, StringComparison.Ordinal);
        await Task.Delay(50, Cancelled);
        Assert.Empty(link.PacketsOf<MqttSubscribePacket>());
        await adapter.Stop();

        // its SUBACK's 0x9E refuses that group, and every one after it on that link
        var again = await LinkUp((adapter, _script));
        var first = adapter.Subscribe(Name, new BrokerSubscription { Group = "interop" });

        await SubAckOf((again, 0x9E));
        Assert.Contains("0x9E", (await FailureOf(() =>
        {
            return first;
        })).Message, StringComparison.Ordinal);
        Assert.Contains("no shared subscription", (await FailureOf(() =>
        {
            return adapter.Subscribe(Name, new BrokerSubscription { Group = "interop" });
        })).Message, StringComparison.Ordinal);
        await adapter.Stop();

        // and an adapter told its broker offers none states it, and refuses one as asked
        var none = AdapterOf((options) =>
        {
            return options with { Groups = false };
        });
        await using var noneEnd = AdapterEnd.Of(none);

        Assert.Equal((BrokerCapabilities)0, none.Capabilities & BrokerCapabilities.Groups);
        Assert.Equal(BrokerCapabilities.Groups, adapter.Capabilities & BrokerCapabilities.Groups);
        Assert.IsType<ArgumentException>(await FailureOf(() =>
        {
            return none.Subscribe(Name, new BrokerSubscription { Group = "interop" });
        }));
    }

    [Fact]
    public async Task Publishes_at_QoS_1_and_RETAIN_0_a_life_in_whole_seconds_rounded_up_where_one_is_asked_and_no_other_property_spec_15_28()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, _script));
        byte[] payload = [1, 2, 3];

        foreach (var expiresAfter in new TimeSpan?[] { null, TimeSpan.FromMilliseconds(1), TimeSpan.FromMilliseconds(1_000), TimeSpan.FromMilliseconds(1_001), TimeSpan.FromMilliseconds(60_000) })
        {
            var publishing = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = payload, ExpiresAfter = expiresAfter });
            var publish = await link.Next<MqttPublishPacket>();

            await PubAckOf((link, publish.PacketIdentifier, 0));
            Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));
            Assert.Equal(
                ("010203", expiresAfter is { } life ? (uint)Math.Max(1, Math.Ceiling(life.TotalMilliseconds / 1_000)) : 0u, MqttQualityOfServiceLevel.AtLeastOnce, false, "bead/i/ada"),
                (Convert.ToHexString(publish.Payload.ToArray()), publish.MessageExpiryInterval, publish.QualityOfServiceLevel, publish.Retain, publish.Topic));

            // * no other property: no alias, response topic, correlation, user property, subscription
            // identifier, format or content type
            Assert.Equal(
                ((ushort)0, (string?)null, (byte[]?)null, 0, 0, MqttPayloadFormatIndicator.Unspecified, (string?)null),
                (publish.TopicAlias, publish.ResponseTopic, publish.CorrelationData, publish.UserProperties?.Count ?? 0, publish.SubscriptionIdentifiers?.Count ?? 0, publish.PayloadFormatIndicator, publish.ContentType));
        }

        await adapter.Stop();

        // at most once, each of QoS 0, which no PUBACK answers
        var quick = AdapterOf((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce };
        });
        await using var quickEnd = AdapterEnd.Of(quick);
        var quickLink = await LinkUp((quick, _script));

        Assert.Equal((BrokerDelivery.AtMostOnce, (BrokerCapabilities)0), (quick.Delivery, quick.Capabilities & BrokerCapabilities.NoSubscriber));

        // its bound counts no Packet Identifier, which a QoS 0 PUBLISH has none of
        Assert.Equal(MqttPackets.LargestPayload(("bead/i/ada", MqttPackets.LargestPacketSize), new MqttPublishShape(0, true)), quick.MaximumPayloadBytes(Inbox));
        Assert.Equal(BrokerPublished.Taken, await quick.Publish(new BrokerPublication { Topic = Inbox, Payload = payload }).WaitAsync(Patience, Cancelled));
        Assert.Equal(MqttQualityOfServiceLevel.AtMostOnce, (await quickLink.Next<MqttPublishPacket>()).QualityOfServiceLevel);
        await quick.Stop();
    }

    [Fact]
    public async Task Holds_its_QoS_1_publications_to_its_CONNACK_s_Receive_Maximum_the_next_one_going_once_a_PUBACK_came_and_delays_no_other_packet_for_them_spec_15_28()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var answer = ScriptedLink.ConnAck();

        answer.ReceiveMaximum = 2;

        var link = await LinkUp((adapter, _script), (answer, null));
        var publishing = Enumerable.Range(1, 5).Select((index) =>
        {
            return adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[(byte)index] });
        }).ToList();

        await Task.Delay(100, Cancelled);
        Assert.Equal(2, link.PacketsOf<MqttPublishPacket>().Count);

        // * a SUBSCRIBE goes past them, its quota none of theirs
        var subscribing = adapter.Subscribe(["bead", "d", "bob"]);

        await SubAckOf((link, 1));
        await subscribing.WaitAsync(Patience, Cancelled);
        Assert.Equal(2, link.PacketsOf<MqttPublishPacket>().Count);

        foreach (var expected in new[] { 3, 4, 5 })
        {
            var oldest = link.PacketsOf<MqttPublishPacket>()[expected - 3];

            await PubAckOf((link, oldest.PacketIdentifier, 0));
            await Until(() =>
            {
                return link.PacketsOf<MqttPublishPacket>().Count == expected;
            });
            Assert.Equal(expected, link.PacketsOf<MqttPublishPacket>().Count);
        }

        foreach (var publish in link.PacketsOf<MqttPublishPacket>().Skip(3))
        {
            await PubAckOf((link, publish.PacketIdentifier, 0));
        }

        Assert.Equal(Enumerable.Repeat(BrokerPublished.Taken, 5), await Task.WhenAll(publishing).WaitAsync(Patience, Cancelled));
        Assert.Equal([1, 2, 3, 4, 5], link.PacketsOf<MqttPublishPacket>().Select((publish) =>
        {
            return (int)publish.Payload.FirstSpan[0];
        }));
        await adapter.Stop();
        Assert.Equal(["bead/d/bob"], LetGoOf(link));
    }

    [Fact]
    public async Task Reads_a_PUBACK_of_0x00_or_of_none_as_taken_0x10_as_no_subscriber_and_0x80_or_more_as_refused_spec_15_28()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var link = await LinkUp((adapter, _script));

        // its PUBACK of the code given, or of none, its Remaining Length 2, where none is given
        async Task<BrokerPublished> Answered(int? reasonCode)
        {
            var publishing = adapter.Publish(new BrokerPublication { Topic = Name, Payload = (byte[])[1] });
            var publish = await link.Next<MqttPublishPacket>();

            if (reasonCode is { } code)
            {
                await PubAckOf((link, publish.PacketIdentifier, code));
            }
            else
            {
                await link.Write([0x40, 0x02, .. IdentifierOf(publish.PacketIdentifier)]);
            }

            return await publishing.WaitAsync(Patience, Cancelled);
        }

        Assert.Equal(BrokerPublished.Taken, await Answered(null));
        Assert.Equal(BrokerPublished.Taken, await Answered(0x00));
        Assert.Equal(BrokerPublished.NoSubscriber, await Answered(0x10));

        // * every code of 0x80 or more its table names, and 0x95, which it does not
        foreach (var code in new[] { 0x80, 0x83, 0x87, 0x90, 0x91, 0x97, 0x99, 0x95 })
        {
            Assert.Contains(string.Create(CultureInfo.InvariantCulture, $"PUBACK 0x{code:X2}"), (await FailureOf(() =>
            {
                return Answered(code);
            })).Message, StringComparison.Ordinal);
        }

        Assert.True(adapter.IsLinked);
        Assert.Empty(downs);
        Assert.Equal(BrokerCapabilities.NoSubscriber, adapter.Capabilities & BrokerCapabilities.NoSubscriber);
        await adapter.Stop();
    }

    [Fact]
    public async Task Refuses_a_publication_past_its_CONNACK_s_Maximum_Packet_Size_before_it_goes_spec_15_28()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var answer = ScriptedLink.ConnAck();

        answer.MaximumPacketSize = 1_024;

        var link = await LinkUp((adapter, _script), (answer, null));
        var room = adapter.MaximumPayloadBytes(Inbox);

        // its bound counts a life, whatever the publication
        Assert.Equal(MqttPackets.LargestPayload(("bead/i/ada", 1_024), new MqttPublishShape(1, true)), room);

        var fits = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[room], ExpiresAfter = TimeSpan.FromSeconds(1) });
        var publish = await link.Next<MqttPublishPacket>();

        await PubAckOf((link, publish.PacketIdentifier, 0));
        Assert.Equal(BrokerPublished.Taken, await fits.WaitAsync(Patience, Cancelled));
        Assert.Contains("past its broker's Maximum Packet Size, 1024 bytes", Assert.IsType<ArgumentException>(await FailureOf(() =>
        {
            return adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[room + 1], ExpiresAfter = TimeSpan.FromSeconds(1) });
        })).Message, StringComparison.Ordinal);
        await Task.Delay(50, Cancelled);
        Assert.Single(link.PacketsOf<MqttPublishPacket>());
        await adapter.Stop();
    }

    [Fact]
    public async Task Refuses_as_it_is_asked_a_PUBLISH_or_a_SUBSCRIBE_to_a_topic_that_is_not_of_tokens_and_sends_neither()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);

        // * refused first, its link not up: no word of its topic
        Assert.Equal("a publication to a topic that is not of tokens", Assert.IsType<ArgumentException>(await FailureOf(() =>
        {
            return adapter.Publish(new BrokerPublication { Topic = ["bead", "i", "a/b"], Payload = new byte[] { 0 } });
        })).Message);

        var link = await LinkUp((adapter, _script));

        // * each refused as it is asked: the PUBLISH its broker reads is the one after them
        string[][] refused = [["bead", "i", "a/b"], ["bead", "i", "+"], ["bead", "i", ""]];

        foreach (var topic in refused)
        {
            var publishing = adapter.Publish(new BrokerPublication { Topic = topic, Payload = new byte[] { 1 } });

            Assert.True(publishing.IsFaulted);
            Assert.Equal("a publication to a topic that is not of tokens", Assert.IsType<ArgumentException>(await FailureOf(() =>
            {
                return publishing;
            })).Message);
        }

        var published = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 2 } });
        var publish = await link.Next<MqttPublishPacket>();

        await PubAckOf((link, publish.PacketIdentifier, 0));
        Assert.Equal(BrokerPublished.Taken, await published.WaitAsync(Patience, Cancelled));
        Assert.Equal(["bead/i/ada"], link.PacketsOf<MqttPublishPacket>().Select((packet) =>
        {
            return packet.Topic;
        }));

        // and the SUBSCRIBE its broker reads is the one after the refused, a group's among them
        Assert.Equal("a subscription to a topic that is not of tokens", Assert.IsType<ArgumentException>(await FailureOf(() =>
        {
            return adapter.Subscribe(["bead", "i", "#"]);
        })).Message);
        Assert.Equal("a subscription to a topic that is not of tokens", Assert.IsType<ArgumentException>(await FailureOf(() =>
        {
            return adapter.Subscribe(["bead", "s", "a.b"], new BrokerSubscription { Group = "interop" });
        })).Message);

        var subscribing = adapter.Subscribe(Inbox);
        var subscribe = await SubAckOf((link, 1));

        await subscribing.WaitAsync(Patience, Cancelled);
        Assert.Equal("bead/i/ada", Assert.Single(subscribe.TopicFilters).Topic);
        Assert.Single(link.PacketsOf<MqttSubscribePacket>());
        await adapter.Stop();
    }

    [Fact]
    public async Task Reports_no_payload_room_where_its_CONNACK_s_Maximum_Packet_Size_cannot_hold_a_PUBLISH_to_the_topic_and_refuses_even_an_empty_publication_spec_15_28()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var answer = ScriptedLink.ConnAck();

        answer.MaximumPacketSize = 16;

        var link = await LinkUp((adapter, _script), (answer, null));

        Assert.Equal(0, adapter.MaximumPayloadBytes(Inbox));
        Assert.Contains("past its broker's Maximum Packet Size, 16 bytes", Assert.IsType<ArgumentException>(await FailureOf(() =>
        {
            return adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = Array.Empty<byte>() });
        })).Message, StringComparison.Ordinal);
        Assert.True(adapter.IsLinked);
        await Task.Delay(50, Cancelled);
        Assert.Empty(link.PacketsOf<MqttPublishPacket>());
        await adapter.Stop();
    }

    [Fact]
    public async Task Writes_1_byte_for_a_CONNACK_s_Maximum_Packet_Size_of_1()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var answer = ScriptedLink.ConnAck();

        answer.MaximumPacketSize = 1;
        await LinkUp((adapter, _script), (answer, null));

        Assert.EndsWith(", past its broker's Maximum Packet Size, 1 byte", Assert.IsType<ArgumentException>(await FailureOf(() =>
        {
            return adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = Array.Empty<byte>() });
        })).Message, StringComparison.Ordinal);
        await adapter.Stop();
    }

    [Fact]
    public async Task Tells_its_link_up_once_its_CONNACK_came_and_bounds_what_it_publishes_by_that_CONNACK_s_Maximum_Packet_Size_the_last_link_s_while_it_is_down_spec_15_30()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);

        (bool, long?) Read()
        {
            return (adapter.IsLinked, adapter.MaximumPayloadBytes(Inbox));
        }

        static long? BoundOf(long packetSize)
        {
            return MqttPackets.LargestPayload(("bead/i/ada", packetSize), new MqttPublishShape(1, true));
        }

        // * before any link, what MQTT 5 writes at most
        Assert.Equal((false, BoundOf(MqttPackets.LargestPacketSize)), Read());

        var limited = ScriptedLink.ConnAck();

        limited.MaximumPacketSize = 1_024;

        var first = await LinkUp((adapter, _script), (limited, null));

        Assert.Equal((true, BoundOf(1_024)), Read());
        first.Cut();
        await Until(() =>
        {
            return !adapter.IsLinked;
        });

        // the last link's while it is down, and while the next one starts
        Assert.Equal((false, BoundOf(1_024)), Read());

        var starting = adapter.Start();
        var second = await _script.Link();

        Assert.Equal((false, BoundOf(1_024)), Read());
        await second.Send(ScriptedLink.ConnAck());
        await starting.WaitAsync(Patience, Cancelled);
        Assert.Equal((true, BoundOf(MqttPackets.LargestPacketSize)), Read());
        await adapter.Stop();
        Assert.Equal((false, BoundOf(MqttPackets.LargestPacketSize)), Read());
    }

    [Fact]
    public async Task Hands_each_message_on_before_its_PUBACK_which_goes_once_it_is_settled_and_once_spec_15_29()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, _) = HeardOf(adapter);
        var link = await LinkUp((adapter, _script));

        await link.Send(PublishOf(("bead/i/ada", [9], 7)));
        await Until(() =>
        {
            return !messages.IsEmpty;
        });

        var message = Assert.Single(messages);

        Assert.Equal(("09", "bead/i/ada"), (Convert.ToHexString(message.Payload.Span), string.Join('/', message.Topic)));
        Assert.Equal(1, adapter.Unsettled);
        await Task.Delay(50, Cancelled);
        Assert.Empty(link.PacketsOf<MqttPubAckPacket>());

        message.Settle();
        message.Settle();

        var puback = await link.Next<MqttPubAckPacket>();

        Assert.Equal(((ushort)7, MqttPubAckReasonCode.Success), (puback.PacketIdentifier, puback.ReasonCode));
        Assert.Equal(0, adapter.Unsettled);
        await Task.Delay(50, Cancelled);
        Assert.Single(link.PacketsOf<MqttPubAckPacket>());
        Assert.Single(messages);

        // * one of QoS 0, which no PUBACK answers, handed on with nothing to acknowledge
        var quick = PublishOf(("bead/i/ada", [8], 0));

        quick.QualityOfServiceLevel = MqttQualityOfServiceLevel.AtMostOnce;
        await link.Send(quick);
        await Until(() =>
        {
            return messages.Count > 1;
        });

        var last = messages.Last();

        last.Settle();
        Assert.Equal(("08", 0), (Convert.ToHexString(last.Payload.Span), adapter.Unsettled));
        await adapter.Stop();
    }

    [Fact]
    public async Task Drops_a_message_whose_RETAIN_is_1_acknowledging_it_spec_15_29()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        await using var participant = new BrokerParticipant(adapter, new BrokerParticipantOptions { Heartbeat = Timeout.InfiniteTimeSpan });
        var errors = new ConcurrentQueue<Exception>();

        participant.Error += errors.Enqueue;

        var starting = participant.Start();
        var link = await _script.Link();

        await link.Send(ScriptedLink.ConnAck());
        await SubAckOf((link, 1));
        await starting.WaitAsync(Patience, Cancelled);
        await link.Send(PublishOf(("bead/i/ada", [0xFF], 3), isRetained: true));

        var puback = await link.Next<MqttPubAckPacket>();

        Assert.Equal(((ushort)3, MqttPubAckReasonCode.Success), (puback.PacketIdentifier, puback.ReasonCode));
        Assert.Equal(0, adapter.Unsettled);
        Assert.Empty(errors);
        await participant.Stop();
        Assert.Equal(["bead/i/ada"], LetGoOf(link));
    }

    [Fact]
    public async Task Closes_its_link_no_DISCONNECT_on_a_packet_past_its_own_Maximum_Packet_Size_read_at_its_length_spec_15_29()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { MaximumPacketSize = 1_100 };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);

        void Unanswered(ScriptedLink closed)
        {
            Assert.DoesNotContain(closed.Packets, (packet) =>
            {
                return packet is MqttDisconnectPacket or MqttPubAckPacket;
            });
        }

        // a PUBLISH of 1,118 bytes in all, after its CONNACK
        var whole = await LinkUp((adapter, _script));

        await whole.Send(PublishOf(("bead/i/ada", new byte[1_100], 1)));
        await whole.Closed.WaitAsync(Patience, Cancelled);
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        Assert.Equal([new BrokerDown()], downs);
        Unanswered(whole);

        // * its fixed header alone, announcing 16,777,221 bytes, and nothing after it: judged at its length
        var announced = await LinkUp((adapter, _script));

        await announced.Write([0x32, 0x80, 0x80, 0x80, 0x08]);
        await announced.Closed.WaitAsync(Patience, Cancelled);
        await Until(() =>
        {
            return downs.Count == 2;
        });
        Assert.Equal([new BrokerDown(), new BrokerDown()], downs);
        Unanswered(announced);

        // a CONNACK's fixed header announcing as much: its start fails
        var starting = adapter.Start();
        var refused = await _script.Link();

        await refused.Write([0x20, 0x80, 0x80, 0x80, 0x08]);
        Assert.Contains("past its Maximum Packet Size", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return starting;
        })).Message, StringComparison.Ordinal);
        await refused.Closed.WaitAsync(Patience, Cancelled);
        Unanswered(refused);
        Assert.Equal([new BrokerDown(), new BrokerDown()], downs);
        Assert.Empty(messages);
        Assert.False(adapter.IsLinked);
    }

    [Fact]
    public async Task Writes_1_byte_for_its_own_Maximum_Packet_Size_of_1()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { MaximumPacketSize = 1 };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        var link = await _script.Link();

        // a CONNACK of 5 bytes, past it
        await link.Write([0x20, 0x03, 0x00, 0x00, 0x00]);
        Assert.EndsWith(", past its Maximum Packet Size, 1 byte", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return starting;
        })).Message, StringComparison.Ordinal);
        await link.Closed.WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Loses_its_link_no_DISCONNECT_on_a_packet_its_client_cannot_read_spec_15_29()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        // * a PUBLISH to its inbox carrying a property MQTT 5 does not define, 0x7F, and a Remaining
        // Length still continuing at its fourth byte (MQTT 5.0 §2.2.2.2, §1.5.5)
        byte[] unreadable = [0x30, 0x0F, 0x00, 0x0A, .. Encoding.UTF8.GetBytes("bead/i/ada"), 0x02, 0x7F, 0x00];

        async Task IsLostIn((ScriptedLink Link, int Count) lost)
        {
            await lost.Link.Closed.WaitAsync(Patience, Cancelled);
            await Until(() =>
            {
                return downs.Count >= lost.Count;
            });
            Assert.Equal(Enumerable.Repeat(new BrokerDown(), lost.Count), downs);
            Assert.False(adapter.IsLinked);
            Assert.IsType<MqttConnectPacket>(Assert.Single(lost.Link.Packets));
        }

        byte[][] packets = [unreadable, [0x30, 0xFF, 0xFF, 0xFF, 0xFF, 0x01]];

        for (var index = 0; index < packets.Length; index += 1)
        {
            var link = await LinkUp((adapter, _script));

            await link.Write(packets[index]);
            await IsLostIn((link, index + 1));
        }

        // and beside its CONNACK in one read: its start succeeds, and its link is lost once
        var starting = adapter.Start();
        var beside = await _script.Link();

        await beside.Write([0x20, 0x03, 0x00, 0x00, 0x00, .. unreadable]);
        Assert.Null(await Record.ExceptionAsync(() =>
        {
            return starting.WaitAsync(Patience, Cancelled);
        }));
        await IsLostIn((beside, 3));

        // * a success code with an undefined property in the UNSUBACK cannot let the subscription go
        _script.IsHoldingUnsubscribes = true;
        var awaiting = await LinkUp((adapter, _script));
        var leaving = adapter.Unsubscribe(Name);
        var unsubscribe = await awaiting.Next<MqttUnsubscribePacket>();

        await awaiting.Write([0xB0, 0x06, .. IdentifierOf(unsubscribe.PacketIdentifier), 0x02, 0x7F, 0x00, 0x00]);
        var failure = Assert.IsType<IOException>(await FailureOf(() =>
        {
            return leaving.WaitAsync(Patience, Cancelled);
        }));
        Assert.StartsWith("the link of ada was lost:", failure.Message, StringComparison.Ordinal);
        await awaiting.Closed.WaitAsync(Patience, Cancelled);
        await Until(() => { return downs.Count >= 4; });
        Assert.Equal(Enumerable.Repeat(new BrokerDown(), 4), downs);
        Assert.False(adapter.IsLinked);
        Assert.Equal(2, awaiting.Packets.Count);
        Assert.Empty(awaiting.PacketsOf<MqttDisconnectPacket>());
        Assert.Empty(messages);
    }

    [Fact]
    public async Task Loses_its_link_no_DISCONNECT_on_an_acknowledgement_of_a_Reason_Code_under_0x80_its_table_does_not_name_or_of_a_count_of_codes_other_than_one_awaited_or_not_its_start_failed_before_its_CONNACK_spec_15_26_15_27_15_28_15_29()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);

        // * a PUBLISH to its inbox behind each, in the same write, never handed on
        var behind = EncodedOf(PublishOf(("bead/i/ada", [7], 9)));

        _script.IsHoldingUnsubscribes = true;

        // its link lost, told once, no DISCONNECT, what it was asked failed with that loss
        async Task IsLostOn((string Packet, Func<Task>? Ask) call, Func<ScriptedLink, Task<byte[]>> answer)
        {
            var link = await LinkUp((adapter, _script));
            var told = downs.Count;
            var asked = call.Ask?.Invoke();

            await link.Write([.. await answer(link), .. behind]);
            await link.Closed.WaitAsync(Patience, Cancelled);
            await Until(() =>
            {
                return downs.Count > told;
            });

            if (asked is not null)
            {
                var failure = Assert.IsType<IOException>(await FailureOf(() =>
                {
                    return asked;
                }));

                // * never refused nor taken: its link's loss, naming what its broker sent
                Assert.StartsWith($"the link of ada went down: its broker sent {call.Packet} ", failure.Message, StringComparison.Ordinal);
            }

            Assert.Equal(Enumerable.Repeat(new BrokerDown(), told + 1), downs);
            Assert.False(adapter.IsLinked);
            Assert.DoesNotContain(link.Packets, (packet) =>
            {
                return packet is MqttDisconnectPacket;
            });
            Assert.Empty(messages);
        }

        // an answer to the next packet of a kind the link reads, by its identifier
        Func<ScriptedLink, Task<byte[]>> To<T>(Func<byte[], byte[]> answer)
            where T : MqttPacket
        {
            return async (link) =>
            {
                var packet = await link.Next<T>();
                var identifier = packet switch
                {
                    MqttSubscribePacket subscribe => subscribe.PacketIdentifier,
                    MqttUnsubscribePacket unsubscribe => unsubscribe.PacketIdentifier,
                    MqttPublishPacket publish => publish.PacketIdentifier,
                    _ => throw new InvalidOperationException("a packet of no identifier"),
                };

                return answer(IdentifierOf(identifier));
            };
        }

        Task Subscribing()
        {
            return adapter.Subscribe(["bead", "d", "bob"]);
        }

        Task Unsubscribing()
        {
            return adapter.Unsubscribe(["bead", "d", "bob"]);
        }

        Task Publishing()
        {
            return adapter.Publish(new BrokerPublication { Topic = Name, Payload = (byte[])[1] });
        }

        // * awaited, up: a code under 0x80 its table does not name, or a count other than one
        await IsLostOn(("an UNSUBACK", Unsubscribing), To<MqttUnsubscribePacket>((id) =>
        {
            return [0xB0, 0x04, .. id, 0x00, 0x01];
        }));
        await IsLostOn(("a SUBACK", Subscribing), To<MqttSubscribePacket>((id) =>
        {
            return [0x90, 0x04, .. id, 0x00, 0x03];
        }));
        await IsLostOn(("a PUBACK", Publishing), To<MqttPublishPacket>((id) =>
        {
            return [0x40, 0x03, .. id, 0x01];
        }));
        await IsLostOn(("a SUBACK", Subscribing), To<MqttSubscribePacket>((id) =>
        {
            return [0x90, 0x05, .. id, 0x00, 0x01, 0x01];
        }));
        await IsLostOn(("a SUBACK", Subscribing), To<MqttSubscribePacket>((id) =>
        {
            return [0x90, 0x05, .. id, 0x00, 0x01, 0x87];
        }));
        await IsLostOn(("an UNSUBACK", Unsubscribing), To<MqttUnsubscribePacket>((id) =>
        {
            return [0xB0, 0x05, .. id, 0x00, 0x00, 0x11];
        }));
        await IsLostOn(("a SUBACK", Subscribing), To<MqttSubscribePacket>((id) =>
        {
            return [0x90, 0x03, .. id, 0x00];
        }));
        await IsLostOn(("an UNSUBACK", Unsubscribing), To<MqttUnsubscribePacket>((id) =>
        {
            return [0xB0, 0x03, .. id, 0x00];
        }));

        // * a packet both wrong, of 0x03 and of a property MQTT 5 does not define, 0x7F: lost all the
        // same, whichever check found it
        await IsLostOn(("a SUBACK", Subscribing), To<MqttSubscribePacket>((id) =>
        {
            return [0x90, 0x06, .. id, 0x02, 0x7F, 0x00, 0x03];
        }));

        // * no request awaiting it, an identifier its link never used
        foreach (byte[] unawaited in new byte[][] { [0xB0, 0x04, 0x77, 0x77, 0x00, 0x01], [0x40, 0x03, 0x77, 0x77, 0x01], [0x90, 0x05, 0x77, 0x77, 0x00, 0x01, 0x01], [0xB0, 0x03, 0x77, 0x77, 0x00] })
        {
            await IsLostOn(("", null), (_) =>
            {
                return Task.FromResult(unawaited);
            });
        }

        // * before its CONNACK, an UNSUBACK of 0x01, then the CONNACK in the same write: another packet
        // first, its code unread, no down
        var told = downs.Count;
        var starting = adapter.Start();
        var early = await _script.Link();

        await early.Write([0xB0, 0x04, 0x00, 0x01, 0x00, 0x01, 0x20, 0x03, 0x00, 0x00, 0x00]);
        Assert.Equal("the link of ada ended before its CONNACK: its broker sent another packet first", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return starting;
        })).Message);
        await early.Closed.WaitAsync(Patience, Cancelled);
        Assert.IsType<MqttConnectPacket>(Assert.Single(early.Packets));
        await Task.Delay(50, Cancelled);
        Assert.Equal(told, downs.Count);
        Assert.False(adapter.IsLinked);
    }

    [Fact]
    public async Task Ends_its_stop_at_once_without_DISCONNECT_on_an_unreadable_packet_and_tells_its_loss_while_an_acknowledgement_is_pending_spec_15_26_15_29()
    {
        var bound = TimeSpan.FromSeconds(5);
        byte[] unreadable = [0x30, 0x0F, 0x00, 0x0A, .. Encoding.UTF8.GetBytes("bead/i/ada"), 0x02, 0x7F, 0x00];

        _script.IsHoldingUnsubscribes = true;

        // an adapter up, of connectTimeout 5 s, its link's downs heard, holding a subscription to
        // each topic given
        async Task<(MqttBrokerAdapter Adapter, ScriptedLink Link, ConcurrentQueue<BrokerDown> Downs)> Up(string[][] topics)
        {
            var adapter = AdapterOf((options) =>
            {
                return options with { ConnectTimeout = bound };
            });
            var (_, downs) = HeardOf(adapter);
            var link = await LinkUp((adapter, _script));

            foreach (var topic in topics)
            {
                var subscribing = adapter.Subscribe(topic);

                await SubAckOf((link, 1));
                await subscribing.WaitAsync(Patience, Cancelled);
            }

            return (adapter, link, downs);
        }

        // * once its broker wrote what its client cannot read, its stop settles within half its
        // connectTimeout, with no DISCONNECT sent
        async Task IsEndedBy((MqttBrokerAdapter Adapter, ScriptedLink Link, ConcurrentQueue<BrokerDown> Downs) up, (Task Stopping, byte[] Written) stop)
        {
            var watch = Stopwatch.StartNew();

            await up.Link.Write(stop.Written);
            await stop.Stopping.WaitAsync(Patience, Cancelled);
            Assert.True(watch.Elapsed < bound / 2, $"its stop settled {watch.Elapsed.TotalMilliseconds} ms after it");
            await up.Link.Closed.WaitAsync(Patience, Cancelled);
            Assert.DoesNotContain(up.Link.Packets, (packet) =>
            {
                return packet is MqttDisconnectPacket;
            });
            Assert.False(up.Adapter.IsLinked);
            await up.Adapter.Stop();
        }

        // * in its let-go, a PUBLISH carrying property 0x7F
        var publishing = await Up([Inbox]);
        var stopping = publishing.Adapter.Stop();

        await publishing.Link.Next<MqttUnsubscribePacket>();
        await IsEndedBy(publishing, (stopping, unreadable));
        Assert.Empty(publishing.Downs);

        // * in its let-go, an UNSUBACK of 0x01 while another's is withheld, under no context and under
        // one that posts its continuations
        foreach (var context in new SynchronizationContext?[] { null, new PostedContinuation() })
        {
            var two = await Up([Inbox, ["bead", "d", "bob"]]);
            var letting = StopUnder((two.Adapter, context));
            var first = await two.Link.Next<MqttUnsubscribePacket>();

            await two.Link.Next<MqttUnsubscribePacket>();
            await IsEndedBy(two, (letting, [0xB0, 0x04, .. IdentifierOf(first.PacketIdentifier), 0x00, 0x01]));
            Assert.Empty(two.Downs);
        }

        // * in its let-go, an UNSUBACK of no code
        var none = await Up([Inbox]);
        var leaving = none.Adapter.Stop();
        var unsubscribe = await none.Link.Next<MqttUnsubscribePacket>();

        await IsEndedBy(none, (leaving, [0xB0, 0x03, .. IdentifierOf(unsubscribe.PacketIdentifier), 0x00]));
        Assert.Empty(none.Downs);

        // * in its drain, a PUBACK of 0x01 to its publication, which fails with its link's loss,
        // never taken, under no context and under one that posts
        foreach (var context in new SynchronizationContext?[] { null, new PostedContinuation() })
        {
            var draining = await Up([]);
            var published = draining.Adapter.Publish(new BrokerPublication { Topic = Name, Payload = (byte[])[1] });
            var publish = await draining.Link.Next<MqttPublishPacket>();
            var drained = StopUnder((draining.Adapter, context));

            await Task.Delay(50, Cancelled);
            Assert.False(drained.IsCompleted);
            await IsEndedBy(draining, (drained, [0x40, 0x03, .. IdentifierOf(publish.PacketIdentifier), 0x01]));
            Assert.Equal(new BrokerDown(), Assert.Single(draining.Downs));
            Assert.StartsWith("the link of ada went down: its broker sent a PUBACK ", Assert.IsType<IOException>(await FailureOf(() =>
            {
                return published;
            })).Message, StringComparison.Ordinal);
        }

        // * a SUBACK of 0x01 0x01 to a SUBSCRIBE under way at its stop
        var asking = await Up([]);
        var subscribing = asking.Adapter.Subscribe(Inbox);
        var subscribe = await asking.Link.Next<MqttSubscribePacket>();
        var ending = asking.Adapter.Stop();

        await asking.Link.Next<MqttUnsubscribePacket>();
        await IsEndedBy(asking, (ending, [0x90, 0x05, .. IdentifierOf(subscribe.PacketIdentifier), 0x00, 0x01, 0x01]));
        Assert.Equal(new BrokerDown(), Assert.Single(asking.Downs));
        Assert.StartsWith("the link of ada went down: its broker sent a SUBACK ", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return subscribing;
        })).Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Sends_no_DISCONNECT_at_its_stop_once_its_reads_ended_on_a_packet_its_client_cannot_decode_its_client_saying_it_connected_a_moment_more_spec_15_26_15_29()
    {
        byte[] unreadable = [0x30, 0x0F, 0x00, 0x0A, .. Encoding.UTF8.GetBytes("bead/i/ada"), 0x02, 0x7F, 0x00];

        _script.IsHoldingUnsubscribes = true;

        // an adapter up over a client held saying it connected once told, holding a subscription
        // to each topic given
        async Task<(MqttBrokerAdapter Adapter, ScriptedLink Link, HeldConnectedClient Client)> Up(string[][] topics)
        {
            HeldConnectedClient? held = null;
            var adapter = AdapterOf((options) =>
            {
                return options with
                {
                    ClientOf = (client) =>
                    {
                        return held = new HeldConnectedClient(client);
                    },
                };
            });
            var link = await LinkUp((adapter, _script));

            foreach (var topic in topics)
            {
                var subscribing = adapter.Subscribe(topic);

                await SubAckOf((link, 1));
                await subscribing.WaitAsync(Patience, Cancelled);
            }

            return (adapter, link, held!);
        }

        // * MQTTnet's moment held: what its stop awaited failed with its link, its client saying it
        // connected all the same; its stop settles, no DISCONNECT asked
        async Task IsEndedBy((MqttBrokerAdapter Adapter, ScriptedLink Link, HeldConnectedClient Client) up, Task stopping)
        {
            up.Client.IsHeld = true;
            await up.Link.Write(unreadable);
            await stopping.WaitAsync(Patience, Cancelled);
            await up.Link.Closed.WaitAsync(Patience, Cancelled);
            Assert.Equal(0, up.Client.Disconnects);
            Assert.DoesNotContain(up.Link.Packets, (packet) =>
            {
                return packet is MqttDisconnectPacket;
            });
            up.Client.IsHeld = false;
            await up.Adapter.Stop();
        }

        // * in its drain, no filter held: its publication's PUBACK awaited
        var draining = await Up([]);
        var published = draining.Adapter.Publish(new BrokerPublication { Topic = Name, Payload = (byte[])[1] });

        await draining.Link.Next<MqttPublishPacket>();
        await IsEndedBy(draining, draining.Adapter.Stop());
        await Record.ExceptionAsync(() =>
        {
            return published;
        });

        // * in its let-go: its UNSUBACK withheld
        var letting = await Up([Inbox]);
        var stopping = letting.Adapter.Stop();

        await letting.Link.Next<MqttUnsubscribePacket>();
        await IsEndedBy(letting, stopping);
    }

    [Fact]
    public async Task Reads_an_acknowledgement_of_0x80_or_more_its_table_does_not_name_as_a_refusal_awaited_or_not_naming_its_code_its_link_kept_spec_15_27_15_28()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var link = await LinkUp((adapter, _script));

        // * a PUBACK of 0x95, as Mosquitto 2.1.4 sends it past its message_size_limit: refused,
        // naming it, then the next publication taken
        var refused = adapter.Publish(new BrokerPublication { Topic = Name, Payload = (byte[])[1] });
        var publish = await link.Next<MqttPublishPacket>();

        await link.Write([0x40, 0x03, .. IdentifierOf(publish.PacketIdentifier), 0x95]);
        Assert.Contains("PUBACK 0x95", (await FailureOf(() =>
        {
            return refused;
        })).Message, StringComparison.Ordinal);

        var taken = adapter.Publish(new BrokerPublication { Topic = Name, Payload = (byte[])[2] });

        await PubAckOf((link, (await link.Next<MqttPublishPacket>()).PacketIdentifier, 0));
        Assert.Equal(BrokerPublished.Taken, await taken.WaitAsync(Patience, Cancelled));

        // * a SUBACK of 0x95: refused, naming it, its filter forgotten, its broker installing none
        var subscribing = adapter.Subscribe(["bead", "d", "bob"]);

        await SubAckOf((link, 0x95));
        Assert.Equal("the broker of ada refused the subscription to bead/d/bob: 0x95", (await FailureOf(() =>
        {
            return subscribing;
        })).Message);

        // * an UNSUBACK of 0x95: refused, naming it, its filter kept for its stop
        var held = adapter.Subscribe(Inbox);

        await SubAckOf((link, 1));
        await held.WaitAsync(Patience, Cancelled);
        _script.IsHoldingUnsubscribes = true;

        var leaving = adapter.Unsubscribe(Inbox);
        var unsubscribe = await link.Next<MqttUnsubscribePacket>();

        await link.Write([0xB0, 0x04, .. IdentifierOf(unsubscribe.PacketIdentifier), 0x00, 0x95]);
        Assert.Contains("UNSUBACK 0x95", (await FailureOf(() =>
        {
            return leaving;
        })).Message, StringComparison.Ordinal);

        // * an UNSUBACK of 0xFF no request awaits: ignored, the next publication taken behind it
        var after = adapter.Publish(new BrokerPublication { Topic = Name, Payload = (byte[])[3] });

        await link.Write([0xB0, 0x04, 0x77, 0x77, 0x00, 0xFF]);
        await PubAckOf((link, (await link.Next<MqttPublishPacket>()).PacketIdentifier, 0));
        Assert.Equal(BrokerPublished.Taken, await after.WaitAsync(Patience, Cancelled));

        Assert.Empty(downs);
        Assert.Empty(messages);
        Assert.True(adapter.IsLinked);
        Assert.DoesNotContain(link.Packets, (packet) =>
        {
            return packet is MqttDisconnectPacket;
        });

        // its stop lets go of the filter its UNSUBACK refused, and of none its SUBACK refused
        _script.IsHoldingUnsubscribes = false;
        await adapter.Stop().WaitAsync(Patience, Cancelled);
        Assert.Equal(["bead/i/ada", "bead/i/ada"], LetGoOf(link));
    }

    [Fact]
    public async Task Hands_on_what_came_before_a_packet_its_client_cannot_read_in_one_read_in_its_order_then_loses_its_link_spec_15_29()
    {
        // * an UNSUBACK of 0x01 no request awaits, judged at its inspector; a PUBLISH of property
        // 0x7F, which MQTTnet refuses as it decodes it; a packet of type 0 and one past its Maximum
        // Packet Size, its guard's; a PUBREL of a Packet Identifier of 0, judged as it is answered;
        // and its connection's end
        byte[][] unreadables =
        [
            [0xB0, 0x04, 0x77, 0x77, 0x00, 0x01],
            [0x30, 0x0F, 0x00, 0x0A, .. Encoding.UTF8.GetBytes("bead/i/ada"), 0x02, 0x7F, 0x00],
            [0x00, 0x00],
            [0x30, 0x80, 0x80, 0x04],
            [0x62, 0x02, 0x00, 0x00],
            [],
        ];

        foreach (var unreadable in unreadables)
        {
            await using var own = await LinkedTo((options) =>
            {
                return options with { MaximumPacketSize = 2_048 };
            });
            var publishing = own.Adapter.Publish(PublicationOf((0, 16)));
            var publish = await own.Link.Next<MqttPublishPacket>();
            byte[] handed = [.. Enumerable.Range(0, 32).Select((index) => { return (byte)index; })];
            var beside = handed.SelectMany((index) => { return EncodedOf(PublishOf((string.Join('/', Inbox), [index], (ushort)(index + 1)))); });
            var heard = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);

            own.Adapter.Down += (_) =>
            {
                heard.TrySetResult(own.Messages.Count);
            };
            // * the first one held a moment by its listener, those behind it still in MQTTnet's queue as
            // what ends the link is read
            own.Adapter.Message += (message) =>
            {
                if (message.Payload.Span[0] == 0)
                {
                    Thread.Sleep(Moment);
                }
            };
            await own.Link.Write([0x40, 0x03, .. IdentifierOf(publish.PacketIdentifier), 0x00, .. beside, .. unreadable]);

            if (unreadable.Length == 0)
            {
                own.Link.EndWriting();
            }

            // * each handed on once, in its order, before its down
            Assert.Equal(handed.Length, await heard.Task.WaitAsync(Patience, Cancelled));
            Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));
            await Task.Delay(Moment, Cancelled);
            Assert.Equal(handed, own.Messages.Select((message) => { return message.Payload.Span[0]; }));
            Assert.Equal([new BrokerDown()], own.Downs);
            Assert.Empty(own.Link.PacketsOf<MqttDisconnectPacket>());
        }
    }

    /// <summary>Acknowledges before its stop's DISCONNECT the messages settled behind one left unsettled, in the order they came.</summary>
    [Fact]
    public async Task Acknowledges_before_its_stop_s_DISCONNECT_the_messages_settled_behind_one_left_unsettled_in_the_order_they_came_spec_15_26()
    {
        await using var own = await LinkedTo((options) => { return options with { ConnectTimeout = TimeSpan.FromSeconds(1) }; });

        await own.Link.Write([.. new ushort[] { 9, 10, 11, 12 }.SelectMany((identifier) => { return EncodedOf(PublishOf((string.Join('/', Inbox), [7], identifier))); })]);
        await Until(() => { return own.Messages.Count == 4; });

        var messages = own.Messages.ToArray();

        messages[3].Settle();
        messages[1].Settle();
        await Task.Delay(Moment, Cancelled);
        Assert.Empty(own.Link.PacketsOf<MqttPubAckPacket>());
        Assert.Equal(2, own.Adapter.Unsettled);

        var stopping = own.Adapter.Stop();

        await own.Link.Next<MqttDisconnectPacket>();

        // * settled once its DISCONNECT went, never acknowledged
        messages[0].Settle();
        own.Link.EndWriting();
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Equal([typeof(MqttConnectPacket), typeof(MqttPubAckPacket), typeof(MqttPubAckPacket), typeof(MqttDisconnectPacket)], own.Link.Packets.Select((packet) => { return packet.GetType(); }));
        Assert.Equal([10, 12], own.Link.PacketsOf<MqttPubAckPacket>().Select((puback) => { return (int)puback.PacketIdentifier; }));
    }

    [Fact]
    public async Task Acknowledges_its_messages_in_the_order_they_came_whatever_order_they_are_settled_in()
    {
        await using var own = await LinkedTo();

        await own.Link.Write([.. new ushort[] { 9, 10, 11 }.SelectMany((identifier) => { return EncodedOf(PublishOf((string.Join('/', Inbox), [7], identifier))); })]);
        await Until(() => { return own.Messages.Count == 3; });

        var messages = own.Messages.ToArray();

        messages[2].Settle();
        messages[1].Settle();
        messages[0].Settle();
        await Until(() => { return own.Link.PacketsOf<MqttPubAckPacket>().Count == 3; });
        Assert.Equal([9, 10, 11], own.Link.PacketsOf<MqttPubAckPacket>().Select((puback) => { return (int)puback.PacketIdentifier; }));
        Assert.Equal(0, own.Adapter.Unsettled);
        await own.Adapter.Stop();
    }

    [Fact]
    public async Task Reads_on_behind_an_acknowledgement_its_broker_does_not_read()
    {
        await using var own = await LinkedTo((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce };
        });

        own.Link.Pause();

        var (_, unwritten) = await StalledOf(own.Adapter);

        // * a message at least once settled as it comes, one of QoS 2 and its release, then its
        // broker's DISCONNECT, each its own read
        own.Adapter.Message += (message) =>
        {
            message.Settle();
        };

        foreach (var bytes in new byte[][]
        {
            EncodedOf(PublishOf((string.Join('/', Inbox), [7], 9))),
            [0x34, 0x0F, 0x00, 0x0A, .. Encoding.UTF8.GetBytes("bead/i/ada"), 0x00, 0x07, 0x00],
            [0x62, 0x02, 0x00, 0x07],
            [0xE0, 0x01, 0x8E],
        })
        {
            await own.Link.Write(bytes);
            await Task.Delay(Moment, Cancelled);
        }

        await Until(() => { return !own.Downs.IsEmpty; }, AtOnce);
        Assert.Equal([new BrokerDown { IsTakenOver = true }], own.Downs);
        Assert.Single(own.Messages);
        Assert.Contains("was taken over", (await FailureOf(() => { return unwritten; })).Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Loses_its_link_once_on_a_packet_past_its_Maximum_Packet_Size_beside_its_CONNACK_in_one_read_spec_15_29()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { MaximumPacketSize = 1_100 };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        var link = await _script.Link();

        // * one broker write: a successful CONNACK followed by a header alone
        await link.Write([0x20, 0x03, 0, 0, 0, 0x32, 0x80, 0x80, 0x80, 0x08]);
        await link.Closed.WaitAsync(Patience, Cancelled);
        var failure = await Record.ExceptionAsync(() =>
        {
            return starting.WaitAsync(Patience, Cancelled);
        });

        Assert.Null(failure);
        Assert.Equal([new BrokerDown()], downs);
        Assert.Empty(messages);
        Assert.False(adapter.IsLinked);
        Assert.IsType<MqttConnectPacket>(Assert.Single(link.Packets));
    }

    [Fact]
    public async Task Loses_its_link_once_on_a_packet_past_its_Maximum_Packet_Size_after_its_CONNACK_before_its_caller_resumes_spec_15_29()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { MaximumPacketSize = 1_100 };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var held = new HeldContinuation();
        var previous = SynchronizationContext.Current;
        Task starting;

        // * hold the adapter's await of ConnectAsync after MQTTnet accepts its CONNACK,
        // while its receiving loop keeps reading and the adapter has not counted itself up
        SynchronizationContext.SetSynchronizationContext(held);
        try
        {
            starting = adapter.Start();
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(previous);
        }

        var link = await _script.Link();

        // * a CONNACK of 0x00 whose Maximum Packet Size (0x27) is 1,024 bytes
        await link.Write([0x20, 0x08, 0, 0, 0x05, 0x27, 0, 0, 0x04, 0]);
        var resume = await held.Posted.Task.WaitAsync(Patience, Cancelled);

        try
        {
            Assert.False(starting.IsCompleted);
            Assert.True(adapter.IsLinked);
            await link.Write([0x32, 0x80, 0x80, 0x80, 0x08]);
            await link.Closed.WaitAsync(Patience, Cancelled);
        }
        finally
        {
            resume();
        }

        var failure = await Record.ExceptionAsync(() =>
        {
            return starting.WaitAsync(Patience, Cancelled);
        });

        Assert.Null(failure);
        Assert.Equal([new BrokerDown()], downs);
        Assert.Empty(messages);
        Assert.False(adapter.IsLinked);
        Assert.Equal(MqttPackets.LargestPayload(("bead/i/ada", 1_024), new MqttPublishShape(1, true)), adapter.MaximumPayloadBytes(Inbox));
        Assert.IsType<MqttConnectPacket>(Assert.Single(link.Packets));
    }

    [Fact]
    public async Task Loses_its_link_once_as_its_network_connection_ends_after_its_CONNACK_before_its_caller_resumes_spec_15_26()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var held = new HeldContinuation();
        var previous = SynchronizationContext.Current;
        Task starting;

        // * hold the adapter's await of ConnectAsync after MQTTnet accepts its CONNACK
        SynchronizationContext.SetSynchronizationContext(held);
        try
        {
            starting = adapter.Start();
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(previous);
        }

        var link = await _script.Link();

        await link.Write([0x20, 0x03, 0, 0, 0]);
        var resume = await held.Posted.Task.WaitAsync(Patience, Cancelled);

        try
        {
            Assert.False(starting.IsCompleted);
            link.End();
            await link.Closed.WaitAsync(Patience, Cancelled);
        }
        finally
        {
            resume();
        }

        var failure = await Record.ExceptionAsync(() =>
        {
            return starting.WaitAsync(Patience, Cancelled);
        });

        Assert.Null(failure);
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        Assert.Equal([new BrokerDown()], downs);
        Assert.Empty(messages);
        Assert.False(adapter.IsLinked);
        Assert.IsType<MqttConnectPacket>(Assert.Single(link.Packets));
    }

    [Fact]
    public async Task Fails_its_start_on_a_CONNACK_that_refuses_or_says_Maximum_QoS_0_beside_a_packet_past_its_Maximum_Packet_Size_in_one_read_naming_the_CONNACK_spec_15_26_15_29()
    {
        // * one broker write each: a CONNACK, then a header alone past 1,100 bytes
        (byte[] ConnAck, string Named)[] refusals =
        [
            ([0x20, 0x03, 0, 0x86, 0], "CONNACK 0x86, Bad User Name or Password"),
            ([0x20, 0x03, 0, 0x01, 0], "0x01"),
            ([0x20, 0x05, 0, 0, 0x02, 0x24, 0], "Maximum QoS 0"),
        ];

        foreach (var (connAck, named) in refusals)
        {
            var adapter = AdapterOf((options) =>
            {
                return options with { MaximumPacketSize = 1_100 };
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (messages, downs) = HeardOf(adapter);
            var starting = adapter.Start();
            var link = await _script.Link();

            await link.Write([.. connAck, 0x32, 0x80, 0x80, 0x80, 0x08]);
            var failure = Assert.IsType<IOException>(await FailureOf(() =>
            {
                return starting;
            }));

            Assert.Contains(named, failure.Message, StringComparison.Ordinal);
            Assert.DoesNotContain("past its Maximum Packet Size", failure.Message, StringComparison.Ordinal);
            await link.Closed.WaitAsync(Patience, Cancelled);
            Assert.Empty(downs);
            Assert.Empty(messages);
            Assert.False(adapter.IsLinked);
            Assert.IsType<MqttConnectPacket>(Assert.Single(link.Packets));
        }
    }

    [Fact]
    public async Task Fails_its_start_on_a_CONNACK_that_refuses_says_Session_Present_1_or_says_Maximum_QoS_0_beside_a_PUBREL_and_a_PUBLISH_of_QoS_1_in_one_read_handing_nothing_on_and_acknowledging_nothing_spec_15_26()
    {
        // * one broker write each: a CONNACK, a PUBREL of packet identifier 7, then a PUBLISH of QoS 1
        // to its inbox, packet identifier 7, one byte of payload; Session Present 1 alone told to its broker, by a DISCONNECT
        (byte[] ConnAck, string Named, bool IsTold)[] answers =
        [
            ([0x20, 0x03, 0, 0x86, 0], "CONNACK 0x86, Bad User Name or Password", false),
            ([0x20, 0x03, 0x01, 0, 0], "Session Present 1", true),
            ([0x20, 0x05, 0, 0, 0x02, 0x24, 0], "Maximum QoS 0", false),
        ];
        byte[] publish = [0x32, 0x10, 0x00, 0x0a, .. "bead/i/ada"u8, 0x00, 0x07, 0x00, 0xff];

        foreach (var (connAck, named, isTold) in answers)
        {
            var adapter = AdapterOf();
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var messages = new ConcurrentQueue<BrokerMessage>();
            var downs = new ConcurrentQueue<BrokerDown>();

            adapter.Message += (message) =>
            {
                messages.Enqueue(message);
                message.Settle();
            };
            adapter.Down += (down) =>
            {
                downs.Enqueue(down);
            };

            var held = new HeldContinuation();
            var previous = SynchronizationContext.Current;
            Task starting;

            // * hold the adapter's await of ConnectAsync, so that only its client's own reading moves
            SynchronizationContext.SetSynchronizationContext(held);
            try
            {
                starting = adapter.Start();
            }
            finally
            {
                SynchronizationContext.SetSynchronizationContext(previous);
            }

            var link = await _script.Link();

            await link.Write([.. connAck, 0x62, 0x02, 0x00, 0x07, .. publish]);
            var resume = await held.Posted.Task.WaitAsync(Patience, Cancelled);

            try
            {
                await Task.WhenAny(link.Closed, Task.Delay(Patience, Cancelled));
            }
            finally
            {
                resume();
            }

            var failure = Assert.IsType<IOException>(await FailureOf(() =>
            {
                return starting;
            }));

            Assert.Contains(named, failure.Message, StringComparison.Ordinal);
            await link.Closed.WaitAsync(Patience, Cancelled);
            await Task.Delay(50, Cancelled);
            Assert.Empty(messages);
            Assert.Empty(downs);
            Assert.False(adapter.IsLinked);
            Assert.Equal(isTold ? 2 : 1, link.Packets.Count);
            Assert.Equal(isTold ? 1 : 0, link.PacketsOf<MqttDisconnectPacket>().Count);
        }
    }

    [Fact]
    public async Task Stops_its_link_with_a_DISCONNECT_of_0x00_after_its_CONNACK_before_its_caller_resumes_its_start_succeeding_and_no_down_told_spec_15_26()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var held = new HeldContinuation();
        var previous = SynchronizationContext.Current;
        Task starting;

        // * hold the adapter's await of ConnectAsync after MQTTnet accepts its CONNACK
        SynchronizationContext.SetSynchronizationContext(held);
        try
        {
            starting = adapter.Start();
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(previous);
        }

        var link = await _script.Link();

        await link.Write([0x20, 0x03, 0, 0, 0]);
        var resume = await held.Posted.Task.WaitAsync(Patience, Cancelled);

        try
        {
            Assert.False(starting.IsCompleted);
            await adapter.Stop().WaitAsync(Patience, Cancelled);
        }
        finally
        {
            resume();
        }

        var failure = await Record.ExceptionAsync(() =>
        {
            return starting.WaitAsync(Patience, Cancelled);
        });

        Assert.Null(failure);
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
        Assert.Empty(messages);
        Assert.False(adapter.IsLinked);
        Assert.Collection(
            link.Packets,
            (packet) =>
            {
                Assert.IsType<MqttConnectPacket>(packet);
            },
            (packet) =>
            {
                Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, Assert.IsType<MqttDisconnectPacket>(packet).ReasonCode);
            });
    }

    [Fact]
    public async Task Takes_a_start_from_its_down_s_listener_once_its_link_is_lost_beside_its_CONNACK_spec_15_26()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { MaximumPacketSize = 1_100 };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var restarted = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);

        // * a start made as its down is told, synchronously, what it returns kept
        adapter.Down += (_) =>
        {
            restarted.TrySetResult(adapter.Start());
        };

        var starting = adapter.Start();
        var link = await _script.Link();

        await link.Write([0x20, 0x03, 0, 0, 0, 0x32, 0x80, 0x80, 0x80, 0x08]);
        var failure = await Record.ExceptionAsync(() =>
        {
            return starting.WaitAsync(Patience, Cancelled);
        });

        Assert.Null(failure);
        var restarting = await restarted.Task.WaitAsync(Patience, Cancelled);

        Assert.Equal([new BrokerDown()], downs);
        Assert.Empty(messages);

        // its restart taken, never refused as up already: a second link comes, its CONNECT read
        var next = await _script.Link();

        Assert.Equal(Id, next.Connect.ClientId);
        await next.Send(ScriptedLink.ConnAck());
        await restarting.WaitAsync(Patience, Cancelled);
        Assert.True(adapter.IsLinked);
        await adapter.Stop();
        Assert.False(adapter.IsLinked);
    }

    [Fact]
    public async Task Tells_its_link_taken_over_its_start_succeeding_on_a_DISCONNECT_of_0x8E_beside_its_CONNACK_in_one_read_spec_15_21_15_26()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        var link = await _script.Link();

        // * one broker write: a successful CONNACK, then a DISCONNECT of 0x8E, then its end
        await link.Write([0x20, 0x03, 0, 0, 0, 0xE0, 0x02, 0x8E, 0]);
        link.End();
        var failure = await Record.ExceptionAsync(() =>
        {
            return starting.WaitAsync(Patience, Cancelled);
        });

        Assert.Null(failure);
        await link.Closed.WaitAsync(Patience, Cancelled);
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        Assert.Equal([new BrokerDown { IsTakenOver = true }], downs);
        Assert.Empty(messages);
        Assert.False(adapter.IsLinked);
        Assert.IsType<MqttConnectPacket>(Assert.Single(link.Packets));
    }

    // * a caller's context that posts each continuation, as a UI thread's or a test runner's does,
    // none run inside the call that completed its task: the stop's awaits resume on the pool, after
    // MQTTnet's receive loop went on
    private sealed class PostedContinuation : SynchronizationContext
    {
        public override void Post(SendOrPostCallback callback, object? state)
        {
            ThreadPool.QueueUserWorkItem((_) =>
            {
                SetSynchronizationContext(this);
                callback(state);
            });
        }
    }

    private sealed class HeldContinuation : SynchronizationContext
    {
        public TaskCompletionSource<Action> Posted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override void Post(SendOrPostCallback callback, object? state)
        {
            Assert.True(Posted.TrySetResult(() =>
            {
                callback(state);
            }), "the adapter posts one continuation after its CONNACK");
        }
    }

    [Fact]
    public async Task Announces_as_its_receive_bound_the_largest_payload_of_a_message_to_its_inbox_within_its_Maximum_Packet_Size_a_life_counted_spec_15_30()
    {
        var server = AdapterOf();
        await using var serverEnd = AdapterEnd.Of(server);
        var peer = AdapterOf((options) =>
        {
            return options with { MaximumPacketSize = 4_096 };
        });
        await using var peerEnd = AdapterEnd.Of(peer);

        Assert.Equal(16_777_188, server.ReceiveBound(["bead", "i", "server"]));
        Assert.Equal(4_072, peer.ReceiveBound(["bead", "i", "peer"]));

        // * a topic whose PUBLISH alone passes the bound leaves no payload any room
        Assert.Equal(0, peer.ReceiveBound(["bead", "i", new string('p', 4_096)]));
        Assert.Equal(16_777_216, MqttPackets.MaximumPacketSize);

        // a bound whose receive bound is under 1,024 is refused as its participant is built, and one
        // past what MQTT 5 writes as the adapter is
        var small = AdapterOf((options) =>
        {
            return options with { MaximumPacketSize = 1_000 };
        });
        await using var smallEnd = AdapterEnd.Of(small);

        Assert.StartsWith("a participant's inbox takes a parcel of 1,024 bytes at least", Assert.Throws<ArgumentException>(() =>
        {
            return new BrokerParticipant(small);
        }).Message, StringComparison.Ordinal);
        Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return AdapterOf((options) =>
            {
                return options with { MaximumPacketSize = 268_435_461 };
            });
        });
    }

    [Fact]
    public async Task Tells_its_link_lost_once_and_nothing_of_a_lost_link_reaches_the_next_no_message_no_acknowledgement_no_PUBACK_s_reason_no_quota_spec_15_26()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var single = ScriptedLink.ConnAck();

        single.ReceiveMaximum = 1;

        var first = await LinkUp((adapter, _script), (single, null));

        await first.Send(PublishOf(("bead/i/ada", [1], 5)));
        await Until(() =>
        {
            return !messages.IsEmpty;
        });

        var pending = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[1] });
        var waiting = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[2] });
        var sent = await first.Next<MqttPublishPacket>();

        first.Cut();
        Assert.IsType<IOException>(await FailureOf(() =>
        {
            return pending;
        }));

        // ! its down told before what failed of it, though MQTTnet fails it first: its participant
        // reads the failure as its link's loss, never as a refusal (spec 15.21)
        Assert.Single(downs);
        Assert.IsType<IOException>(await FailureOf(() =>
        {
            return waiting;
        }));
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        await Task.Delay(50, Cancelled);
        Assert.Equal([new BrokerDown()], downs);

        // * the next link's quota is its own, and the former's message is acknowledged on none
        var second = await LinkUp((adapter, _script), (single, null));

        Assert.Single(messages).Settle();
        Assert.Equal(0, adapter.Unsettled);

        // a PUBACK of the former's packet identifier taken as no reason of the next
        await PubAckOf((second, sent.PacketIdentifier, 0x10));
        await Task.Delay(50, Cancelled);

        var next = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[3] });
        var publish = await second.Next<MqttPublishPacket>();

        await PubAckOf((second, publish.PacketIdentifier, 0));
        Assert.Equal(BrokerPublished.Taken, await next.WaitAsync(Patience, Cancelled));
        await Task.Delay(50, Cancelled);
        Assert.Empty(second.PacketsOf<MqttPubAckPacket>());
        Assert.Single(downs);

        // a listener let go hears no loss after
        var later = new ConcurrentQueue<BrokerDown>();

        adapter.Down += later.Enqueue;
        adapter.Down -= later.Enqueue;
        second.Cut();
        await Until(() =>
        {
            return downs.Count > 1;
        });
        Assert.Empty(later);
        await adapter.Stop();
    }

    [Fact]
    public async Task Refuses_what_is_asked_while_its_link_is_down_and_leaves_no_library_to_reconnect_subscribe_again_or_hold_a_publication_spec_15_26()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);

        async Task NotUp(Func<Task> asked)
        {
            Assert.Equal("the link of ada is not up", Assert.IsType<InvalidOperationException>(await FailureOf(asked)).Message);
        }

        await NotUp(() =>
        {
            return adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[1] });
        });
        await NotUp(() =>
        {
            return adapter.Subscribe(Inbox);
        });
        await NotUp(() =>
        {
            return adapter.Unsubscribe(Inbox);
        });

        var link = await LinkUp((adapter, _script));
        var subscribing = adapter.Subscribe(Inbox);

        // one link at a time: a start of a link up is refused
        Assert.Equal("the link of ada is up already", Assert.IsType<InvalidOperationException>(await FailureOf(() =>
        {
            return adapter.Start();
        })).Message);
        await SubAckOf((link, 1));
        await subscribing.WaitAsync(Patience, Cancelled);
        link.Cut();
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        await NotUp(() =>
        {
            return adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[1] });
        });

        // no link comes of its own, and the next one subscribes nothing nor sends what was refused
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return _script.Link(TimeSpan.FromMilliseconds(1_500));
        });

        var next = await LinkUp((adapter, _script));

        await Task.Delay(100, Cancelled);
        Assert.IsType<MqttConnectPacket>(Assert.Single(next.Packets));
        await adapter.Stop();
    }

    [Fact]
    public async Task Gives_up_a_start_a_subscription_or_a_publication_its_signal_aborts_a_publication_that_waits_on_its_quota_leaving_it_unsent_and_retires_its_link_where_what_it_asked_may_have_gone_spec_15_26()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        using var given = new CancellationTokenSource();
        var starting = adapter.Start(new BrokerStart { CancellationToken = given.Token });

        await _script.Link();
        await given.CancelAsync();
        await FailureOf(() =>
        {
            return starting;
        });
        Assert.Empty(downs);
        await FailureOf(() =>
        {
            return adapter.Start(new BrokerStart { CancellationToken = new CancellationToken(true) });
        });

        // a stop before its CONNACK ends the start, and one as it asks its password, too
        var stoppedEarly = adapter.Start();

        await _script.Link();
        await adapter.Stop();
        Assert.Contains("before its CONNACK", (await FailureOf(() =>
        {
            return stoppedEarly;
        })).Message, StringComparison.Ordinal);

        var asking = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var asked = AdapterOf((options) =>
        {
            return options with
            {
                Password = null,
                PasswordProvider = (_) =>
                {
                    return new ValueTask<string>(asking.Task);
                },
            };
        });
        await using var askedEnd = AdapterEnd.Of(asked);
        var askedStart = asked.Start();

        await asked.Stop();
        asking.SetResult(Password);
        Assert.Equal("the link of ada stopped as it started", (await FailureOf(() =>
        {
            return askedStart;
        })).Message);

        var single = ScriptedLink.ConnAck();

        single.ReceiveMaximum = 1;

        var link = await LinkUp((adapter, _script), (single, null));
        var first = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[1] });
        using var leaving = new CancellationTokenSource();
        var waiting = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[2], CancellationToken = leaving.Token });

        await link.Next<MqttPublishPacket>();
        await leaving.CancelAsync();
        Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
        {
            return waiting;
        }));

        // * its link kept: the first still awaits its PUBACK, and nothing goes after it
        await PubAckOf((link, link.PacketsOf<MqttPublishPacket>()[0].PacketIdentifier, 0));
        Assert.Equal(BrokerPublished.Taken, await first.WaitAsync(Patience, Cancelled));
        await Task.Delay(50, Cancelled);
        Assert.Single(link.PacketsOf<MqttPublishPacket>());
        Assert.Empty(downs);

        // a subscription given up once its SUBSCRIBE went retires its link
        using var cancelled = new CancellationTokenSource();
        var subscribing = adapter.Subscribe(Inbox, new BrokerSubscription { CancellationToken = cancelled.Token });

        await link.Next<MqttSubscribePacket>();
        await cancelled.CancelAsync();
        await FailureOf(() =>
        {
            return subscribing;
        });
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        Assert.Equal([new BrokerDown()], downs);
        await link.Closed.WaitAsync(Patience, Cancelled);

        // and a signal aborted already sends nothing
        var again = await LinkUp((adapter, _script));

        await FailureOf(() =>
        {
            return adapter.Subscribe(Inbox, new BrokerSubscription { CancellationToken = new CancellationToken(true) });
        });
        await FailureOf(() =>
        {
            return adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[1], CancellationToken = new CancellationToken(true) });
        });
        await Task.Delay(50, Cancelled);
        Assert.IsType<MqttConnectPacket>(Assert.Single(again.Packets));

        // and a publication given up once its PUBLISH went retires its link, too
        using var abandoned = new CancellationTokenSource();
        var publishing = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[3], CancellationToken = abandoned.Token });

        await again.Next<MqttPublishPacket>();
        await abandoned.CancelAsync();
        Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
        {
            return publishing;
        }));
        await Until(() =>
        {
            return downs.Count > 1;
        });
        Assert.Equal([new BrokerDown(), new BrokerDown()], downs);
        await again.Closed.WaitAsync(Patience, Cancelled);
        await adapter.Stop();
    }

    [Fact]
    public async Task Retires_its_link_where_a_publication_at_most_once_is_given_up_before_its_packet_is_written_spec_15_26_15_28()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var link = await LinkUp((adapter, _script));
        var mebibyte = new byte[1_048_576];
        var held = new List<Task<BrokerPublished>>();

        // * 64 MiB its broker does not read, so that its writer blocks; each asked in a turn of its own
        link.Pause();

        for (var index = 0; index < 64; index += 1)
        {
            held.Add(adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = mebibyte }));
            await Task.Yield();
        }

        using var given = new CancellationTokenSource();
        var givenUp = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[1], CancellationToken = given.Token });

        await Task.Delay(100, Cancelled);
        Assert.False(givenUp.IsCompleted, "held behind what is not written");
        await given.CancelAsync();
        Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
        {
            return givenUp;
        }));

        // * it may go yet, so its link goes
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        Assert.Equal([new BrokerDown()], downs);

        foreach (var publishing in held)
        {
            var failure = await Record.ExceptionAsync(() =>
            {
                return publishing.WaitAsync(Patience, Cancelled);
            });

            if (failure is not null)
            {
                Assert.Equal("the link of ada was retired: what it was asked was given up once it may have gone", Assert.IsType<IOException>(failure).Message);
            }
        }

        // * its network connection closed, no DISCONNECT: what waited never written whole
        link.Resume();
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.DoesNotContain(link.Packets, (packet) =>
        {
            return packet is MqttDisconnectPacket;
        });
        Assert.True(link.PacketsOf<MqttPublishPacket>().Count < 64, "what waited never written whole");
        Assert.False(adapter.IsLinked);
    }

    // spec 15.26
    [Fact]
    public async Task Asks_its_password_provider_outside_the_call_to_start_before_the_start_settles()
    {
        // whether the application's call to start runs, as each ask of its provider saw it on its own
        // thread
        using var isCalling = new ThreadLocal<bool>();
        var asked = new ConcurrentQueue<bool>();
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                Password = null,
                PasswordProvider = (_) =>
                {
                    asked.Enqueue(isCalling.Value);

                    return ValueTask.FromResult(Password);
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        Task starting;

        isCalling.Value = true;
        try
        {
            starting = adapter.Start();
        }
        finally
        {
            isCalling.Value = false;
        }

        var link = await _script.Link();

        await link.Send(ScriptedLink.ConnAck());
        await starting.WaitAsync(Patience, Cancelled);

        // read once the start settled: a provider not asked yet would pass a read before it
        Assert.Equal([false], asked);
        await adapter.Stop();
    }

    [Fact]
    public async Task Fails_its_start_once_its_password_provider_outlives_its_connect_timeout_and_takes_no_late_answer()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var late = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                ConnectTimeout = TimeSpan.FromMilliseconds(200),
                Platform = clock,
                Password = null,
                PasswordProvider = (_) =>
                {
                    return new ValueTask<string>(late.Task);
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);

        var failing = FailureOf(() =>
        {
            return adapter.Start();
        });

        Assert.Contains(TimeSpan.FromMilliseconds(200), await clock.UntilArmed(TimeSpan.FromMilliseconds(200), Patience));
        await clock.Advance(TimeSpan.FromMilliseconds(199));
        Assert.False(failing.IsCompleted);
        await clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal("the link of ada had no password within 200 ms, its connectTimeout", Assert.IsType<TimeoutException>(await failing.WaitAsync(Patience, Cancelled)).Message);

        // * its answer, come too late, opens no network connection
        late.SetResult(Password);
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return _script.Link(TimeSpan.FromMilliseconds(300));
        });
        Assert.Equal((false, 0), (adapter.IsLinked, downs.Count));

        // * one connectTimeout from its start's call: its CONNACK waits what its ask left of it
        var slow = AdapterOf((options) =>
        {
            return options with
            {
                ConnectTimeout = TimeSpan.FromMilliseconds(600),
                Platform = clock,
                Password = null,
                PasswordProvider = async (token) =>
                {
                    await Task.Delay(TimeSpan.FromMilliseconds(450), clock, token);

                    return Password;
                },
            };
        });
        await using var slowEnd = AdapterEnd.Of(slow);
        var began = clock.GetTimestamp();
        var waiting = FailureOf(() =>
        {
            return slow.Start();
        });

        Assert.Contains(TimeSpan.FromMilliseconds(450), await clock.UntilArmed(TimeSpan.FromMilliseconds(450), Patience));
        await clock.Advance(TimeSpan.FromMilliseconds(449));
        Assert.False(waiting.IsCompleted);
        await clock.Advance(TimeSpan.FromMilliseconds(1));
        await _script.Link();
        await clock.Advance(TimeSpan.FromMilliseconds(149));
        Assert.False(waiting.IsCompleted);
        await clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal("the link of ada had no CONNACK within 600 ms, its connectTimeout", Assert.IsType<TimeoutException>(await waiting.WaitAsync(Patience, Cancelled)).Message);
        Assert.Equal(TimeSpan.FromMilliseconds(600), clock.GetElapsedTime(began));
    }

    [Fact]
    public async Task Ends_its_start_once_stopped_as_its_password_is_asked_and_links_at_the_next_start_asked_anew()
    {
        var asked = 0;
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                Password = null,
                PasswordProvider = (_) =>
                {
                    var count = Interlocked.Increment(ref asked);

                    // * the first ask never answers, nor hears its token
                    return count == 1 ? new ValueTask<string>(new TaskCompletionSource<string>().Task) : ValueTask.FromResult($"{Password}-{count}");
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();

        await Until(() =>
        {
            return Volatile.Read(ref asked) == 1;
        });
        await adapter.Stop();
        Assert.Equal("the link of ada stopped as it started", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return starting;
        })).Message);
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return _script.Link(TimeSpan.FromMilliseconds(200));
        });

        var connect = (await LinkUp((adapter, _script))).Connect;

        Assert.Equal($"{Password}-2", Encoding.UTF8.GetString(connect.Password));
        Assert.Equal((2, true), (Volatile.Read(ref asked), adapter.IsLinked));
        await adapter.Stop();
    }

    [Fact]
    public async Task Ends_its_start_at_its_own_cancellation_as_its_password_is_asked()
    {
        var tokens = new ConcurrentQueue<CancellationToken>();
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                Password = null,
                PasswordProvider = (token) =>
                {
                    tokens.Enqueue(token);

                    // it never settles
                    return new ValueTask<string>(new TaskCompletionSource<string>().Task);
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var given = new CancellationTokenSource();
        var starting = adapter.Start(new BrokerStart { CancellationToken = given.Token });

        await Until(() =>
        {
            return tokens.Count == 1;
        });

        var asked = Assert.Single(tokens);

        Assert.False(asked.IsCancellationRequested);
        await given.CancelAsync();
        Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
        {
            return starting;
        }));

        // * its provider's token cancelled with it
        Assert.True(asked.IsCancellationRequested);
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return _script.Link(TimeSpan.FromMilliseconds(200));
        });

        // and a token cancelled already asks nothing
        Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
        {
            return adapter.Start(new BrokerStart { CancellationToken = new CancellationToken(true) });
        }));
        Assert.Single(tokens);
    }

    [Fact]
    public async Task Fails_its_start_when_its_password_provider_throws_its_throw_the_cause()
    {
        var thrown = new InvalidOperationException("the vault is down");

        // * as it is called, or as it answers
        Func<CancellationToken, ValueTask<string>>[] providers =
        [
            (_) =>
            {
                throw thrown;
            },
            (_) =>
            {
                return ValueTask.FromException<string>(thrown);
            },
        ];

        foreach (var provider in providers)
        {
            var adapter = AdapterOf((options) =>
            {
                return options with { Password = null, PasswordProvider = provider };
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var error = Assert.IsType<IOException>(await FailureOf(() =>
            {
                return adapter.Start();
            }));

            Assert.Equal(("the password provider failed", (Exception)thrown), (error.Message, error.InnerException));
            Assert.False(adapter.IsLinked);
        }

        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return _script.Link(TimeSpan.FromMilliseconds(200));
        });
    }

    [Fact]
    public async Task Refuses_a_password_that_is_empty_or_holds_a_NUL_as_built_or_as_answered()
    {
        const string Refusal = "a password is a non-empty string holding no NUL";

        foreach (var password in new[] { "", $"{Password}\0" })
        {
            var built = Assert.Throws<ArgumentException>(() =>
            {
                return new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = password, Uri = _script.Uri });
            });

            Assert.Equal((Refusal, "options"), (built.Message.Split(" (Parameter", 2)[0], built.ParamName));

            var answering = AdapterOf((options) =>
            {
                return options with
                {
                    Password = null,
                    PasswordProvider = (_) =>
                    {
                        return ValueTask.FromResult(password);
                    },
                };
            });
            await using var answeringEnd = AdapterEnd.Of(answering);
            var answered = Assert.IsType<ArgumentException>(await FailureOf(() =>
            {
                return answering.Start();
            }));

            // ! no word names the secret it refuses
            Assert.StartsWith(Refusal, answered.Message, StringComparison.Ordinal);
            Assert.DoesNotContain(Password, answered.Message, StringComparison.Ordinal);
        }

        // * and an answer that is none: none is never taken for no password
        var unanswered = AdapterOf((options) =>
        {
            return options with
            {
                Password = null,
                PasswordProvider = (_) =>
                {
                    return ValueTask.FromResult<string>(null!);
                },
            };
        });
        await using var unansweredEnd = AdapterEnd.Of(unanswered);

        Assert.StartsWith(Refusal, Assert.IsType<ArgumentException>(await FailureOf(() =>
        {
            return unanswered.Start();
        })).Message, StringComparison.Ordinal);
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return _script.Link(TimeSpan.FromMilliseconds(200));
        });
    }

    [Fact]
    public async Task Aborts_its_password_provider_s_signal_once_its_start_ends_linked_or_not()
    {
        var tokens = new ConcurrentQueue<CancellationToken>();
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                Password = null,
                PasswordProvider = (token) =>
                {
                    tokens.Enqueue(token);

                    return ValueTask.FromResult(Password);
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        var link = await _script.Link();

        // * live while its start is under way
        Assert.False(Assert.Single(tokens).IsCancellationRequested);
        await link.Send(ScriptedLink.ConnAck());
        await starting.WaitAsync(Patience, Cancelled);
        await Until(() =>
        {
            return tokens.Single().IsCancellationRequested;
        });
        Assert.Equal((true, true), (tokens.Single().IsCancellationRequested, adapter.IsLinked));
        await adapter.Stop();

        // and a start its CONNACK refuses
        var refusing = adapter.Start();
        var refused = await _script.Link();

        await refused.Send(new MqttConnAckPacket { ReasonCode = MqttConnectReasonCode.BadUserNameOrPassword, MaximumQoS = MqttQualityOfServiceLevel.ExactlyOnce, RetainAvailable = true, SharedSubscriptionAvailable = true });
        Assert.Contains("CONNACK 0x86, Bad User Name or Password", (await FailureOf(() =>
        {
            return refusing;
        })).Message, StringComparison.Ordinal);
        await Until(() =>
        {
            return tokens.Count == 2 && tokens.All((token) =>
            {
                return token.IsCancellationRequested;
            });
        });
        Assert.Equal([true, true], tokens.Select((token) =>
        {
            return token.IsCancellationRequested;
        }));
    }

    [Fact]
    public async Task Refuses_a_password_beside_a_client_certificate_and_both_a_password_and_its_provider()
    {
        var secured = new Uri("mqtts://127.0.0.1:8883");
        var certificate = CertifiedOf(false);
        Func<CancellationToken, ValueTask<string>> provider = (_) =>
        {
            return ValueTask.FromResult(Password);
        };
        MqttBrokerAdapterOptions[] refused =
        [
            new MqttBrokerAdapterOptions { Id = Id, Password = Password, Tls = certificate, Uri = secured },
            new MqttBrokerAdapterOptions { Id = Id, PasswordProvider = provider, Tls = certificate, Uri = secured },
            new MqttBrokerAdapterOptions { Id = Id, Password = Password, PasswordProvider = provider, Uri = secured },

            // * both, and a certificate: the first refusal, in one order on every side
            new MqttBrokerAdapterOptions { Id = Id, Password = Password, PasswordProvider = provider, Tls = certificate, Uri = secured },
        ];

        Assert.Equal(
            [
                "a link authenticates by its client certificate or by a password, not both",
                "a link authenticates by its client certificate or by a password, not both",
                "a link takes a password or a password provider, not both",
                "a link takes a password or a password provider, not both",
            ],
            refused.Select((options) =>
            {
                var refusal = Assert.Throws<ArgumentException>(() =>
                {
                    return new MqttBrokerAdapter(options);
                });

                Assert.Equal("options", refusal.ParamName);

                return refusal.Message.Split(" (Parameter", 2)[0];
            }));

        // neither: its User Name, its id, with no Password
        var bare = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Uri = _script.Uri });
        await using var bareEnd = AdapterEnd.Of(bare);
        var connect = (await LinkUp((bare, _script))).Connect;

        Assert.Equal((Id, (byte[]?)null), (connect.Username, connect.Password));
        await bare.Stop();
    }

    // spec 15.39: built over mqtts, never started, so no broker is needed
    [Fact]
    public async Task Takes_a_password_beside_tls_that_names_authorities_alone()
    {
        Func<CancellationToken, ValueTask<string>> provider = (_) =>
        {
            return ValueTask.FromResult(Password);
        };
        var authorities = new TlsOptions { Authorities = SelfSigned.Value.Pem };

        foreach (var options in new[]
        {
            new MqttBrokerAdapterOptions { Id = Id, Password = Password, Tls = authorities, Uri = new Uri("mqtts://127.0.0.1:8883") },
            new MqttBrokerAdapterOptions { Id = Id, PasswordProvider = provider, Tls = authorities, Uri = new Uri("mqtts://127.0.0.1:8883") },
        })
        {
            var adapter = new MqttBrokerAdapter(options);
            await using var adapterEnd = AdapterEnd.Of(adapter);

            Assert.True(adapter.IsSecure);
        }
    }

    // spec 15.26
    [Fact]
    public async Task Refuses_a_password_or_its_provider_over_mqtt_or_ws_off_the_loopback_after_its_passwords_other_refusals_and_its_hosts()
    {
        const string Clear = "a password crosses off the machine under TLS or over a leg secured elsewhere: link over mqtts or wss, or to a host on the loopback, or say its leg is secured elsewhere";
        var asked = 0;
        Func<CancellationToken, ValueTask<string>> provider = (_) =>
        {
            Interlocked.Increment(ref asked);

            return ValueTask.FromResult(Password);
        };

        static string RefusalOf(MqttBrokerAdapterOptions options)
        {
            var refusal = Assert.Throws<ArgumentException>(() =>
            {
                return new MqttBrokerAdapter(options);
            });

            Assert.DoesNotContain(Password, refusal.Message, StringComparison.Ordinal);

            return refusal.Message.Split(" (Parameter", 2)[0];
        }

        foreach (var uri in new[] { "mqtt://broker.example:1883", "mqtt://10.0.0.1:1883", "ws://broker.example/mqtt", "ws://10.0.0.1/mqtt" })
        {
            Assert.Equal(Clear, RefusalOf(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = new Uri(uri) }));
            Assert.Equal(Clear, RefusalOf(new MqttBrokerAdapterOptions { Id = Id, PasswordProvider = provider, Uri = new Uri(uri) }));
        }

        // under TLS, or to a host on the loopback, judged as a client's URL is (spec 13.4)
        foreach (var uri in new[] { "mqtts://broker.example", "wss://broker.example/mqtt", "mqtt://127.0.0.1", "mqtt://localhost", "mqtt://[::1]" })
        {
            var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = new Uri(uri) });
            await using var adapterEnd = AdapterEnd.Of(adapter);

            Assert.True(adapter.IsSecure);
        }

        // ! in one order on every side: its password's other refusals, then its host's, then its leg's
        Assert.Equal("a link takes a password or a password provider, not both", RefusalOf(new MqttBrokerAdapterOptions { Id = Id, Password = Password, PasswordProvider = provider, Uri = new Uri("mqtt://broker.example") }));
        Assert.Equal("a password is a non-empty string holding no NUL", RefusalOf(new MqttBrokerAdapterOptions { Id = Id, Password = "", Uri = new Uri("mqtt://broker.example") }));
        Assert.Equal("an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host", RefusalOf(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = new Uri("mqtt://foo.123:1883") }));

        // * refused as it is built, before any task exists: no provider was asked, and none can be
        Assert.Equal(0, asked);
    }

    // spec 15.26
    [Fact]
    public async Task Takes_a_password_over_mqtt_or_ws_off_the_loopback_where_its_application_says_its_leg_is_secured_elsewhere_its_leg_still_in_the_clear()
    {
        var asked = 0;
        Func<CancellationToken, ValueTask<string>> provider = (_) =>
        {
            Interlocked.Increment(ref asked);

            return ValueTask.FromResult(Password);
        };

        foreach (var uri in new[] { "mqtt://broker.example", "ws://10.0.0.1/mqtt" })
        {
            foreach (var options in new[]
            {
                new MqttBrokerAdapterOptions { Id = Id, Password = Password, SecuredElsewhere = true, Uri = new Uri(uri) },
                new MqttBrokerAdapterOptions { Id = Id, PasswordProvider = provider, SecuredElsewhere = true, Uri = new Uri(uri) },
            })
            {
                var adapter = new MqttBrokerAdapter(options);
                await using var adapterEnd = AdapterEnd.Of(adapter);

                // ! its word adds no TLS: its leg stays in the clear, as its URL says
                Assert.False(adapter.IsSecure);
            }
        }

        // false is unsaid: its password is refused
        Assert.Equal(
            "a password crosses off the machine under TLS or over a leg secured elsewhere: link over mqtts or wss, or to a host on the loopback, or say its leg is secured elsewhere",
            Assert.Throws<ArgumentException>(() =>
            {
                return new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, SecuredElsewhere = false, Uri = new Uri("mqtt://broker.example") });
            }).Message.Split(" (Parameter", 2)[0]);

        // and it never refuses a password under TLS
        var secured = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, SecuredElsewhere = false, Uri = new Uri("mqtts://broker.example") });
        await using var securedEnd = AdapterEnd.Of(secured);

        Assert.True(secured.IsSecure);
        Assert.Equal(0, asked);
    }

    // spec 15.26
    [Fact]
    public async Task Refuses_a_URL_that_holds_user_information_before_its_scheme_naming_nothing_of_it()
    {
        const string Secret = "probe-secret-7f3a";
        var backslash = (char)92;
        var tab = (char)9;
        var space = (char)0x20;
        var noBreak = (char)0xA0;
        var byteOrderMark = (char)0xFEFF;

        // * what .NET's Uri makes of each: an absolute URI, a relative one whose text is the URL whole,
        // or a UriFormatException before any adapter exists
        (string Url, char? Holds, UriKind? Kind)[] cases =
        [
            ($"mqtt://user:{Secret}@broker.example:1883", null, UriKind.Absolute),
            ("mqtt://user@broker.example", null, UriKind.Absolute),
            ("mqtt://@broker.example:1883", null, UriKind.Absolute),
            ($"mqtt://:{Secret}@broker.example", null, UriKind.Absolute),
            ($"mqtt://user:{Secret}@127.0.0.1:1883", null, UriKind.Absolute),
            ($"mqtt://user:{Secret}@[::1]junk:1884", null, UriKind.Absolute),
            ($"ws://user:{Secret}@broker.example/mqtt", null, UriKind.Absolute),
            ($"ws:{backslash}{backslash}user:{Secret}@broker.example/mqtt", backslash, UriKind.Absolute),
            ($"MQTT://user:{Secret}@broker.example", null, UriKind.Absolute),
            ($"http://user:{Secret}@broker.example", null, UriKind.Absolute),
            ($"mqtt:user:{Secret}@broker.example", null, UriKind.Absolute),
            ($"mqtt:/{tab}/user:{Secret}@broker.example", tab, UriKind.Absolute),
            ($"ws:user:{Secret}@broker.example/mqtt", null, UriKind.Relative),
            ("//user@broker.example:1883", null, UriKind.Relative),
            ($"{space}//user@broker.example:1883", space, UriKind.Relative),
            ($"{noBreak}//user@broker.example:1883", noBreak, UriKind.Relative),
            ($"{byteOrderMark}//user@broker.example:1883", byteOrderMark, UriKind.Relative),
            ($"a/b://user:{Secret}@broker.example", null, UriKind.Relative),
            ($"mqtt://user:{Secret}@broker example:1883", space, null),
            ($"mqtt://user:{Secret}{backslash}@broker.example", backslash, null),
        ];

        foreach (var (url, holds, kind) in cases)
        {
            if (holds is { } point)
            {
                Assert.Contains(point, url);
            }

            if (!Uri.TryCreate(url, UriKind.RelativeOrAbsolute, out var uri))
            {
                Assert.Null(kind);
                Assert.DoesNotContain(Secret, Assert.Throws<UriFormatException>(() =>
                {
                    return new Uri(url);
                }).Message, StringComparison.Ordinal);

                continue;
            }

            Assert.Equal(kind, uri.IsAbsoluteUri ? UriKind.Absolute : UriKind.Relative);

            var refusal = Assert.Throws<ArgumentException>(() =>
            {
                return new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Uri = uri });
            });

            Assert.Equal("options", refusal.ParamName);
            Assert.Equal("a broker's URL holds no user information: its id is its user, and its password its own", refusal.Message.Split(" (Parameter", 2)[0]);
            Assert.DoesNotContain(Secret, refusal.Message, StringComparison.Ordinal);
            Assert.DoesNotContain(url, refusal.Message, StringComparison.Ordinal);
        }

        // an '@' in its query is none of its user information
        var queried = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Uri = new Uri("ws://127.0.0.1:9001/mqtt?x=a@b") });
        await using var queriedEnd = AdapterEnd.Of(queried);

        Assert.True(queried.IsSecure);
    }

    [Fact]
    public void Prints_no_password_nor_its_provider()
    {
        var given = new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = new Uri("mqtt://127.0.0.1:1883") };
        var asked = given with
        {
            Password = null,
            PasswordProvider = (_) =>
            {
                return ValueTask.FromResult(Password);
            },
        };

        Assert.DoesNotContain(Password, given.ToString(), StringComparison.Ordinal);
        Assert.StartsWith("MqttBrokerAdapterOptions { Uri = mqtt://127.0.0.1:1883/, Id = ada, Password = set, PasswordProvider = none, SecuredElsewhere = False, Tls = , ", given.ToString(), StringComparison.Ordinal);
        Assert.Contains("Password = none, PasswordProvider = set", asked.ToString(), StringComparison.Ordinal);
        Assert.EndsWith("Delivery = AtLeastOnce, Groups = True }", asked.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public void Is_secure_over_mqtts_and_wss_and_over_mqtt_and_ws_to_the_loopback_alone()
    {
        static bool IsSecure(string uri)
        {
            return new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Uri = new Uri(uri) }).IsSecure;
        }

        string[] uris =
        [
            "mqtts://broker.example:8883",
            "wss://broker.example/mqtt",
            "mqtt://127.0.0.1:1883",
            "ws://localhost:9001/mqtt",
            "mqtt://[::1]:1883",
            "mqtt://LOCALHOST:1883",
            "mqtt://127.1:1883",
            "mqtt://broker.example:1883",
            "ws://broker.example/mqtt",
        ];

        Assert.Equal([true, true, true, true, true, true, true, false, false], uris.Select(IsSecure));

        // ! .NET's Uri, which the options take, refuses a percent-escaped host as it parses it, so
        // none reaches the adapter to be read decoded (docs/support.md)
        Assert.Throws<UriFormatException>(() =>
        {
            return new Uri("ws://local%68ost:9001/mqtt");
        });

        // what is none of its four is refused as it is built, and so is an IPv6 address followed by
        // anything but its port (RFC 3986 §3.2.2), and an id that is none
        string[] refusedUris = ["http://broker.example", "mqtt://[::1]junk:1884", "mqtt://[::1]junk", "ws://[::1]junk/mqtt", "mqtt://user@[::1]junk:1884"];
        var refusedOptions = refusedUris.Select((uri) =>
        {
            return new MqttBrokerAdapterOptions { Id = Id, Uri = new Uri(uri) };
        }).Append(new MqttBrokerAdapterOptions { Id = "", Uri = new Uri("mqtt://127.0.0.1") });

        foreach (var refused in refusedOptions)
        {
            Assert.Throws<ArgumentException>(() =>
            {
                return new MqttBrokerAdapter(refused);
            });
        }
    }

    // [MQTT-6.0.0-2] lets a WebSocket message hold several packets: each held to its Maximum Packet
    // Size alone, on every side
    [Fact]
    public async Task Reads_a_WebSocket_message_of_two_packets_past_its_Maximum_Packet_Size_together_each_within_it()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);

        listener.Start();

        var adapter = WebSocketAdapterOf(listener, (options) =>
        {
            return options with { MaximumPacketSize = 1_024 };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        using var upgraded = await UpgradedOf(listener);
        var publish = EncodedOf(new MqttPublishPacket { Topic = $"bead/i/{Id}", PayloadSegment = new byte[680], QualityOfServiceLevel = MqttQualityOfServiceLevel.AtMostOnce });

        // its CONNECT, then its CONNACK; then one message of two PUBLISHes of 700 bytes or so each
        await ConnectReadOf(upgraded.Broker);
        await upgraded.Broker.SendAsync(EncodedOf(ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
        await starting.WaitAsync(Patience, Cancelled);
        Assert.True(publish.Length < 1_024 && publish.Length * 2 > 1_024 + 14, $"{publish.Length} bytes a packet");
        await upgraded.Broker.SendAsync((byte[])[.. publish, .. publish], System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
        await Until(() =>
        {
            return messages.Count == 2;
        });

        Assert.Equal((2, 0), (messages.Count, downs.Count));
        Assert.True(adapter.IsLinked, "its link kept");
    }

    [Fact]
    public async Task Reads_a_packet_across_two_WebSocket_messages_whole_spec_15_25()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);

        listener.Start();

        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        using var upgraded = await UpgradedOf(listener);
        var connAck = EncodedOf(ScriptedLink.ConnAck());

        // its CONNECT, then its CONNACK as two binary messages, its fixed header the first
        await ConnectReadOf(upgraded.Broker);
        await upgraded.Broker.SendAsync(connAck[..2], System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
        await upgraded.Broker.SendAsync(connAck[2..], System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
        await starting.WaitAsync(Patience, Cancelled);

        Assert.True(adapter.IsLinked, "its link up");
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Offers_no_extension_in_its_WebSocket_s_upgrade_to_its_broker_permessage_deflate_among_them()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);

        listener.Start();

        var adapter = WebSocketAdapterOf(listener);
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        using var upgraded = await UpgradedOf(listener);

        await ConnectReadOf(upgraded.Broker);
        await upgraded.Broker.SendAsync(EncodedOf(ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
        await starting.WaitAsync(Patience, Cancelled);

        // * no Sec-WebSocket-Extensions line in its upgrade (RFC 6455 §9.1), its broker's answer then
        // naming none it could hold it to
        Assert.DoesNotContain(upgraded.Head.Split("\r\n"), (line) =>
        {
            return line.StartsWith("Sec-WebSocket-Extensions:", StringComparison.OrdinalIgnoreCase);
        });
        Assert.True(adapter.IsLinked, "its link up");
    }

    // ClientWebSocket hands a message's first fragment on before its message ends, and MQTTnet reads
    // it as a stream: a packet past its Maximum Packet Size is judged at its Remaining Length, its
    // message's last fragment never awaited; a row of docs/support.md
    [Fact]
    public async Task Loses_its_link_on_the_first_fragment_of_a_WebSocket_message_holding_a_packet_past_its_Maximum_Packet_Size_read_at_its_Remaining_Length()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);

        listener.Start();

        var adapter = WebSocketAdapterOf(listener, (options) =>
        {
            return options with { MaximumPacketSize = 1_024 };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        using var upgraded = await UpgradedOf(listener);

        await ConnectReadOf(upgraded.Broker);
        await upgraded.Broker.SendAsync(EncodedOf(ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
        await starting.WaitAsync(Patience, Cancelled);

        // * a PUBLISH's fixed header announcing 2,000 bytes, then its topic's length: the first
        // fragment of a message never ended
        await upgraded.Broker.SendAsync(new byte[] { 0x30, 0xD0, 0x0F, 0x00, 0x09 }, System.Net.WebSockets.WebSocketMessageType.Binary, false, Cancelled);
        await Until(() =>
        {
            return !downs.IsEmpty;
        });

        Assert.Equal([new BrokerDown()], downs);
        Assert.Empty(messages);
        Assert.False(adapter.IsLinked, "its link lost");

        // no DISCONNECT: what its broker reads to its socket's end is no binary message, its client
        // disposed as MQTTnet's own close may still go
        var heard = new List<System.Net.WebSockets.WebSocketMessageType>();
        var received = new byte[4_096];
        var isOpen = true;

        while (isOpen)
        {
            try
            {
                var read = await upgraded.Broker.ReceiveAsync(received, Cancelled).WaitAsync(Patience, Cancelled);

                heard.Add(read.MessageType);
                isOpen = read.MessageType != System.Net.WebSockets.WebSocketMessageType.Close;
            }
            catch (System.Net.WebSockets.WebSocketException)
            {
                isOpen = false;
            }
        }

        Assert.DoesNotContain(System.Net.WebSockets.WebSocketMessageType.Binary, heard);
    }

    [Fact(Skip = MqttFixture.Reason, SkipUnless = nameof(IsMqtt))]
    public async Task Carries_a_link_over_a_WebSocket_of_subprotocol_mqtt_spec_15_25()
    {
        var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = FixtureUser, Password = MqttFixture.Password, Uri = MqttFixture.WebSocketUrl });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        string[] inbox = ["bead", "i", FixtureUser];
        var kinds = new ConcurrentQueue<string>();

        adapter.Message += (message) =>
        {
            var read = BrokerParcels.Read(message.Payload);

            kinds.Enqueue(read.Parcel is { } parcel ? BrokerParcels.KindNamed(parcel.Kind) : read.Why ?? "nothing");
            message.Settle();
        };
        await adapter.Start();

        try
        {
            await adapter.Subscribe(inbox);

            var parcel = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Reset, Opener = 0x0102030405060708, Acceptor = 0x0807060504030201 });

            Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Topic = inbox, Payload = parcel, ExpiresAfter = TimeSpan.FromSeconds(5) }).WaitAsync(Patience, Cancelled));

            // * its PUBACK gone: a count read in its settle's own turn differs by side (docs/support.md)
            await Until(() =>
            {
                return !kinds.IsEmpty && adapter.Unsettled == 0;
            });
            Assert.Equal([BrokerParcels.KindNamed(BrokerParcelKinds.Reset)], kinds);
            Assert.Equal(0, adapter.Unsettled);

            // an inbox no one reads is the broker's 0x10
            Assert.Equal(BrokerPublished.NoSubscriber, await adapter.Publish(new BrokerPublication { Topic = ["bead", "i", "nobody"], Payload = parcel }).WaitAsync(Patience, Cancelled));
        }
        finally
        {
            await adapter.Stop();
        }
    }

    [Fact(Skip = MqttFixture.Reason, SkipUnless = nameof(IsMqtt))]
    public async Task Sends_each_WebSocket_message_to_its_broker_as_one_binary_frame_a_burst_past_64_KiB_among_them_spec_15_25()
    {
        await using var relay = FrameRelay.Start(MqttFixture.WebSocketUrl);
        var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = FixtureUser, Password = MqttFixture.Password, Uri = relay.Uri });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        string[] inbox = ["bead", "i", FixtureUser];
        var heard = new ConcurrentQueue<byte[]>();

        adapter.Message += (message) =>
        {
            heard.Enqueue(message.Payload.ToArray());
            message.Settle();
        };
        await adapter.Start();

        try
        {
            await adapter.Subscribe(inbox);

            // * each the largest its broker takes, together past 64 KiB, all asked at once
            var size = (int)adapter.MaximumPayloadBytes(inbox);
            var payloads = Enumerable.Range(0, (196_608 + size - 1) / size).Select((index) =>
            {
                return Enumerable.Repeat((byte)index, size).ToArray();
            }).ToArray();
            var published = await Task.WhenAll(payloads.Select((payload) =>
            {
                return adapter.Publish(new BrokerPublication { Topic = inbox, Payload = payload });
            })).WaitAsync(Patience, Cancelled);

            Assert.All(published, (outcome) =>
            {
                Assert.Equal(BrokerPublished.Taken, outcome);
            });
            await Until(() =>
            {
                return heard.Count == payloads.Length;
            });
            Assert.Equal(payloads, heard);
            Assert.True(adapter.IsLinked);

            // * what its client sent, each message one frame: none ends no message, none continues one
            Assert.True(relay.Frames.Count > payloads.Length);
            Assert.Empty(FrameRelay.UnwholeOf(relay.Frames));
        }
        finally
        {
            await adapter.Stop();
        }
    }

    [Fact(Skip = MqttFixture.Reason, SkipUnless = nameof(IsMqtt))]
    public async Task Lets_one_member_of_a_group_go_at_its_stop_a_name_the_others_serve_still_taken_and_finds_no_subscriber_for_its_inbox_once_it_stopped_nor_for_the_name_once_the_last_did_spec_15_21_15_26()
    {
        var adapters = GroupUsers.Select((id) =>
        {
            return new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = id, Password = MqttFixture.Password, Uri = MqttFixture.Url });
        }).ToList();
        var (leaving, staying, caller) = (adapters[0], adapters[1], adapters[2]);
        string[] name = ["bead", "s", string.Create(CultureInfo.InvariantCulture, $"stopping-{TimeProvider.System.GetTimestamp()}")];
        byte[] payload = [1];
        var heard = new ConcurrentQueue<int>();

        leaving.Message += (message) =>
        {
            message.Settle();
        };
        staying.Message += (message) =>
        {
            heard.Enqueue(message.Payload.Span[0]);
            message.Settle();
        };

        try
        {
            await Task.WhenAll(staying.Start(), caller.Start()).WaitAsync(Patience, Cancelled);
            await staying.Subscribe(name, new BrokerSubscription { Group = "stopping" }).WaitAsync(Patience, Cancelled);

            // * at once after each stop, as the race the stop closes was
            for (var round = 0; round < 5; round++)
            {
                await leaving.Start().WaitAsync(Patience, Cancelled);
                await leaving.Subscribe(["bead", "i", leaving.Id]).WaitAsync(Patience, Cancelled);
                await leaving.Subscribe(name, new BrokerSubscription { Group = "stopping" }).WaitAsync(Patience, Cancelled);
                await leaving.Stop().WaitAsync(Patience, Cancelled);
                Assert.Equal(BrokerPublished.NoSubscriber, await caller.Publish(new BrokerPublication { Topic = ["bead", "i", leaving.Id], Payload = payload }).WaitAsync(Patience, Cancelled));
                Assert.Equal(BrokerPublished.Taken, await caller.Publish(new BrokerPublication { Topic = name, Payload = (byte[])[(byte)round] }).WaitAsync(Patience, Cancelled));
            }

            // * each taken by the member that stays
            await Until(() =>
            {
                return heard.Count == 5;
            });
            Assert.Equal([0, 1, 2, 3, 4], heard);
            await staying.Stop().WaitAsync(Patience, Cancelled);
            Assert.Equal(BrokerPublished.NoSubscriber, await caller.Publish(new BrokerPublication { Topic = name, Payload = payload }).WaitAsync(Patience, Cancelled));
        }
        finally
        {
            foreach (var adapter in adapters)
            {
                await adapter.Stop();
            }
        }
    }

    [Fact(Skip = MqttFixture.Reason, SkipUnless = nameof(IsMqtt))]
    public async Task A_group_member_s_stop_answers_each_OPEN_that_comes_during_it_by_another_member_or_refuses_it_503_none_lost_spec_15_21()
    {
        // * the stopping member a round trip of 300 ms away, as the window its stop closes was
        await using var relay = Bead.Tests.LinkRelay.To(MqttFixture.Url, TimeSpan.FromMilliseconds(150));
        var participants = GroupUsers.Select((id, index) =>
        {
            return new BrokerParticipant(new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = id, Password = MqttFixture.Password, Uri = index == 0 ? relay.Uri : MqttFixture.Url }));
        }).ToList();
        var (stopping, twin, calling) = (participants[0], participants[1], participants[2]);
        var name = string.Create(CultureInfo.InvariantCulture, $"stopping-{TimeProvider.System.GetTimestamp()}");
        var outcomes = new ConcurrentQueue<string>();

        // each connect's outcome: opened by a member, refused 503 by the stopping one, or lost
        async Task ConnectOnce()
        {
            await using var client = calling.Client();

            try
            {
                await client.Connect(new BrokerTransportClientConnectOptions { Server = name, Timeout = TimeSpan.FromSeconds(3), CancellationToken = Cancelled });
                outcomes.Enqueue("opened");
                await client.CloseConnection();
            }
            catch (Exception reason) when (reason is ConnectException or TimeoutException)
            {
                outcomes.Enqueue(reason.Message.Contains("503 busy", StringComparison.Ordinal) ? "refused 503" : $"lost: {reason.Message}");
            }
        }

        try
        {
            await stopping.Server(new BrokerTransportServerOptions { Names = [name], IsInGroup = true }).Start().WaitAsync(Patience, Cancelled);
            await twin.Server(new BrokerTransportServerOptions { Names = [name], IsInGroup = true }).Start().WaitAsync(Patience, Cancelled);
            await calling.Start().WaitAsync(Patience, Cancelled);

            for (var round = 0; round < 2; round++)
            {
                var connects = new List<Task>();
                var stopped = stopping.Stop();

                // * a connect at once, then every 20 ms through its stop and a round trip past it
                while (!stopped.IsCompleted)
                {
                    connects.Add(ConnectOnce());
                    await Task.Delay(20, Cancelled);
                }

                for (var after = 0; after < 15; after++)
                {
                    connects.Add(ConnectOnce());
                    await Task.Delay(20, Cancelled);
                }

                await stopped.WaitAsync(Patience, Cancelled);
                await Task.WhenAll(connects).WaitAsync(TimeSpan.FromSeconds(15), Cancelled);
                await stopping.Start().WaitAsync(Patience, Cancelled);
            }
        }
        finally
        {
            foreach (var participant in new[] { calling, twin, stopping })
            {
                await participant.DisposeAsync();
            }
        }

        // * each answered: by another member, or refused 503 by the stopping one, none waiting out
        // its connect
        Assert.DoesNotContain(outcomes, (outcome) =>
        {
            return outcome.StartsWith("lost", StringComparison.Ordinal);
        });
        Assert.True(outcomes.Count > 20, $"each connect made: {outcomes.Count}");
    }

    /// <summary>Whether a broker is given, or asked for: the fixture's tests run, and fail where none is.</summary>
    public static bool IsMqtt
    {
        get
        {
            return MqttFixture.IsGiven;
        }
    }

    // ── Its stop's drain, its dispose, and a participant's stop in place over it ─────────────────

    // a CONNACK that holds its publications to a Receive Maximum
    private static MqttConnAckPacket ConnAckOf(ushort receiveMaximum)
    {
        var answer = ScriptedLink.ConnAck();

        answer.ReceiveMaximum = receiveMaximum;

        return answer;
    }

    // the participant's link, its server's start serving interop: its CONNACK the one given, its
    // inbox's SUBSCRIBE and its name's granted
    private async Task<ScriptedLink> ServedUp((BrokerTransportServer Server, MqttConnAckPacket ConnAck) serving)
    {
        var starting = serving.Server.Start();
        var link = await _script.Link();

        await link.Send(serving.ConnAck);
        await SubAckOf((link, 1));
        await SubAckOf((link, 1));
        await starting.WaitAsync(Patience, Cancelled);

        return link;
    }

    // an OPEN of bob's to interop for each opener given, each ACCEPT its participant answers
    // acknowledged: a connection half-open of each
    private static async Task HalfOpened((ScriptedLink Link, ushort Openers) opened)
    {
        for (ushort opener = 1; opener <= opened.Openers; opener++)
        {
            var open = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = opener, Sequence = 1, Id = "bob", Incarnation = 0xB0B, Bound = 65_536 });

            await opened.Link.Send(PublishOf(("bead/s/interop", open, opener)));

            var accept = await opened.Link.Next<MqttPublishPacket>();

            Assert.Equal("bead/i/bob", accept.Topic);
            await PubAckOf((opened.Link, accept.PacketIdentifier, 0));
        }
    }

    private static BrokerParcel ParcelOf(MqttPublishPacket publish)
    {
        return BrokerParcels.Read(publish.Payload.ToArray()).Parcel!;
    }

    // spec 15.24
    [Fact]
    public async Task Sends_what_waits_on_its_broker_s_Receive_Maximum_before_its_stop_s_DISCONNECT_within_its_connectTimeout_and_fails_what_has_not_gone_by_then()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, _script), (ConnAckOf(1), null));
        var publishing = Enumerable.Range(1, 3).Select((index) =>
        {
            return adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[(byte)index] });
        }).ToList();
        var first = await link.Next<MqttPublishPacket>();
        var stopping = adapter.Stop();

        // * its stop waits for what it was handed, each PUBACK given late, then its DISCONNECT
        await Task.Delay(100, Cancelled);
        Assert.False(stopping.IsCompleted);
        await PubAckOf((link, first.PacketIdentifier, 0));

        foreach (var _ in new[] { 2, 3 })
        {
            var next = await link.Next<MqttPublishPacket>();

            await Task.Delay(50, Cancelled);
            await PubAckOf((link, next.PacketIdentifier, 0));
        }

        var disconnect = await link.Next<MqttDisconnectPacket>();

        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, disconnect.ReasonCode);
        Assert.Equal(Enumerable.Repeat(BrokerPublished.Taken, 3), await Task.WhenAll(publishing).WaitAsync(Patience, Cancelled));
        Assert.Equal([1, 2, 3], link.PacketsOf<MqttPublishPacket>().Select((publish) =>
        {
            return (int)publish.Payload.FirstSpan[0];
        }));

        // * past its connectTimeout, what has not gone fails, and its DISCONNECT goes all the same
        var bounded = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(300) };
        });
        await using var boundedEnd = AdapterEnd.Of(bounded);
        var held = await LinkUp((bounded, _script), (ConnAckOf(1), null));
        var unanswered = bounded.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[4] });
        var waiting = bounded.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[5] });

        await held.Next<MqttPublishPacket>();
        await bounded.Stop().WaitAsync(Patience, Cancelled);

        foreach (var pending in new[] { unanswered, waiting })
        {
            Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(await FailureOf(() =>
            {
                return pending;
            })).Message);
        }

        Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, (await held.Next<MqttDisconnectPacket>()).ReasonCode);
        Assert.Single(held.PacketsOf<MqttPublishPacket>());
    }

    [Fact]
    public async Task Lets_go_at_its_stop_of_each_subscription_its_link_holds_once_what_it_was_handed_went_one_UNSUBSCRIBE_per_filter_sent_at_once_and_their_UNSUBACKs_of_0x00_or_0x11_awaited_together_then_sends_its_DISCONNECT_of_0x00_spec_15_24_15_26()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var link = await LinkUp((adapter, _script));

        // * its inbox, a name of its group and a peer's departure
        foreach (var (topic, group) in new (string[] Topic, string? Group)[] { (Inbox, null), (Name, "interop"), (["bead", "d", "bob"], null) })
        {
            var subscribing = adapter.Subscribe(topic, group is null ? null : new BrokerSubscription { Group = group });

            await SubAckOf((link, 1));
            await subscribing.WaitAsync(Patience, Cancelled);
        }

        _script.IsHoldingUnsubscribes = true;

        var publishing = adapter.Publish(new BrokerPublication { Topic = ["bead", "i", "bob"], Payload = (byte[])[1] });
        var publish = await link.Next<MqttPublishPacket>();
        var stopping = adapter.Stop();

        // none while what it was handed awaits its PUBACK
        await Task.Delay(100, Cancelled);
        Assert.Empty(link.PacketsOf<MqttUnsubscribePacket>());
        await PubAckOf((link, publish.PacketIdentifier, 0));
        Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));

        // * each read before any UNSUBACK is sent: all of them at once, one filter each
        List<MqttUnsubscribePacket> unsubscribes = [await link.Next<MqttUnsubscribePacket>(), await link.Next<MqttUnsubscribePacket>(), await link.Next<MqttUnsubscribePacket>()];

        Assert.Equal(["$share/interop/bead/s/interop", "bead/d/bob", "bead/i/ada"], unsubscribes.Select((unsubscribe) =>
        {
            return Assert.Single(unsubscribe.TopicFilters);
        }).Order(StringComparer.Ordinal));

        // * 0x11, none held, lets one go as 0x00 does
        for (var index = 0; index < unsubscribes.Count; index++)
        {
            await Task.Delay(50, Cancelled);
            Assert.Empty(link.PacketsOf<MqttDisconnectPacket>());
            await link.Send(new MqttUnsubAckPacket
            {
                PacketIdentifier = unsubscribes[index].PacketIdentifier,
                ReasonCodes = [index == 1 ? MqttUnsubscribeReasonCode.NoSubscriptionExisted : MqttUnsubscribeReasonCode.Success],
            });
        }

        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, (await link.Next<MqttDisconnectPacket>()).ReasonCode);
        Assert.Equal(
            [
                typeof(MqttConnectPacket),
                typeof(MqttSubscribePacket),
                typeof(MqttSubscribePacket),
                typeof(MqttSubscribePacket),
                typeof(MqttPublishPacket),
                typeof(MqttUnsubscribePacket),
                typeof(MqttUnsubscribePacket),
                typeof(MqttUnsubscribePacket),
                typeof(MqttDisconnectPacket),
            ],
            link.Packets.Select((packet) =>
            {
                return packet.GetType();
            }));
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Sends_its_stop_s_DISCONNECT_of_0x00_all_the_same_where_an_UNSUBACK_refuses_or_none_comes_what_it_was_handed_and_its_UNSUBACKs_awaited_within_one_connectTimeout_of_its_call_spec_15_26_15_30()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(1_000), Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var link = await LinkUp((adapter, _script));

        foreach (var topic in new[] { Inbox, ["bead", "d", "bob"] })
        {
            var subscribing = adapter.Subscribe(topic);

            await SubAckOf((link, 1));
            await subscribing.WaitAsync(Patience, Cancelled);
        }

        _script.IsHoldingUnsubscribes = true;

        var publishing = adapter.Publish(new BrokerPublication { Topic = ["bead", "i", "bob"], Payload = (byte[])[1] });
        var publish = await link.Next<MqttPublishPacket>();
        var began = clock.GetTimestamp();
        var stopping = adapter.Stop();

        // * most of its connectTimeout spent on what it was handed
        Assert.Contains(TimeSpan.FromMilliseconds(1_000), await clock.UntilArmed(TimeSpan.FromMilliseconds(1_000), Patience));
        await clock.Advance(TimeSpan.FromMilliseconds(700));
        Assert.False(stopping.IsCompleted);
        Assert.Empty(link.PacketsOf<MqttUnsubscribePacket>());
        await PubAckOf((link, publish.PacketIdentifier, 0));
        Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));

        var refused = await link.Next<MqttUnsubscribePacket>();

        // the second's UNSUBACK withheld
        await link.Next<MqttUnsubscribePacket>();
        await link.Send(new MqttUnsubAckPacket { PacketIdentifier = refused.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.UnspecifiedError] });

        // * its PUBACK proves the receive loop read the refused UNSUBACK before its bound fires
        adapter.Message += (message) =>
        {
            message.Settle();
        };
        await link.Send(PublishOf((Assert.Single(refused.TopicFilters), [2], 11)));
        Assert.Equal((ushort)11, (await link.Next<MqttPubAckPacket>(Patience)).PacketIdentifier);
        await clock.Advance(TimeSpan.FromMilliseconds(299));
        Assert.False(stopping.IsCompleted);
        Assert.Empty(link.PacketsOf<MqttDisconnectPacket>());
        await clock.Advance(TimeSpan.FromMilliseconds(1));
        await stopping.WaitAsync(Patience, Cancelled);

        Assert.Equal(TimeSpan.FromMilliseconds(1_000), clock.GetElapsedTime(began));

        // * its DISCONNECT, no will
        Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, (await link.Next<MqttDisconnectPacket>()).ReasonCode);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Lets_each_filter_go_at_its_stop_in_an_UNSUBSCRIBE_of_its_own_none_past_its_CONNACK_s_Maximum_Packet_Size_spec_15_26_15_27()
    {
        const uint MaximumPacketSize = 64;

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var answer = ScriptedLink.ConnAck();

        answer.MaximumPacketSize = MaximumPacketSize;

        var link = await LinkUp((adapter, _script), (answer, null));
        var departures = Departed.Select((peer) =>
        {
            return new[] { "bead", "d", $"{peer}-{new string('x', 30)}" };
        }).ToList();

        foreach (var topic in departures)
        {
            var subscribing = adapter.Subscribe(topic);

            await SubAckOf((link, 1));
            await subscribing.WaitAsync(Patience, Cancelled);
        }

        await adapter.Stop();

        var unsubscribes = link.PacketsOf<MqttUnsubscribePacket>();
        var filters = LetGoOf(link);

        Assert.Equal(departures.Select((topic) =>
        {
            return string.Join('/', topic);
        }).Order(StringComparer.Ordinal), filters.Order(StringComparer.Ordinal));

        // * one filter each, none past it
        Assert.Equal([1, 1, 1, 1, 1], unsubscribes.Select((unsubscribe) =>
        {
            return unsubscribe.TopicFilters.Count;
        }));
        Assert.All(unsubscribes, (unsubscribe) =>
        {
            Assert.True(BytesOf(unsubscribe) <= MaximumPacketSize, $"an UNSUBSCRIBE of {BytesOf(unsubscribe)} bytes");
        });

        // * one packet of them all would pass it, which its broker ends the link for, its will sent
        Assert.True(BytesOf(new MqttUnsubscribePacket { PacketIdentifier = 1, TopicFilters = filters }) > MaximumPacketSize);
    }

    [Fact]
    public async Task Tells_its_MQTT_link_lost_before_it_fails_a_pending_subscription_and_publication_spec_15_24()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, _script));

        var subscribing = adapter.Subscribe(Name);
        await link.Next<MqttSubscribePacket>();
        var publishing = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[1] });
        await link.Next<MqttPublishPacket>();

        var down = new TaskCompletionSource<bool[]>(TaskCreationOptions.RunContinuationsAsynchronously);
        adapter.Down += (_) =>
        {
            down.TrySetResult([subscribing.IsCompleted, publishing.IsCompleted]);
        };

        link.Cut();
        var failures = await Task.WhenAll(
            FailureOf(() => { return subscribing; }),
            FailureOf(() => { return publishing; })).WaitAsync(Patience, Cancelled);
        foreach (var failure in failures)
        {
            Assert.Contains("the link of ada was lost", failure.Message, StringComparison.Ordinal);
        }

        var settledAtDown = await down.Task.WaitAsync(Patience, Cancelled);
        Assert.DoesNotContain(true, settledAtDown);
    }

    [Fact]
    public async Task Tells_its_MQTT_link_lost_while_stopping_before_pending_operations_fail_and_the_stop_settles_spec_15_24()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, _script));

        var subscribing = adapter.Subscribe(Name);
        await link.Next<MqttSubscribePacket>();
        var publishing = adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = (byte[])[1] });
        await link.Next<MqttPublishPacket>();

        var stopping = adapter.Stop();
        var down = new TaskCompletionSource<bool[]>(TaskCreationOptions.RunContinuationsAsynchronously);
        adapter.Down += (_) =>
        {
            down.TrySetResult([subscribing.IsCompleted, publishing.IsCompleted, stopping.IsCompleted]);
        };

        link.Cut();
        var settledAtDown = await down.Task.WaitAsync(Patience, Cancelled);
        Assert.DoesNotContain(true, settledAtDown);

        await stopping.WaitAsync(Patience, Cancelled);
        Assert.True(subscribing.IsFaulted);
        Assert.True(publishing.IsFaulted);

        var failures = await Task.WhenAll(
            FailureOf(() => { return subscribing; }),
            FailureOf(() => { return publishing; })).WaitAsync(Patience, Cancelled);

        foreach (var failure in failures)
        {
            Assert.Matches("went down|was lost", failure.Message);
        }
    }

    // a context that keeps what it is posted until it is pumped, a user interface thread that is blocked say
    private sealed class BlockedContext : SynchronizationContext
    {
        private readonly ConcurrentQueue<(SendOrPostCallback Callback, object? State)> _posted = new();

        public override void Post(SendOrPostCallback callback, object? state)
        {
            _posted.Enqueue((callback, state));
        }

        public T Run<T>(Func<T> asked)
        {
            var previous = Current;

            SetSynchronizationContext(this);

            try
            {
                return asked();
            }
            finally
            {
                SetSynchronizationContext(previous);
            }
        }
    }

    /// <summary>Settles its MQTT stop though the context its publication and that stop were asked under runs nothing, each publication told what became of it.</summary>
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Settles_its_MQTT_stop_though_the_context_its_calls_were_asked_under_runs_nothing_each_publication_told_what_became_of_it_spec_15_24_15_26(bool isStopAskedUnderIt)
    {
        // * its bound far off, so that no wait of its stop ends by it
        await using var own = await LinkedTo((options) => { return options with { ConnectTimeout = TimeSpan.FromSeconds(30) }; });
        var context = new BlockedContext();
        var taken = context.Run(() => { return own.Adapter.Publish(PublicationOf((0, 16))); });
        var publish = await own.Link.Next<MqttPublishPacket>();
        var lost = context.Run(() => { return own.Adapter.Publish(PublicationOf((1, 16))); });

        await own.Link.Next<MqttPublishPacket>();

        var stopping = isStopAskedUnderIt ? context.Run(own.Adapter.Stop) : own.Adapter.Stop();

        // * its broker took the first, and its link ends behind that word
        await own.Link.Write([0x40, 0x02, .. IdentifierOf(publish.PacketIdentifier)]);
        own.Link.EndWriting();
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Equal(new BrokerDown(), Assert.Single(own.Downs));
        Assert.Equal(BrokerPublished.Taken, await taken.WaitAsync(Patience, Cancelled));
        Assert.Matches("^the link of ada (went down|was lost)", Assert.IsType<IOException>(await FailureOf(() => { return lost; })).Message);
    }

    private static void SealWritesOf(MqttBrokerAdapter adapter)
    {
        var link = FieldOf<object>(adapter, "_link");
        var streams = Assert.IsType<RacingStreamProvider>(link.GetType().GetProperty("Streams")?.GetValue(link));

        Assert.NotNull(streams.Connected);
        streams.Connected.Seal();
    }

    /// <summary>Settles the MQTT stop of an idle link and closes that link, though the context it was asked under runs nothing.</summary>
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Settles_the_MQTT_stop_of_an_idle_link_and_closes_it_though_the_context_it_was_asked_under_runs_nothing_spec_15_26(bool isWebSocket)
    {
        // * its bound far off, so that its broker's end alone settles its stop
        var connectTimeout = TimeSpan.FromSeconds(30);
        var context = new BlockedContext();

        if (isWebSocket)
        {
            await using var web = await WebSocketLinkOf((options) => { return options with { ConnectTimeout = connectTimeout }; });
            var closing = context.Run(web.Adapter.Stop);

            Assert.Equal((byte[])[0xE0, 2, 0, 0], await FramePayloadOf(web.Stream, 2));
            Assert.Equal((byte[])[0x03, 0xE8], await FramePayloadOf(web.Stream, 8));
            await web.Close((1000, ""));
            await closing.WaitAsync(AtOnce, Cancelled);

            return;
        }

        await using var own = await LinkedTo((options) => { return options with { ConnectTimeout = connectTimeout }; });
        var stopping = context.Run(own.Adapter.Stop);

        await own.Link.Next<MqttDisconnectPacket>();
        own.Link.EndWriting();
        await stopping.WaitAsync(AtOnce, Cancelled);
        await own.Link.Closed.WaitAsync(AtOnce, Cancelled);
    }

    /// <summary>Settles its MQTT stop within two connectTimeouts though a listener of its down does not return, whether its reads or its own let-go found that loss.</summary>
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Settles_its_MQTT_stop_within_two_connectTimeouts_though_a_listener_of_its_down_does_not_return_spec_15_26(bool isFoundByItsLetGo)
    {
        var connectTimeout = TimeSpan.FromSeconds(1);
        using var released = new ManualResetEventSlim();
        await using var own = await LinkedTo((options) => { return options with { ConnectTimeout = connectTimeout }; });

        own.Adapter.Down += (_) =>
        {
            released.Wait(Cancelled);
        };

        try
        {
            Task left;

            if (isFoundByItsLetGo)
            {
                left = own.Adapter.Subscribe(Name);
                await own.Link.Next<MqttSubscribePacket>();

                // * each write of its connection fails from here, and each read goes on
                SealWritesOf(own.Adapter);
            }
            else
            {
                left = own.Adapter.Publish(PublicationOf((0, 16)));
                await own.Link.Next<MqttPublishPacket>();
            }

            // * off this thread, which a stop that told its down on its caller's would hold
            var stopping = Task.Run(own.Adapter.Stop, Cancelled);

            if (!isFoundByItsLetGo)
            {
                own.Link.Cut();
            }

            await Until(() => { return !own.Downs.IsEmpty; });
            await stopping.WaitAsync((2 * connectTimeout) + AtOnce, Cancelled);

            // * settled without them; a subscription fails at a bound of its own besides
            Assert.True(isFoundByItsLetGo || !left.IsCompleted);
        }
        finally
        {
            released.Set();
        }
    }

    /// <summary>Fails a subscription by its link's loss, its down told first, where a write of its stop's let-go fails and nothing it reads tells that end.</summary>
    [Fact]
    public async Task Fails_a_subscription_by_its_MQTT_link_s_loss_its_down_told_where_a_write_of_its_stop_s_let_go_fails_and_nothing_it_reads_tells_that_end_spec_15_24()
    {
        await using var own = await LinkedTo((options) => { return options with { ConnectTimeout = TimeSpan.FromSeconds(30) }; });
        var subscribing = own.Adapter.Subscribe(Name);

        await own.Link.Next<MqttSubscribePacket>();

        // * each write of its connection fails from here, and each read goes on
        SealWritesOf(own.Adapter);
        await own.Adapter.Stop().WaitAsync(Patience, Cancelled);
        Assert.Equal(new BrokerDown(), Assert.Single(own.Downs));
        Assert.Equal("the link of ada went down", Assert.IsType<IOException>(await FailureOf(() => { return subscribing; })).Message);
    }

    /// <summary>Tells its down before a subscription without its SUBACK fails with its link as that link ends at its stop, refused by no DISCONNECT of 0x87.</summary>
    [Theory]
    [InlineData(new byte[] { 0xE0, 0x01, 0x87 }, "^the link of ada was lost: DISCONNECT 0x87, Not authorized$")]
    [InlineData(new byte[] { 0xE0, 0x01, 0x8E }, "^the link of ada was taken over$")]
    [InlineData(new byte[0], "^the link of ada (went down|was lost)")]
    public async Task Tells_its_down_before_a_subscription_without_its_SUBACK_fails_with_its_link_as_that_link_ends_at_its_stop_refused_by_no_DISCONNECT_of_0x87_spec_15_24_15_27(byte[] end, string said)
    {
        await using var own = await LinkedTo();

        // * its UNSUBACK withheld, whose coming would have its stop ask its DISCONNECT
        own.Script.IsHoldingUnsubscribes = true;

        var subscribing = own.Adapter.Subscribe(Name);
        var settledAtDown = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

        own.Adapter.Down += (_) =>
        {
            settledAtDown.TrySetResult(subscribing.IsCompleted);
        };
        await own.Link.Next<MqttSubscribePacket>();

        var stopping = own.Adapter.Stop();

        await own.Link.Next<MqttUnsubscribePacket>();

        if (end.Length > 0)
        {
            await own.Link.Write(end);
        }
        else
        {
            own.Link.EndWriting();
        }

        Assert.False(await settledAtDown.Task.WaitAsync(Patience, Cancelled));
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Matches(said, Assert.IsType<IOException>(await FailureOf(() => { return subscribing; })).Message);
        Assert.Equal(new BrokerDown { IsTakenOver = end is [.., 0x8E] }, Assert.Single(own.Downs));
    }

    /// <summary>
    /// Fails an unsubscription without its UNSUBACK by its link's loss, behind its down, or lets it go at an UNSUBACK that comes
    /// during its stop, beside a subscription awaited.
    /// </summary>
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Fails_by_its_MQTT_link_s_loss_behind_its_down_an_unsubscription_without_its_UNSUBACK_at_its_stop_beside_a_subscription_awaited_or_lets_it_go_at_an_UNSUBACK_that_comes_by_then_spec_15_26(bool isAnswered)
    {
        await using var own = await LinkedTo();

        own.Script.IsHoldingUnsubscribes = true;

        var subscribing = own.Adapter.Subscribe(Name);

        await own.Link.Next<MqttSubscribePacket>();

        var leaving = own.Adapter.Unsubscribe(Inbox);
        var unsubscribe = await own.Link.Next<MqttUnsubscribePacket>();
        var settledAtDown = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

        own.Adapter.Down += (_) =>
        {
            settledAtDown.TrySetResult(leaving.IsCompleted);
        };

        var stopping = own.Adapter.Stop();

        // * its stop's own, that of the subscription
        await own.Link.Next<MqttUnsubscribePacket>();
        await StillPending(leaving);

        if (isAnswered)
        {
            await own.Link.Send(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] });
            await leaving.WaitAsync(Patience, Cancelled);
        }

        own.Link.Cut();
        Assert.Equal(isAnswered, await settledAtDown.Task.WaitAsync(Patience, Cancelled));
        await stopping.WaitAsync(Patience, Cancelled);

        if (!isAnswered)
        {
            Assert.Matches("^the link of ada (went down|was lost)", Assert.IsType<IOException>(await FailureOf(() => { return leaving; })).Message);
        }

        Assert.IsType<IOException>(await FailureOf(() => { return subscribing; }));
    }

    /// <summary>
    /// Settles its stop though the caller of a start that stop fails, as it asks its password or awaits its CONNACK, blocks
    /// its thread on that stop.
    /// </summary>
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Settles_its_MQTT_stop_though_the_caller_of_a_start_it_fails_waits_for_it_spec_15_26(bool isAskingPassword)
    {
        var asked = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stopping = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                Password = isAskingPassword ? null : Password,
                PasswordProvider = isAskingPassword
                    ? (_) =>
                    {
                        asked.TrySetResult();

                        return new ValueTask<string>(new TaskCompletionSource<string>().Task);
                    }
                : null,
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);

        // ! asked off the test's context, whose turns would keep that start off the stop's own thread
        var waited = await Task.Run(() =>
        {
            return Task.FromResult(adapter.Start().ContinueWith(
                (started) =>
                {
                    LateFailures.Observe(started);

                    return Task.WaitAny([stopping.Task.Unwrap()], Patience) == 0;
                },
                CancellationToken.None,
                TaskContinuationOptions.ExecuteSynchronously,
                TaskScheduler.Default));
        }, Cancelled);

        await (isAskingPassword ? asked.Task.WaitAsync(Patience, Cancelled) : _script.Link());
        await Task.Run(() =>
        {
            stopping.SetResult(adapter.Stop());
        }, Cancelled);
        Assert.True(await waited.WaitAsync(Patience * 2, Cancelled), "its stop never settled while its start's caller waited for it");
    }

    /// <summary>
    /// Settles its stop behind a subscription and an unsubscription its broker never answered, which fail as stopped as its
    /// broker ends its side on the DISCONNECT, no down told.
    /// </summary>
    [Fact]
    public async Task Settles_its_MQTT_stop_behind_a_subscription_without_its_SUBACK_and_an_unsubscription_without_its_UNSUBACK_failed_as_stopped_as_its_broker_ends_its_side_on_the_DISCONNECT_spec_15_26()
    {
        for (var round = 0; round < 20; round++)
        {
            await using var script = MqttScript.Start();
            var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);

            script.IsHoldingUnsubscribes = true;

            var link = await LinkUp((adapter, script));
            var subscribing = adapter.Subscribe(Name);

            await link.Next<MqttSubscribePacket>();

            var leaving = adapter.Unsubscribe(Inbox);

            await link.Next<MqttUnsubscribePacket>();

            var stopping = adapter.Stop();

            // * its stop's own, that of the subscription
            await UnsubAckOf((link, (await link.Next<MqttUnsubscribePacket>()).PacketIdentifier, MqttUnsubscribeReasonCode.Success));
            await stopping.WaitAsync(Patience, Cancelled);
            Assert.True(subscribing.IsCompleted, $"its subscription, round {round}");
            Assert.True(leaving.IsCompleted, $"its unsubscription, round {round}");

            foreach (var asked in (Task[])[subscribing, leaving])
            {
                Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(await FailureOf(() => { return asked; })).Message);
            }

            Assert.Empty(downs);
        }
    }

    /// <summary>
    /// Sends its stop's DISCONNECT with no wait for an UNSUBACK its application awaits, whose unsubscription then fails at its
    /// own bound, or as stopped where its link ends first, five seconds after that DISCONNECT. An UNSUBACK behind that DISCONNECT
    /// is dropped.
    /// </summary>
    [Theory]
    [InlineData(2, 1_500, "the subscription of ada to bead/s/interop had no UNSUBACK within 2000 ms, its connectTimeout")]
    [InlineData(30, 5_000, "the link of ada stopped")]
    public async Task Sends_its_MQTT_stop_s_DISCONNECT_ahead_of_an_UNSUBACK_its_application_awaits_whose_unsubscription_fails_at_its_own_connectTimeout_or_as_stopped_where_its_link_ends_first_spec_15_26_15_27(int connectTimeout, int left, string said)
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        await using var own = await LinkedTo((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(connectTimeout), Platform = clock };
        });

        own.Script.IsHoldingUnsubscribes = true;

        var leaving = own.Adapter.Unsubscribe(Name);

        var unsubscribe = await own.Link.Next<MqttUnsubscribePacket>();

        Assert.Contains(TimeSpan.FromSeconds(connectTimeout), await clock.UntilArmed(TimeSpan.FromSeconds(connectTimeout), Patience));
        await clock.Advance(TimeSpan.FromMilliseconds(500));

        var stopping = own.Adapter.Stop();

        // * its clock standing: no wait of its stop's ended
        await own.Link.Next<MqttDisconnectPacket>();
        await UnsubAckOf((own.Link, unsubscribe.PacketIdentifier, MqttUnsubscribeReasonCode.Success));
        Assert.Contains(CloseBound, await clock.UntilArmed(CloseBound, Patience));
        await clock.Advance(TimeSpan.FromMilliseconds(left - 1));
        await StillPending(leaving);
        await clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal(said, (await FailureOf(() => { return leaving; })).Message);
        own.Link.End();
        await stopping.WaitAsync(AtOnce, Cancelled);
        Assert.Empty(own.Downs);
    }

    /// <summary>
    /// Takes, as it stops, the word of an UNSUBACK that comes behind a message its application has not settled: let go on 0x00,
    /// refused on 0x87.
    /// </summary>
    [Theory]
    [InlineData(MqttUnsubscribeReasonCode.Success, null)]
    [InlineData(MqttUnsubscribeReasonCode.NotAuthorized, "its broker refused to let the subscription of ada to bead/s/interop go: UNSUBACK 0x87")]
    public async Task Takes_at_its_MQTT_stop_the_word_of_an_UNSUBACK_behind_a_message_its_application_has_not_settled_0x00_or_0x87_spec_15_26_15_27(MqttUnsubscribeReasonCode code, string? said)
    {
        await using var own = await LinkedTo();

        own.Script.IsHoldingUnsubscribes = true;

        var leaving = own.Adapter.Unsubscribe(Name);
        var unsubscribe = await own.Link.Next<MqttUnsubscribePacket>();

        await own.Link.Send(PublishOf((string.Join('/', Inbox), [7], 9)));
        await Until(() => { return !own.Messages.IsEmpty; });

        var stopping = own.Adapter.Stop();

        await UnsubAckOf((own.Link, unsubscribe.PacketIdentifier, code));

        if (said is null)
        {
            await leaving.WaitAsync(Patience, Cancelled);
        }
        else
        {
            Assert.Equal(said, (await FailureOf(() => { return leaving; })).Message);
        }

        // * held by the message left unsettled
        Assert.False(stopping.IsCompleted);
        Assert.Single(own.Messages).Settle();
        await own.Link.Next<MqttDisconnectPacket>();
        own.Link.End();
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Single(own.Link.PacketsOf<MqttPubAckPacket>());
    }

    /// <summary>
    /// Lets a subscription go on an UNSUBACK that comes behind a message its application has not settled, that UNSUBACK
    /// forgetting the subscription it answers alone: the one asked again is let go at its stop.
    /// </summary>
    [Fact]
    public async Task Lets_a_subscription_go_over_MQTT_on_an_UNSUBACK_behind_a_message_its_application_has_not_settled_and_holds_the_one_asked_again_behind_it_spec_15_27()
    {
        await using var own = await LinkedTo();

        own.Script.IsHoldingUnsubscribes = true;

        var subscribing = own.Adapter.Subscribe(Name);

        await SubAckOf((own.Link, 1));
        await subscribing.WaitAsync(Patience, Cancelled);

        var leaving = own.Adapter.Unsubscribe(Name);
        var unsubscribe = await own.Link.Next<MqttUnsubscribePacket>();

        await own.Link.Send(PublishOf((string.Join('/', Inbox), [7], 9)));
        await Until(() => { return !own.Messages.IsEmpty; });
        await UnsubAckOf((own.Link, unsubscribe.PacketIdentifier, MqttUnsubscribeReasonCode.Success));
        await leaving.WaitAsync(Patience, Cancelled);

        var other = own.Adapter.Unsubscribe(Inbox);
        var otherUnsubscribe = await own.Link.Next<MqttUnsubscribePacket>();

        await own.Link.Write([.. EncodedOf(MqttPingRespPacket.Instance), .. EncodedOf(new MqttUnsubAckPacket
        {
            PacketIdentifier = otherUnsubscribe.PacketIdentifier,
            ReasonCodes = [MqttUnsubscribeReasonCode.Success],
        })]);
        await other.WaitAsync(Patience, Cancelled);
        Assert.Empty(own.Link.PacketsOf<MqttPubAckPacket>());

        var again = own.Adapter.Subscribe(Name);

        await SubAckOf((own.Link, 1));
        await again.WaitAsync(Patience, Cancelled);
        Assert.Single(own.Messages).Settle();
        await own.Link.Next<MqttPubAckPacket>();

        var stopping = own.Adapter.Stop();
        var stops = await own.Link.Next<MqttUnsubscribePacket>();

        Assert.Equal(["bead/s/interop"], stops.TopicFilters);
        await UnsubAckOf((own.Link, stops.PacketIdentifier, MqttUnsubscribeReasonCode.Success));
        await own.Link.Next<MqttDisconnectPacket>();
        own.Link.End();
        await stopping.WaitAsync(Patience, Cancelled);
    }

    /// <summary>
    /// Lets a subscription go on an UNSUBACK read behind two messages its application has not settled (docs/support.md,
    /// Differences, "An UNSUBACK behind an MQTT 5 message not handed on yet").
    /// </summary>
    [Fact]
    public async Task Lets_a_subscription_go_over_MQTT_on_an_UNSUBACK_behind_two_messages_its_application_has_not_settled()
    {
        await using var own = await LinkedTo();

        own.Script.IsHoldingUnsubscribes = true;

        var leaving = own.Adapter.Unsubscribe(Name);
        var unsubscribe = await own.Link.Next<MqttUnsubscribePacket>();

        foreach (var identifier in (ushort[])[9, 10])
        {
            await own.Link.Send(PublishOf((string.Join('/', Inbox), [7], identifier)));
        }

        await UnsubAckOf((own.Link, unsubscribe.PacketIdentifier, MqttUnsubscribeReasonCode.Success));
        await leaving.WaitAsync(Patience, Cancelled);
        Assert.Equal(2, own.Messages.Count);
        Assert.Empty(own.Link.PacketsOf<MqttPubAckPacket>());

        foreach (var message in own.Messages)
        {
            message.Settle();
        }
    }

    /// <summary>
    /// Sends, in any order, what it is asked to publish as soon as its link says it is up, once its library's connect returned,
    /// though the context it was asked under runs nothing (docs/support.md, Differences, "What is asked of an MQTT 5 adapter
    /// between its CONNACK and its start's end").
    /// </summary>
    [Fact]
    public async Task Sends_what_it_is_asked_to_publish_as_soon_as_its_MQTT_link_says_it_is_up_once_its_library_s_connect_returned_though_the_context_it_was_asked_under_runs_nothing_spec_15_24()
    {
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var script = MqttScript.Start(options: new MqttScriptOptions { IsHalfOpen = true });
        var adapter = new MqttBrokerAdapter(new MqttBrokerAdapterOptions
        {
            Id = Id,
            Password = Password,
            Uri = script.Uri,
            ClientOf = (client) => { return new HeldConnectedClient(client) { Connecting = released.Task }; },
        });
        var starting = adapter.Start();
        var link = await script.Link();

        await link.Send(ScriptedLink.ConnAck());
        await Until(() => { return adapter.IsLinked; });

        var publishing = new BlockedContext().Run(() => { return Enumerable.Range(0, 8).Select((index) => { return adapter.Publish(PublicationOf((index, 16))); }).ToArray(); });

        await StillPending(Task.WhenAny(publishing));
        Assert.Empty(link.PacketsOf<MqttPublishPacket>());
        released.SetResult();
        await starting.WaitAsync(Patience, Cancelled);
        await Until(() => { return link.PacketsOf<MqttPublishPacket>().Count == 8; });
        Assert.Equal(Enumerable.Range(0, 8), IndexesOf(link).Order());

        link.Cut();

        foreach (var asked in publishing)
        {
            Assert.IsType<IOException>(await FailureOf(() => { return asked; }));
        }

        await adapter.Stop().WaitAsync(Patience, Cancelled);
    }

    /// <summary>Fails as stopped, no down told, what is left as its link is lost at its stop with no SUBACK nor PUBACK awaited, or once its DISCONNECT is asked.</summary>
    [Fact]
    public async Task Fails_as_stopped_no_down_told_what_is_left_as_its_MQTT_link_is_lost_at_its_stop_with_no_SUBACK_nor_PUBACK_awaited_or_once_its_DISCONNECT_is_asked_spec_15_24_15_26()
    {
        // * an unsubscription without its UNSUBACK
        async Task Unsubscribing()
        {
            await using var own = await LinkedTo();

            own.Script.IsHoldingUnsubscribes = true;

            var leaving = own.Adapter.Unsubscribe(Name);

            await own.Link.Next<MqttUnsubscribePacket>();
            await own.Link.Send(PublishOf((string.Join('/', Inbox), [7], 9)));
            await Until(() => { return !own.Messages.IsEmpty; });

            // * held by the message left unsettled
            await IsStopped((own, own.Adapter.Stop()), leaving);
        }

        // * publications without their PUBACK, its DISCONNECT asked behind what its broker does not read
        async Task Publishing()
        {
            await using var own = await LinkedTo((options) => { return options with { ConnectTimeout = TimeSpan.FromSeconds(2) }; });

            own.Link.Pause();

            var publishing = Enumerable.Range(0, 64).Select((index) => { return own.Adapter.Publish(PublicationOf((index, 1_048_576))); }).ToArray();
            var stopping = own.Adapter.Stop();
            var link = FieldOf<object>(own.Adapter, "_link");

            await Until(() => { return link.GetType().GetProperty("IsDisconnecting")?.GetValue(link) is true; });
            await IsStopped((own, stopping), publishing[^1]);
        }

        // * a publication at most once left unwritten, its stop held by a message left unsettled
        async Task Unwritten()
        {
            await using var own = await LinkedTo((options) => { return options with { Delivery = BrokerDelivery.AtMostOnce }; });

            await own.Link.Send(PublishOf((string.Join('/', Inbox), [7], 9)));
            await Until(() => { return !own.Messages.IsEmpty; });
            own.Link.Pause();

            var publishing = Enumerable.Range(0, 64).Select((index) => { return own.Adapter.Publish(PublicationOf((index, 1_048_576))); }).ToArray();

            await IsStopped((own, own.Adapter.Stop()), publishing[^1]);
        }

        static async Task IsStopped((OwnLink Own, Task Stopping) stopped, Task left)
        {
            await StillPending(stopped.Stopping);
            stopped.Own.Link.Cut();
            await stopped.Stopping.WaitAsync(Patience, Cancelled);
            Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(await FailureOf(() => { return left; })).Message);

            // * its stop settled behind any down of that link
            Assert.Empty(stopped.Own.Downs);
        }

        await Task.WhenAll(Unsubscribing(), Publishing(), Unwritten());
    }

    [Fact]
    public async Task Lets_go_at_its_stop_of_a_filter_whose_SUBSCRIBE_went_with_no_SUBACK_yet_its_subscription_failed_spec_15_27()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, _script));
        var subscribing = adapter.Subscribe(Name, new BrokerSubscription { Group = "interop" });
        var subscribe = await link.Next<MqttSubscribePacket>();

        _script.IsHoldingUnsubscribes = true;

        var stopping = adapter.Stop();
        var unsubscribe = await link.Next<MqttUnsubscribePacket>();

        Assert.Equal(["$share/interop/bead/s/interop"], unsubscribe.TopicFilters);

        // * its SUBACK, come behind, holds nothing: its broker read the UNSUBSCRIBE after it
        await link.Send(new MqttSubAckPacket { PacketIdentifier = subscribe.PacketIdentifier, ReasonCodes = [MqttSubscribeReasonCode.GrantedQoS1] });
        await link.Send(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] });
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Equal("the link of ada stopped", (await FailureOf(() =>
        {
            return subscribing;
        })).Message);
        Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, (await link.Next<MqttDisconnectPacket>()).ReasonCode);
    }

    [Fact]
    public async Task Sends_an_UNSUBSCRIBE_asked_while_its_filter_s_SUBACK_has_not_come_at_once_before_what_is_asked_after_it_and_lets_the_filter_go_on_its_UNSUBACK_spec_15_21_15_27()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, _script));

        _script.IsHoldingUnsubscribes = true;

        // * its SUBSCRIBE gone, no SUBACK yet: its unsubscription, then a publication
        var subscribing = adapter.Subscribe(Name);
        var subscribe = await link.Next<MqttSubscribePacket>();
        var leaving = adapter.Unsubscribe(Name);
        var publishing = adapter.Publish(new BrokerPublication { Topic = ["bead", "i", "bob"], Payload = (byte[])[1] });
        var publish = await link.Next<MqttPublishPacket>();

        // * its broker reads the UNSUBSCRIBE at once, never behind that SUBACK, and the publication after it
        Assert.Equal([nameof(MqttSubscribePacket), nameof(MqttUnsubscribePacket), nameof(MqttPublishPacket)], link.Packets.Where((packet) =>
        {
            return packet is MqttSubscribePacket or MqttUnsubscribePacket or MqttPublishPacket;
        }).Select((packet) =>
        {
            return packet.GetType().Name;
        }));
        Assert.False(subscribing.IsCompleted);
        Assert.False(leaving.IsCompleted);

        var unsubscribe = Assert.Single(link.PacketsOf<MqttUnsubscribePacket>());

        Assert.Equal(["bead/s/interop"], unsubscribe.TopicFilters);

        // * its SUBACK of 0x01 settles the subscription, then its UNSUBACK of 0x00 lets the filter go
        await link.Send(new MqttSubAckPacket { PacketIdentifier = subscribe.PacketIdentifier, ReasonCodes = [MqttSubscribeReasonCode.GrantedQoS1] });
        await subscribing.WaitAsync(Patience, Cancelled);
        Assert.False(leaving.IsCompleted);
        await link.Send(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] });
        await leaving.WaitAsync(Patience, Cancelled);
        await PubAckOf((link, publish.PacketIdentifier, 0));
        await publishing.WaitAsync(Patience, Cancelled);
        _script.IsHoldingUnsubscribes = false;
        await adapter.Stop().WaitAsync(Patience, Cancelled);
        Assert.Equal(["bead/s/interop"], LetGoOf(link));
    }

    [Fact]
    public async Task Keeps_a_subscription_asked_again_while_its_UNSUBSCRIBE_awaits_its_UNSUBACK_which_its_stop_then_lets_go_spec_15_27()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, _script));
        var subscribing = adapter.Subscribe(Name, new BrokerSubscription { Group = "interop" });

        await SubAckOf((link, 1));
        await subscribing.WaitAsync(Patience, Cancelled);

        // * let go, then asked again before that UNSUBACK came
        _script.IsHoldingUnsubscribes = true;

        var leaving = adapter.Unsubscribe(Name);
        var unsubscribe = await link.Next<MqttUnsubscribePacket>();
        var again = adapter.Subscribe(Name, new BrokerSubscription { Group = "interop" });
        var subscribe = await link.Next<MqttSubscribePacket>();

        await link.Send(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] });
        await link.Send(new MqttSubAckPacket { PacketIdentifier = subscribe.PacketIdentifier, ReasonCodes = [MqttSubscribeReasonCode.GrantedQoS1] });
        await leaving.WaitAsync(Patience, Cancelled);
        await again.WaitAsync(Patience, Cancelled);
        _script.IsHoldingUnsubscribes = false;
        await adapter.Stop().WaitAsync(Patience, Cancelled);

        // its own UNSUBSCRIBE, then its stop's, of the subscription asked again
        Assert.Equal(["$share/interop/bead/s/interop", "$share/interop/bead/s/interop"], LetGoOf(link));
        Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, (await link.Next<MqttDisconnectPacket>()).ReasonCode);
    }

    [Fact]
    public async Task Sends_no_UNSUBSCRIBE_at_its_stop_ahead_of_a_publication_that_waits_on_its_broker_s_Receive_Maximum_spec_15_26_15_28()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, _script), (ConnAckOf(2), null));
        var subscribing = adapter.Subscribe(Inbox);

        await SubAckOf((link, 1));
        await subscribing.WaitAsync(Patience, Cancelled);

        // * a peer's CLOSE each, as a participant's stop hands them on
        var publishing = Enumerable.Range(1, 4).Select((index) =>
        {
            return adapter.Publish(new BrokerPublication { Topic = ["bead", "i", "bob"], Payload = (byte[])[(byte)index] });
        }).ToList();

        await Until(() =>
        {
            return link.PacketsOf<MqttPublishPacket>().Count == 2;
        });

        var stopping = adapter.Stop();

        for (var index = 0; index < 4; index++)
        {
            var sent = Math.Min(index + 2, 4);

            await Until(() =>
            {
                return link.PacketsOf<MqttPublishPacket>().Count == sent;
            });
            await Task.Delay(20, Cancelled);

            // none while one waits
            Assert.Empty(link.PacketsOf<MqttUnsubscribePacket>());
            await PubAckOf((link, link.PacketsOf<MqttPublishPacket>()[index].PacketIdentifier, 0));
        }

        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Equal(["bead/i/ada"], LetGoOf(link));
        Assert.Equal(Enumerable.Repeat(BrokerPublished.Taken, 4), await Task.WhenAll(publishing).WaitAsync(Patience, Cancelled));
        await link.Next<MqttDisconnectPacket>();
        Assert.Equal(
            [
                typeof(MqttConnectPacket),
                typeof(MqttSubscribePacket),
                typeof(MqttPublishPacket),
                typeof(MqttPublishPacket),
                typeof(MqttPublishPacket),
                typeof(MqttPublishPacket),
                typeof(MqttUnsubscribePacket),
                typeof(MqttDisconnectPacket),
            ],
            link.Packets.Select((packet) =>
            {
                return packet.GetType();
            }));
    }

    [Fact]
    public async Task Sends_each_connection_s_CLOSE_of_1001_before_its_adapter_s_DISCONNECT_past_its_broker_s_Receive_Maximum_spec_15_21()
    {
        await using var participant = new BrokerParticipant(AdapterOf());
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var link = await ServedUp((server, ConnAckOf(1)));

        await HalfOpened((link, 3));

        var stopping = participant.Stop();

        // * one CLOSE at a time, its PUBACK given late, each before its adapter's DISCONNECT
        var closes = new List<BrokerParcel>();

        foreach (var _ in new[] { 1, 2, 3 })
        {
            var close = await link.Next<MqttPublishPacket>();

            closes.Add(ParcelOf(close));
            Assert.Equal("bead/i/bob", close.Topic);
            await Task.Delay(50, Cancelled);
            Assert.False(stopping.IsCompleted);
            await PubAckOf((link, close.PacketIdentifier, 0));
        }

        var disconnect = await link.Next<MqttDisconnectPacket>();

        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Equal(MqttDisconnectReasonCode.NormalDisconnection, disconnect.ReasonCode);
        Assert.All(closes, (close) =>
        {
            Assert.Equal((BrokerParcelKinds.Close, 1001), (close.Kind, close.Code));
        });
        Assert.Equal([1UL, 2UL, 3UL], closes.Select((close) =>
        {
            return close.Opener;
        }).Order());
    }

    [Fact]
    public async Task Resets_at_its_next_link_each_peer_whose_CLOSE_its_broker_did_not_take_as_it_stopped_spec_15_21()
    {
        await using var participant = new BrokerParticipant(AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(500) };
        }));
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var link = await ServedUp((server, ConnAckOf(1)));

        await HalfOpened((link, 2));

        // * the first CLOSE taken, the second's PUBACK held past its connectTimeout: unanswered as
        // its DISCONNECT went
        var stopping = participant.Stop();
        var taken = await link.Next<MqttPublishPacket>();

        await PubAckOf((link, taken.PacketIdentifier, 0));

        var untaken = await link.Next<MqttPublishPacket>();

        await link.Next<MqttDisconnectPacket>(TimeSpan.FromSeconds(3));
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Equal(BrokerParcelKinds.Close, ParcelOf(untaken).Kind);

        // * an attempt that fails before its up, its inbox refused: no RESET goes, each kept for the
        // next link that tells up
        var failing = participant.Start();
        var failed = await _script.Link();

        await failed.Send(ConnAckOf(1));

        var inbox = await SubAckOf((failed, 0x80));

        var refused = await Assert.ThrowsAnyAsync<Exception>(() =>
        {
            return failing.WaitAsync(Patience, Cancelled);
        });

        Assert.Contains($"refused the subscription to bead/i/{Id}", refused.Message, StringComparison.Ordinal);
        await failed.Next<MqttDisconnectPacket>();
        Assert.Equal([$"bead/i/{Id}"], inbox.TopicFilters.Select((filter) =>
        {
            return filter.Topic;
        }));
        Assert.Single(failed.PacketsOf<MqttSubscribePacket>());
        Assert.Empty(failed.PacketsOf<MqttPublishPacket>());

        // * its next link, its name's SUBACK held while the second opens a new pair: its ACCEPT,
        // then the RESET of its old pair, on its inbox, nothing before them nor between them
        var opens = 0;

        participant.Debug += (debugEvent) =>
        {
            if (debugEvent is { Event: "parcel", Direction: "rx", Kind: "OPEN" })
            {
                Interlocked.Increment(ref opens);
            }
        };

        var starting = participant.Start();
        var next = await _script.Link();

        await next.Send(ConnAckOf(1));
        await SubAckOf((next, 1));

        var name = await next.Next<MqttSubscribePacket>();
        var open = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = 0x12, Sequence = 1, Id = "bob", Incarnation = 0xB0B, Bound = 65_536 });

        await next.Send(PublishOf(("bead/s/interop", open, 900)));
        await Until(() =>
        {
            return Volatile.Read(ref opens) == 1;
        });
        Assert.Equal(1, Volatile.Read(ref opens));
        await next.Send(new MqttSubAckPacket { PacketIdentifier = name.PacketIdentifier, ReasonCodes = [MqttSubscribeReasonCode.GrantedQoS1] });
        await starting.WaitAsync(Patience, Cancelled);

        var accept = await next.Next<MqttPublishPacket>();

        await PubAckOf((next, accept.PacketIdentifier, 0));

        var reset = await next.Next<MqttPublishPacket>();

        await PubAckOf((next, reset.PacketIdentifier, 0));
        Assert.Equal(("bead/i/bob", BrokerParcelKinds.Accept, 0x12UL), (accept.Topic, ParcelOf(accept).Kind, ParcelOf(accept).Opener));
        Assert.Equal("bead/i/bob", reset.Topic);
        Assert.Equal((BrokerParcelKinds.Reset, ParcelOf(untaken).Opener, ParcelOf(untaken).Acceptor), (ParcelOf(reset).Kind, ParcelOf(reset).Opener, ParcelOf(reset).Acceptor));
        await Task.Delay(200, Cancelled);
        Assert.Equal(2, next.PacketsOf<MqttPublishPacket>().Count);

        // * a stop and a start again: none left to reset, the new pair's CLOSE taken
        var stoppingAgain = participant.Stop();
        var closing = await next.Next<MqttPublishPacket>();

        await PubAckOf((next, closing.PacketIdentifier, 0));
        await next.Next<MqttDisconnectPacket>();
        await stoppingAgain.WaitAsync(Patience, Cancelled);
        Assert.Equal((BrokerParcelKinds.Close, 0x12UL), (ParcelOf(closing).Kind, ParcelOf(closing).Opener));

        var startingAgain = participant.Start();
        var last = await _script.Link();

        await last.Send(ConnAckOf(1));
        await SubAckOf((last, 1));
        await SubAckOf((last, 1));
        await startingAgain.WaitAsync(Patience, Cancelled);
        await Task.Delay(200, Cancelled);
        Assert.DoesNotContain(last.PacketsOf<MqttPublishPacket>(), (publish) =>
        {
            return ParcelOf(publish).Kind == BrokerParcelKinds.Reset;
        });

        // its link ended before its server's names are let go, which no UNSUBACK would answer
        await participant.DisposeAsync();
    }

    [Fact]
    public async Task Closes_its_MQTT_WebSocket_with_1000_on_a_text_message_its_link_lost_or_its_start_failed_spec_15_25()
    {
        const string Words = "the link of ada went down: its broker sent a text WebSocket message, which MQTT never sends";
        byte[] connAck = [0x20, 0x03, 0x00, 0x00, 0x00];
        var publish = EncodedOf(PublishOf((string.Join('/', Inbox), [7], 9)));

        // a message of text of the bytes given, unmasked
        static byte[] TextOf(byte[] payload)
        {
            return [0x81, (byte)payload.Length, .. payload];
        }

        // * a CONNACK, whose bytes are UTF-8, and an empty one, a binary CONNACK behind each
        foreach (var text in new[] { connAck, [] })
        {
            using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var adapter = WebSocketAdapterOf(listener);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var starting = adapter.Start();
            using var upgraded = await UpgradedOf(listener);
            var stream = upgraded.Peer.GetStream();

            await ConnectReadOf(upgraded.Broker);
            await stream.WriteAsync((byte[])[.. TextOf(text), .. FrameOf(connAck)], Cancelled);
            Assert.Equal(Words, Assert.IsType<IOException>(await FailureOf(() => { return starting; })).Message);
            Assert.False(adapter.IsLinked);
            Assert.Equal((8, "03E8"), await NextFrameOf(stream));
            await stream.WriteAsync(CloseOf((1000, "")), Cancelled);
            upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
            Assert.Empty(await FramesToEndOf(stream));
            Assert.Empty(downs);
        }

        foreach (var text in new[] { "beat"u8.ToArray(), [] })
        {
            await using var own = await WebSocketLinkOf();
            var publishing = own.Adapter.Publish(PublicationOf((0, 16)));

            Assert.Equal(2, (await NextFrameOf(own.Stream))?.Opcode);
            await own.Stream.WriteAsync((byte[])[.. TextOf(text), .. FrameOf(publish)], Cancelled);
            Assert.Equal(Words, Assert.IsType<IOException>(await FailureOf(() => { return publishing; })).Message);
            await Until(() => { return !own.Downs.IsEmpty; }, AtOnce);
            Assert.Equal([new BrokerDown()], own.Downs);
            Assert.Equal((8, "03E8"), await NextFrameOf(own.Stream));

            // * what its broker still sends read and dropped, to its close: no reset
            for (var index = 0; index < 8; index += 1)
            {
                await own.Stream.WriteAsync(FrameOf(publish), Cancelled);
                await Task.Delay(10, Cancelled);
            }

            var broker = new RawBroker(own.Stream);

            await own.Close((1000, ""));
            Assert.Empty(await broker.ToEnd());
            Assert.False(broker.IsReset);
            Assert.Empty(own.Messages);
        }
    }

    // docs/support.md, "Differences": the TypeScript side judges it once whole
    [Fact]
    public async Task Loses_its_MQTT_link_on_a_text_WebSocket_message_sent_in_two_fragments()
    {
        await using var own = await WebSocketLinkOf();

        // * its first fragment alone, its FIN unset
        await own.Stream.WriteAsync((byte[])[0x01, 4, .. "beat"u8], Cancelled);
        await Until(() => { return !own.Downs.IsEmpty; }, AtOnce);
        Assert.Equal([new BrokerDown()], own.Downs);
        Assert.False(own.Adapter.IsLinked);
        Assert.Equal((8, "03E8"), await NextFrameOf(own.Stream));
        await own.Close((1000, ""));
    }

    [Fact]
    public async Task Keeps_its_MQTT_link_on_a_binary_WebSocket_message_of_no_byte()
    {
        await using var own = await WebSocketLinkOf();

        await own.Stream.WriteAsync((byte[])[.. FrameOf([]), .. FrameOf([0x30, 0x0E, 0x00, 0x0A, .. "bead/i/ada"u8, 0x00, 0x78]), .. FrameOf([]), .. FrameOf([])], Cancelled);
        await Until(() => { return !own.Messages.IsEmpty; });
        await Task.Delay(Moment, Cancelled);
        Assert.True(own.Adapter.IsLinked);
        Assert.Empty(own.Downs);
        Assert.Single(own.Messages);
        await StoppedOver((own.Adapter, own.Upgraded));
    }

    // a close of its broker's, unmasked, of the code and the reason given (RFC 6455 §5.5.1)
    private static byte[] CloseOf((int Code, string Reason) close)
    {
        var reason = Encoding.UTF8.GetBytes(close.Reason);

        return [0x88, (byte)(2 + reason.Length), (byte)(close.Code >> 8), (byte)close.Code, .. reason];
    }

    // the adapter linked over the next WebSocket of the listener given: its upgrade answered, its
    // CONNECT read and its CONNACK sent
    private static async Task<UpgradedPeer> LinkedOf((MqttBrokerAdapter Adapter, System.Net.Sockets.TcpListener Listener) linking, MqttConnAckPacket? connAck = null)
    {
        var starting = linking.Adapter.Start();
        var upgraded = await UpgradedOf(linking.Listener);

        try
        {
            await ConnectReadOf(upgraded.Broker);
            await upgraded.Broker.SendAsync(EncodedOf(connAck ?? ScriptedLink.ConnAck()), System.Net.WebSockets.WebSocketMessageType.Binary, true, Cancelled);
            await starting.WaitAsync(Patience, Cancelled);

            return upgraded;
        }
        catch
        {
            upgraded.Dispose();

            throw;
        }
    }

    // its stop over a WebSocket whose broker answers its close and then ends its connection, which
    // settles it at once
    private static async Task StoppedOver((MqttBrokerAdapter Adapter, UpgradedPeer Upgraded) stopped)
    {
        var stopping = stopped.Adapter.Stop();
        var stream = stopped.Upgraded.Peer.GetStream();

        Assert.Equal((byte[])[0x03, 0xE8], await FramePayloadOf(stream, 8));
        await stream.WriteAsync(CloseOf((1000, "")), Cancelled);
        stopped.Upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        await stopping.WaitAsync(Patience, Cancelled);
    }

    private static RacingWebSocketChannel WebSocketOf(MqttBrokerAdapter adapter)
    {
        var link = FieldOf<object>(adapter, "_link");
        var factory = (GuardedAdapterFactory)link.GetType().GetProperty("Adapters")!.GetValue(link)!;

        return factory.WebSocket!;
    }

    // the certificate its link presents, which holds its key
    private static X509Certificate2 KeyOf(MqttBrokerAdapter adapter)
    {
        var link = FieldOf<object>(adapter, "_link");

        return ((TlsCredentials)link.GetType().GetProperty("Tls")!.GetValue(link)!).Certificates![0];
    }

    // until a certificate is let go of, its key with it
    private static async Task LetGoOf(X509Certificate2 certificate)
    {
        await Until(() =>
        {
            return LetGoCertificate.Is(certificate);
        });
        Assert.True(LetGoCertificate.Is(certificate));
    }

    private static SemaphoreSlim WriterOf(RacingWebSocketChannel channel)
    {
        return FieldOf<SemaphoreSlim>(FieldOf<WebSocketWire>(channel, "_wire"), "_writing");
    }

    // what the test holds without putting a gate in the adapter's public surface
    private static T FieldOf<T>(object instance, string name)
    {
        return (T)instance.GetType().GetField(name, System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!.GetValue(instance)!;
    }

    // the next client frame, its opcode and its payload unmasked, in hex; none at its connection's
    // end, a FIN or a reset
    private static async Task<(int Opcode, string Payload)?> NextFrameOf(System.Net.Sockets.NetworkStream stream)
    {
        var head = new byte[2];

        try
        {
            if (await stream.ReadAtLeastAsync(head, 2, throwOnEndOfStream: false, Cancelled).AsTask().WaitAsync(Patience, Cancelled) < 2)
            {
                return null;
            }
        }
        catch (IOException)
        {
            return null;
        }

        var length = head[1] & 0x7F;
        Assert.True(length < 126, "the control and CONNECT packets fit the short frame");
        Assert.True((head[1] & 0x80) != 0, "each client frame is masked");
        var mask = new byte[4];
        await stream.ReadExactlyAsync(mask, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
        var payload = new byte[length];
        await stream.ReadExactlyAsync(payload, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
        for (var at = 0; at < payload.Length; at += 1)
        {
            payload[at] ^= mask[at % 4];
        }

        return (head[0] & 0x0F, Convert.ToHexString(payload));
    }

    // every client frame to its connection's end
    private static async Task<List<(int Opcode, string Payload)>> FramesToEndOf(System.Net.Sockets.NetworkStream stream)
    {
        List<(int Opcode, string Payload)> frames = [];

        while (await NextFrameOf(stream) is { } frame)
        {
            frames.Add(frame);
        }

        return frames;
    }

    // whether what its broker writes meets a reset within the time given: the adapter's socket closed
    // whole, where one that only ended its writing reads on
    private static async Task<bool> IsResetWithin((System.Net.Sockets.Socket Socket, TimeSpan Within) probe)
    {
        var watch = Stopwatch.StartNew();

        while (watch.Elapsed < probe.Within)
        {
            try
            {
                await probe.Socket.SendAsync((byte[])[0x82, 0], Cancelled);
            }
            catch (System.Net.Sockets.SocketException)
            {
                return true;
            }

            await Task.Delay(25, Cancelled);
        }

        return false;
    }

    // an adapter linked to a script of its own, whose broker's side stays open past the adapter's end
    private static async Task<OwnLink> LinkedTo(Func<MqttBrokerAdapterOptions, MqttBrokerAdapterOptions>? changed = null, MqttConnAckPacket? connAck = null)
    {
        var script = MqttScript.Start(options: new MqttScriptOptions { IsHalfOpen = true });
        var options = new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri };
        var adapter = new MqttBrokerAdapter(changed?.Invoke(options) ?? options);

        try
        {
            var (messages, downs) = HeardOf(adapter);

            return new OwnLink { Script = script, Adapter = adapter, Messages = messages, Downs = downs, Link = await LinkUp((adapter, script), (connAck, null)) };
        }
        catch
        {
            await script.DisposeAsync();
            await adapter.Stop();

            throw;
        }
    }

    // an adapter linked over a WebSocket of its own, whose broker's end reads and writes raw frames
    private static async Task<OwnWebSocket> WebSocketLinkOf(Func<MqttBrokerAdapterOptions, MqttBrokerAdapterOptions>? changed = null)
    {
        var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var adapter = WebSocketAdapterOf(listener, changed);

        try
        {
            var (messages, downs) = HeardOf(adapter);

            var upgraded = await LinkedOf((adapter, listener));

            return new OwnWebSocket { Listener = listener, Adapter = adapter, Messages = messages, Downs = downs, Upgraded = upgraded, Stream = upgraded.Peer.GetStream() };
        }
        catch
        {
            listener.Dispose();
            await adapter.Stop();

            throw;
        }
    }

    // its adapter's inbox held over the WebSocket given: its SUBSCRIBE read and granted QoS 1
    private static async Task HeldInboxOf(OwnWebSocket own)
    {
        var subscribing = own.Adapter.Subscribe(Inbox);
        var subscribe = Convert.FromHexString((await NextFrameOf(own.Stream))?.Payload ?? "");

        Assert.Equal(0x82, subscribe[0]);
        await own.Stream.WriteAsync(FrameOf([0x90, 4, subscribe[2], subscribe[3], 0, 1]), Cancelled);
        await subscribing.WaitAsync(Patience, Cancelled);
    }

    // its stop's UNSUBSCRIBE read over the WebSocket given, and answered with an UNSUBACK of 0x00
    private static async Task LetGoOver(OwnWebSocket own)
    {
        var unsubscribe = Convert.FromHexString((await NextFrameOf(own.Stream))?.Payload ?? "");

        Assert.Equal(0xA2, unsubscribe[0]);
        await own.Stream.WriteAsync(FrameOf([0xB0, 4, unsubscribe[2], unsubscribe[3], 0, 0]), Cancelled);
    }

    // a binary frame of its broker's, unmasked, holding the bytes given (RFC 6455 §5.2)
    private static byte[] FrameOf(byte[] payload)
    {
        return payload.Length switch
        {
            < 126 => [0x82, (byte)payload.Length, .. payload],
            <= ushort.MaxValue => [0x82, 126, (byte)(payload.Length >> 8), (byte)payload.Length, .. payload],
            _ => [0x82, 127, 0, 0, 0, 0, (byte)(payload.Length >> 24), (byte)(payload.Length >> 16), (byte)(payload.Length >> 8), (byte)payload.Length, .. payload],
        };
    }

    // a publication to its inbox of the bytes given, the first of them its index
    private static BrokerPublication PublicationOf((int Index, int Bytes) sized)
    {
        var payload = new byte[sized.Bytes];

        payload[0] = (byte)sized.Index;

        return new BrokerPublication { Topic = Inbox, Payload = payload };
    }

    // the index of each publication its broker read whole, in their order
    private static List<int> IndexesOf(ScriptedLink link)
    {
        return [.. link.PacketsOf<MqttPublishPacket>().Select((publish) =>
        {
            return (int)publish.Payload.FirstSpan[0];
        })];
    }

    // publications of 1 MiB at most once, each asked once the one before was taken, to the first that
    // its broker's unread bytes hold: how many were taken, and that one
    private static async Task<(int Taken, Task<BrokerPublished> Unwritten)> StalledOf(MqttBrokerAdapter adapter, Func<BrokerPublication, BrokerPublication>? changed = null)
    {
        for (var index = 0; index < HeldPublications; index += 1)
        {
            var publication = PublicationOf((index, RawBroker.HeldBytes));
            var publishing = adapter.Publish(changed?.Invoke(publication) ?? publication);

            if (await Task.WhenAny(publishing, Task.Delay(Moment, Cancelled)) != publishing)
            {
                return (index, publishing);
            }

            Assert.Equal(BrokerPublished.Taken, await publishing);
        }

        throw new Xunit.Sdk.XunitException("its broker's unread bytes held no write");
    }

    // what its broker had not read, to its end or to a moment without a byte
    private static async Task<byte[]> UnreadOf(System.Net.Sockets.NetworkStream broker)
    {
        using var came = new MemoryStream();
        var buffer = new byte[RawBroker.HeldBytes];

        while (true)
        {
            using var quiet = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);

            quiet.CancelAfter(Moment);

            try
            {
                var read = await broker.ReadAsync(buffer, quiet.Token);

                if (read == 0)
                {
                    return came.ToArray();
                }

                await came.WriteAsync(buffer.AsMemory(0, read), Cancelled);
            }
            catch (OperationCanceledException) when (!Cancelled.IsCancellationRequested)
            {
                return came.ToArray();
            }
        }
    }

    // what is still under way a moment later
    private static async Task StillPending(Task task)
    {
        await Task.Delay(Moment, Cancelled);
        Assert.False(task.IsCompleted);
    }

    // hands its link's participant a PUBLISH of QoS 1 of the identifier given, as MQTTnet does once it
    // read it, whose acknowledgement is the handler given
    private static Action<ushort, Func<Task>> DispatchOf(MqttBrokerAdapter adapter)
    {
        var link = FieldOf<object>(adapter, "_link");
        var take = typeof(MqttBrokerAdapter).GetMethod("Take", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic) ?? throw new UnreachableException();
        var takenType = take.GetParameters()[0].ParameterType;
        var application = new MqttApplicationMessageBuilder()
            .WithTopic(string.Join('/', Inbox))
            .WithPayload(new byte[] { 7 })
            .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
            .Build();

        return (identifier, acknowledged) =>
        {
            var received = new MqttApplicationMessageReceivedEventArgs(Id, application, PublishOf((application.Topic, [7], identifier)), (_, _) =>
            {
                return acknowledged();
            });

            take.Invoke(adapter, [Activator.CreateInstance(takenType, link, received)]);
        };
    }

    // a link over a WebSocket whose broker stopped reading at the head of the first of 64
    // publications of 1 MiB, each under a token of its own; and, where asked, one byte more behind
    // them, its marker
    private static async Task<HeldLink> HeldOf(OwnWebSocket own, bool isMarked = false)
    {
        var broker = new RawBroker(own.Stream);
        var giving = Enumerable.Range(0, HeldPublications + 1).Select((_) =>
        {
            return new CancellationTokenSource();
        }).ToList();
        var publications = Enumerable.Range(0, HeldPublications).Select((index) =>
        {
            return own.Adapter.Publish(PublicationOf((index, RawBroker.HeldBytes)) with { CancellationToken = giving[index].Token });
        }).ToList();

        await broker.Hold();

        if (isMarked)
        {
            publications.Add(own.Adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 2 }, CancellationToken = giving[HeldPublications].Token }));
            await Task.Delay(Moment, Cancelled);
        }

        return new HeldLink { Broker = broker, Publications = publications, Giving = giving };
    }

    // what its broker reads from the hold on: whole publications, in their order and fewer than
    // the 64, each one taken among them, its marker never; where no close comes, a last one may be
    // cut short. Gives the control frames, each as its opcode and its payload in hex
    private static async Task<List<(int Opcode, string? Payload)>> ReadOnOf(HeldLink held, Func<Task>? closed = null)
    {
        var frames = await held.Broker.ToEnd(closed);
        var data = frames.Where((frame) =>
        {
            return frame.Opcode < 8;
        }).ToList();
        var closeAt = frames.FindIndex((frame) =>
        {
            return frame.Opcode == 8;
        });
        var isClosed = closeAt >= 0;

        if (isClosed)
        {
            Assert.All(frames.Skip(closeAt + 1), (frame) =>
            {
                Assert.Equal(10, frame.Opcode);
            });
        }
        Assert.All(data, (frame) =>
        {
            Assert.Equal(2, frame.Opcode);
            Assert.True(frame.Length > RawBroker.HeldBytes);
        });
        Assert.All(isClosed ? data : data.SkipLast(1), (frame) =>
        {
            Assert.True(frame.IsWhole);
        });

        var read = data.Where((frame) =>
        {
            return frame.IsWhole;
        }).Select((frame) =>
        {
            return frame.Index ?? -1;
        }).ToList();

        Assert.Equal(Enumerable.Range(0, read.Count), read);
        Assert.True(read.Count < HeldPublications);

        for (var index = 0; index < held.Publications.Count; index += 1)
        {
            var failure = await Record.ExceptionAsync(() =>
            {
                return held.Publications[index].WaitAsync(Patience, Cancelled);
            });

            Assert.True(failure is IOException or OperationCanceledException || (failure is null && read.Contains(index)), $"the publication {index}: {failure?.GetType().Name ?? "taken, and not read"}");
        }

        return [.. frames.Where((frame) =>
        {
            return frame.Opcode >= 8;
        }).Select((frame) =>
        {
            return (frame.Opcode, frame.Text);
        })];
    }

    // its down told once, and not again within a second and a half
    private static async Task DownOnce(ConcurrentQueue<BrokerDown> downs)
    {
        await Task.Delay(AtOnce, Cancelled);
        Assert.Equal([new BrokerDown()], downs);
    }

    // a marker given up behind a frame its broker does not read: its link closes with 1000 once that
    // frame is written, what is queued behind it dropped, at either delivery
    private static async Task ClosedOnceGivenUp(BrokerDelivery delivery)
    {
        await using var own = await WebSocketLinkOf((options) =>
        {
            return options with { Delivery = delivery };
        });
        var held = await HeldOf(own, isMarked: true);

        await held.GiveUpMarker();
        await Until(() => { return !own.Downs.IsEmpty; });
        Assert.Equal([new BrokerDown()], own.Downs);

        Assert.Equal([(8, "03E8")], await ReadOnOf(held, () =>
        {
            return own.Close((1000, ""));
        }));
        await DownOnce(own.Downs);
    }

    // the payload of the next client frame of opcode, unmasked as RFC 6455 names its bytes
    private static async Task<byte[]> FramePayloadOf(System.Net.Sockets.NetworkStream stream, int opcode)
    {
        for (; ; )
        {
            var head = new byte[2];
            await stream.ReadExactlyAsync(head, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
            var length = head[1] & 0x7F;
            Assert.True(length < 126, "the control and CONNECT packets fit the short frame");
            Assert.True((head[1] & 0x80) != 0, "each client frame is masked");
            var mask = new byte[4];
            await stream.ReadExactlyAsync(mask, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
            var payload = new byte[length];
            await stream.ReadExactlyAsync(payload, Cancelled).AsTask().WaitAsync(Patience, Cancelled);
            for (var at = 0; at < payload.Length; at += 1)
            {
                payload[at] ^= mask[at % 4];
            }
            if ((head[0] & 0x0F) == opcode)
            {
                return payload;
            }
        }
    }

    // the adapter's WebSocket as its broker's end holds it: the head of its upgrade as it came, its
    // peer, and the server WebSocket over that peer's stream
    private sealed record UpgradedPeer : IDisposable
    {
        public required string Head { get; init; }

        public required System.Net.Sockets.TcpClient Peer { get; init; }

        public required System.Net.WebSockets.WebSocket Broker { get; init; }

        public void Dispose()
        {
            Broker.Dispose();
            Peer.Dispose();
        }
    }

    // a link to a script of its own: ended, its script first, so that no stop waits on its broker
    private sealed record OwnLink : IAsyncDisposable
    {
        public required MqttScript Script { get; init; }

        public required MqttBrokerAdapter Adapter { get; init; }

        public required ScriptedLink Link { get; init; }

        public required ConcurrentQueue<BrokerMessage> Messages { get; init; }

        public required ConcurrentQueue<BrokerDown> Downs { get; init; }

        public async ValueTask DisposeAsync()
        {
            await Script.DisposeAsync();
            await Ended(Adapter);
        }
    }

    // ! bounded: a test that fails leaves its stop pending on a clock nothing steps any more, and
    // would hang where it should fail
    private static Task Ended(MqttBrokerAdapter adapter)
    {
        return adapter.Stop().WaitAsync(Patience, CancellationToken.None);
    }

    // a link over a WebSocket of its own, ended as the one to a script is
    private sealed record OwnWebSocket : IAsyncDisposable
    {
        public required System.Net.Sockets.TcpListener Listener { get; init; }

        public required MqttBrokerAdapter Adapter { get; init; }

        public required UpgradedPeer Upgraded { get; init; }

        public required ConcurrentQueue<BrokerMessage> Messages { get; init; }

        public required ConcurrentQueue<BrokerDown> Downs { get; init; }

        // taken once: `GetStream` refuses once its broker's end is sent
        public required System.Net.Sockets.NetworkStream Stream { get; init; }

        // its broker's end of the connection alone, which it reads on
        public void EndWriting()
        {
            Upgraded.Peer.Client.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        }

        // its broker's close, then its end of the connection
        public async Task Close((int Code, string Reason) close)
        {
            await Stream.WriteAsync(CloseOf(close), Cancelled);
            EndWriting();
        }

        public async ValueTask DisposeAsync()
        {
            Listener.Dispose();
            Upgraded.Dispose();
            await Ended(Adapter);
        }
    }

    // a link whose broker stopped reading: that broker, what was asked of it, its marker last where
    // it has one, and what gives each up
    private sealed record HeldLink
    {
        public required RawBroker Broker { get; init; }

        public required List<Task<BrokerPublished>> Publications { get; init; }

        public required List<CancellationTokenSource> Giving { get; init; }

        // its marker given up, which its publication fails with
        public async Task GiveUpMarker()
        {
            await Giving[HeldPublications].CancelAsync();
            Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
            {
                return Publications[HeldPublications];
            }));
        }
    }

    private static BrokerParticipant ParticipantOf(RefusingBroker refusing)
    {
        return new BrokerParticipant(new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Id = Id, Password = Password, Uri = refusing.Uri }), new BrokerParticipantOptions
        {
            Heartbeat = Timeout.InfiniteTimeSpan,
            Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.FromMilliseconds(50)) },
        });
    }

    // a broker that serves each link, but refuses `admin` the next times it is asked it, ending that
    // link by its SUBACK then its FIN, by a DISCONNECT in its SUBACK's place, or by both in one write,
    // once it read each name it refuses
    private sealed class RefusingBroker : IAsyncDisposable
    {
        /// <summary>By its SUBACK, by a DISCONNECT, by both.</summary>
        public static readonly (bool IsAcknowledged, bool IsDisconnected)[] Endings = [(true, false), (false, true), (true, true)];

        private readonly MqttScript _script = MqttScript.Start();
        private readonly CancellationTokenSource _ended = new();
        private readonly (bool IsAcknowledged, bool IsDisconnected) _ending;
        private readonly Task _serving;
        private int _refusals;

        public RefusingBroker((bool IsAcknowledged, bool IsDisconnected) ending, int refusals)
        {
            _ending = ending;
            _refusals = refusals;
            _serving = Serving();
        }

        /// <summary>The names it leaves unanswered as it refuses.</summary>
        public IReadOnlyList<string> Refused { get; init; } = ["admin"];

        public ConcurrentQueue<ScriptedLink> Links { get; } = new();

        public Uri Uri
        {
            get
            {
                return _script.Uri;
            }
        }

        public void Refuse(int refusals)
        {
            Volatile.Write(ref _refusals, refusals);
        }

        public async ValueTask DisposeAsync()
        {
            await _ended.CancelAsync();
            await _serving;
            await _script.DisposeAsync();
            _ended.Dispose();
        }

        private async Task Serving()
        {
            while (!_ended.IsCancellationRequested)
            {
                try
                {
                    var link = await _script.Link(TimeSpan.FromMilliseconds(100));

                    Links.Enqueue(link);
                    _ = Served(link);
                }
                catch (TimeoutException)
                {
                    // none came yet
                }
            }
        }

        private async Task Served(ScriptedLink link)
        {
            await link.Send(ScriptedLink.ConnAck());

            var left = new HashSet<string>(Refused.Select((name) =>
            {
                return $"bead/s/{name}";
            }));

            while (!link.Closed.IsCompleted)
            {
                if (await Record.ExceptionAsync(() => { return Answered(link, left); }) is not (null or TimeoutException))
                {
                    return;
                }
            }
        }

        private async Task Answered(ScriptedLink link, HashSet<string> left)
        {
            var packet = await link.Next<MqttPacket>(TimeSpan.FromSeconds(1));

            if (packet is MqttUnsubscribePacket unsubscribe)
            {
                await link.Send(new MqttUnsubAckPacket { PacketIdentifier = unsubscribe.PacketIdentifier, ReasonCodes = [MqttUnsubscribeReasonCode.Success] });
            }

            if (packet is not MqttSubscribePacket subscribe)
            {
                return;
            }

            var identifier = subscribe.PacketIdentifier;

            if (Volatile.Read(ref _refusals) == 0 || !left.Remove(subscribe.TopicFilters[0].Topic))
            {
                await link.Send(new MqttSubAckPacket { PacketIdentifier = identifier, ReasonCodes = [MqttSubscribeReasonCode.GrantedQoS1] });

                return;
            }

            if (left.Count > 0)
            {
                return;
            }

            Interlocked.Decrement(ref _refusals);

            byte[] acknowledged = _ending.IsAcknowledged ? [0x90, 4, (byte)(identifier >> 8), (byte)identifier, 0, 0x87] : [];
            byte[] disconnected = _ending.IsDisconnected ? [0xE0, 2, 0x87, 0] : [];

            await link.Write([.. acknowledged, .. disconnected]);

            // ! its writing alone: a socket closed with a SUBSCRIBE unread resets, its SUBACK lost
            link.EndWriting();
        }
    }
}
