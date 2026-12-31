using System.Buffers;
using System.Collections.Frozen;
using System.Globalization;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using MQTTnet;
using MQTTnet.Diagnostics.PacketInspection;
using MQTTnet.Exceptions;
using MQTTnet.Formatter;
using MQTTnet.Packets;
using MQTTnet.Protocol;

namespace Bead.Transport.Mqtt;

/// <summary>
/// One link of a participant to a broker of MQTT 5 (spec 15.25 to 15.31), over MQTTnet, as its
/// participant takes it: a network connection that keeps no session, its Client Identifier the
/// participant's id, authenticated by a Password under its id, given or asked at each start, by a
/// TLS client certificate, or by its User Name alone; a subscription of QoS 1 and Retain Handling 2
/// for each topic, a name in a group as its shared subscription; a publication of QoS 1, RETAIN 0,
/// counted to its byte before it goes and held to its CONNACK's Receive Maximum, its PUBACK's 0x10
/// read as no subscriber; each message handed on before its PUBACK, which goes once its participant
/// settled it; a will of its GONE; at a stop, an UNSUBSCRIBE of each filter it asked or holds, then
/// a DISCONNECT of 0x00, and one of 0x8E read as its link taken over. A packet past its own Maximum
/// Packet Size, read at its Remaining Length, or a PUBACK, a SUBACK or an UNSUBACK of a Reason Code
/// under 0x80 its table does not name or of a count of codes other than one, read at MQTTnet's
/// packet inspector before it decodes it, closes its network connection, no DISCONNECT, its link
/// lost, until its stop's DISCONNECT is written, after which what comes is dropped. MQTTnet's
/// automation is off: no reconnection, resubscription, offline queue or alias; each incarnation is a
/// client of its own, every late callback of a former one doing nothing. The TypeScript side's
/// adapter over MQTT.js does the same.
/// </summary>
public sealed class MqttBrokerAdapter : IBrokerAdapter
{
    // the longest its connection's close lasts, after which it ends all the same: a WebSocket's
    // closing handshake from its close, or from its broker's that it answered, and its stop's wait
    // for its broker's end over TCP; no option changes it (spec 15.26)
    private static readonly TimeSpan MqttCloseTimeout = TimeSpan.FromSeconds(5);

    // a CONNECT's Keep Alive, a Two Byte Integer of seconds (MQTT 5.0 §3.1.2.10)
    private static readonly TimeSpan LongestKeepAlive = TimeSpan.FromSeconds(ushort.MaxValue);

    // MQTT 5.0 §3.2.2.2, Table 3-1: the name of each CONNACK Reason Code, code for code
    private static readonly FrozenDictionary<int, string> ConnAckNames = new Dictionary<int, string>
    {
        [0x00] = "Success",
        [0x80] = "Unspecified error",
        [0x81] = "Malformed Packet",
        [0x82] = "Protocol Error",
        [0x83] = "Implementation specific error",
        [0x84] = "Unsupported Protocol Version",
        [0x85] = "Client Identifier not valid",
        [0x86] = "Bad User Name or Password",
        [0x87] = "Not authorized",
        [0x88] = "Server unavailable",
        [0x89] = "Server busy",
        [0x8A] = "Banned",
        [0x8C] = "Bad authentication method",
        [0x90] = "Topic Name invalid",
        [0x95] = "Packet too large",
        [0x97] = "Quota exceeded",
        [0x99] = "Payload format invalid",
        [0x9A] = "Retain not supported",
        [0x9B] = "QoS not supported",
        [0x9C] = "Use another server",
        [0x9D] = "Server moved",
        [0x9F] = "Connection rate exceeded",
    }.ToFrozenDictionary();

    private readonly MqttBrokerAdapterOptions _options;
    // * the platform's clock its own bounds of a platform run on: its connect timeout, its pinger
    // and its race
    private readonly TimeProvider _platform;
    private readonly bool _isSecure;
    // the request target its URL writes, asked where it links over a WebSocket (spec 15.26)
    private readonly string _target;
    // what each channel over a WebSocket is made with, its link's TLS aside
    private readonly WebSocketChannelOptions _webSockets;
    private readonly Lock _gate = new();
    private Link? _link;

    // what it publishes is bounded by, the last link's while down, and the protocol's before any
    private long _publicationBound = MqttPackets.LargestPacketSize;
    private int _unsettled;

    /// <summary>
    /// An adapter of <see cref="MqttBrokerAdapterOptions.Id"/> to the broker at
    /// <see cref="MqttBrokerAdapterOptions.Uri"/>, not yet started. A scheme but <c>mqtt</c>,
    /// <c>mqtts</c>, <c>ws</c> or <c>wss</c>, an IPv6 address followed by anything but its port, an
    /// id that is no token, or a password refused (a password and its provider both, either beside a client
    /// certificate, or one that is empty or holds a NUL), is an
    /// <see cref="ArgumentException"/>; a bound or a duration out of its range an
    /// <see cref="ArgumentOutOfRangeException"/> naming it. A URL that holds user information is
    /// refused before its scheme is judged, in words that name nothing of it; a password or
    /// its provider over <c>mqtt</c> or <c>ws</c> to a host off the loopback last, unless
    /// <see cref="MqttBrokerAdapterOptions.SecuredElsewhere"/> says its leg is secured elsewhere
    /// (spec 15.26).
    /// </summary>
    public MqttBrokerAdapter(MqttBrokerAdapterOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(options.Uri, nameof(options));
        ArgumentNullException.ThrowIfNull(options.Id, nameof(options));

        var keepAlive = Clocks.AssertHeldWithin((nameof(MqttBrokerAdapterOptions.KeepAlive), nameof(MqttBrokerAdapterOptions.KeepAlive)), (options.KeepAlive, LongestKeepAlive));
        var connectTimeout = Clocks.AssertHeldFinite((nameof(MqttBrokerAdapterOptions.ConnectTimeout), nameof(MqttBrokerAdapterOptions.ConnectTimeout)), options.ConnectTimeout);

        if (!BrokerParcels.IsToken(options.Id))
        {
            throw new ArgumentException("an MQTT 5 adapter's id is its Client Identifier, a token of base64url's alphabet, 1 to 64 characters", nameof(options));
        }

        AssertPacketSize((nameof(MqttBrokerAdapterOptions.MaximumPacketSize), options.MaximumPacketSize));

        // * the URL's text, scheme and host are judged before TLS and authentication
        if (BrokerUrls.HoldsUserInformation(options.Uri.OriginalString))
        {
            throw new ArgumentException(BrokerUrls.UserInformationRefusal, nameof(options));
        }

        if (!BrokerUrls.IsWellFormed(options.Uri.OriginalString) || !options.Uri.IsAbsoluteUri || options.Uri.Scheme is not ("mqtt" or "mqtts" or "ws" or "wss"))
        {
            throw new ArgumentException("an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host", nameof(options));
        }

        string host;

        try
        {
            host = TransportSecurity.DialedHost(options.Uri.Host);
        }
        catch (ArgumentException)
        {
            throw new ArgumentException("an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host", nameof(options));
        }

        if (!UrlHost.IsHostName(host))
        {
            throw new ArgumentException("an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host", nameof(options));
        }

        if (Tls.IsGiven(options.Tls) && options.Uri.Scheme is not ("mqtts" or "wss"))
        {
            throw new ArgumentException("an adapter's tls is carried over mqtts or wss", nameof(options));
        }

        var tls = Tls.Assert(options.Tls, nameof(options));

        if (BrokerPasswords.RefusalOf((options.Password, options.PasswordProvider is not null), tls?.Certificate is not null) is { } refusal)
        {
            throw new ArgumentException(refusal, nameof(options));
        }

        _options = options with
        {
            Uri = new UriBuilder(options.Uri) { Host = host }.Uri,
            Tls = tls,
            // ! never without end: a broker never counts a link of Keep Alive 0 lost, and its will never goes
            KeepAlive = keepAlive,
            ConnectTimeout = connectTimeout,
        };
        _isSecure = TransportSecurity.IsSecure((options.Uri.Scheme is "mqtts" or "wss", host));
        // ! of its text: a Uri decodes %41, UriBuilder's above among them
        _target = UrlPath.BrokerTargetOf(options.Uri.OriginalString);

        // * its password crosses off the machine under TLS, or over a leg its application says is
        // secured elsewhere, judged after its password's other refusals and its host's (spec 15.26)
        if (BrokerPasswords.ClearRefusalOf((options.Password is not null || options.PasswordProvider is not null, _isSecure || options.SecuredElsewhere), "mqtts or wss") is { } clear)
        {
            throw new ArgumentException(clear, nameof(options));
        }

#pragma warning disable RS0030 // the platform's clock, read where the stack starts and held there
        _platform = _options.Platform ?? TimeProvider.System;
#pragma warning restore RS0030
        _webSockets = new WebSocketChannelOptions { Platform = _platform, CloseTimeout = MqttCloseTimeout };

        // ! made once and let go of: a certificate the platform refuses to hold, as Windows does under an
        // account without a profile, is refused as its adapter is built, not at each start
        if (tls is not null)
        {
            Tls.CredentialsOf(tls).Dispose();
        }
    }

    /// <inheritdoc/>
    public event Action<BrokerMessage>? Message;

    /// <inheritdoc/>
    public event Action<BrokerDown>? Down;

    /// <summary>Its handles' type, <see cref="TransportTypes.Mqtt"/>.</summary>
    public string Type
    {
        get
        {
            return TransportTypes.Mqtt;
        }
    }

    /// <inheritdoc/>
    public string Id
    {
        get
        {
            return _options.Id;
        }
    }

    /// <summary>
    /// What MQTT 5 gives: groups, unless its options say its broker offers none; a will; a
    /// publication refused when no subscriber takes it, PUBACK 0x10, at least once alone; a message's life.
    /// </summary>
    public BrokerCapabilities Capabilities
    {
        get
        {
            var capabilities = BrokerCapabilities.Will | BrokerCapabilities.Expiry;

            if (_options.Groups)
            {
                capabilities |= BrokerCapabilities.Groups;
            }

            if (_options.Delivery == BrokerDelivery.AtLeastOnce)
            {
                capabilities |= BrokerCapabilities.NoSubscriber;
            }

            return capabilities;
        }
    }

    /// <inheritdoc/>
    public BrokerDelivery Delivery
    {
        get
        {
            return _options.Delivery;
        }
    }

    /// <summary>Whether its leg is secure: <c>mqtts</c> or <c>wss</c>, or its broker on the loopback, judged as section 13.4 judges a client's URL.</summary>
    public bool IsSecure
    {
        get
        {
            return _isSecure;
        }
    }

    /// <summary>
    /// The messages it handed its participant at least once that are not settled yet. It falls at the
    /// settle, whose PUBACK goes once each message that came before it is settled ([MQTT-4.6.0-2]); a
    /// message settled once its stop asked its DISCONNECT is not acknowledged, and counts until its
    /// link ends.
    /// </summary>
    public int Unsettled
    {
        get
        {
            return Volatile.Read(ref _unsettled);
        }
    }

    /// <summary>Whether its link is up: its CONNACK read, and neither lost nor asked to stop since.</summary>
    public bool IsLinked
    {
        get
        {
            lock (_gate)
            {
                return _link is { IsUp: true, IsEnded: false, IsStopping: false };
            }
        }
    }

    /// <summary>
    /// The largest payload of a message to <paramref name="topic"/>, its inbox, within its own
    /// Maximum Packet Size, a life counted, whatever the message: what its broker may forward it
    /// with what is left of one (spec 15.30).
    /// </summary>
    public long ReceiveBound(IReadOnlyList<string> topic)
    {
        return MqttPackets.LargestPayload((MqttPackets.TopicOf(topic), _options.MaximumPacketSize), new MqttPublishShape(1, true)) ?? 0;
    }

    /// <summary>
    /// The largest payload of what it publishes to <paramref name="topic"/> within its CONNACK's
    /// Maximum Packet Size, a life counted, or within 268,435,460 bytes where it names none; the last
    /// link's while down (spec 15.30).
    /// </summary>
    public long MaximumPayloadBytes(IReadOnlyList<string> topic)
    {
        long bound;

        lock (_gate)
        {
            bound = _link is { IsUp: true, IsEnded: false } link ? link.PublicationBound : _publicationBound;
        }

        return MqttPackets.LargestPayload((MqttPackets.TopicOf(topic), bound), new MqttPublishShape(QosOf(_options.Delivery), true)) ?? 0;
    }

    /// <summary>
    /// Connects a link that keeps no session (spec 15.26): its CONNECT of Protocol Version 5, Clean
    /// Start 1, Session Expiry 0, Receive Maximum 65,535, Topic Alias Maximum 0, its Maximum Packet
    /// Size and its Keep Alive, its will the GONE given, of QoS 1, RETAIN 0 and Will Delay 0, its User
    /// Name its id, and its Password the one given or its provider's answer, where its certificate
    /// does not authenticate it; settles once its CONNACK said 0x00 with Session Present 0 and a
    /// Maximum QoS that is not 0, a loss after it, before it settles, its link lost and
    /// <see cref="Down"/> told once. A CONNACK of any other code, of Session Present 1 or of Maximum
    /// QoS 0 fails it naming it, a <see cref="IOException"/>, and hands on nothing past it; Session
    /// Present 1 alone is told to its broker, by a DISCONNECT of 0x82; another packet before it, a
    /// DISCONNECT among them, fails it too, naming it; no password nor CONNACK within its connect
    /// timeout, a <see cref="TimeoutException"/>;
    /// a link up already, an <see cref="InvalidOperationException"/>.
    /// </summary>
    public async Task Start(BrokerStart? start = null)
    {
        Link? guarded = null;
        var returned = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var adapters = new GuardedAdapterFactory(new MqttPacketGuardOptions
        {
            MaximumPacketSize = _options.MaximumPacketSize,
            Connected = returned.Task,
            PastMaximum = (size) =>
            {
                // ! its link set before its CONNECT goes, so before any packet is read
                if (guarded is not null)
                {
                    PastMaximum((guarded, size));
                }
            },
            Refused = (sent) =>
            {
                if (guarded is not null)
                {
                    Lost((guarded, new IOException($"the link of {Id} went down: its broker sent {sent}")));
                }
            },
            Ended = (end) =>
            {
                return guarded is null ? Task.CompletedTask : EndedBy(guarded, end);
            },
            Answered = (answer) =>
            {
                if (guarded is not null)
                {
                    Established(guarded, answer);
                }
            },
            Sending = (packet) =>
            {
                if (guarded is not null)
                {
                    Identified(guarded, packet);
                }
            },
            Read = (packet) =>
            {
                if (guarded is not null)
                {
                    Answered(guarded, packet);
                }
            },
            ReadsEnded = () =>
            {
                if (guarded is not null)
                {
                    ReadsEnded(guarded);
                }
            },
            Quiet = () =>
            {
                guarded?.Quiet.TrySetResult();
            },
            CaughtUp = () =>
            {
                return guarded is null ? Task.CompletedTask : CaughtUp(guarded);
            },
            Published = () =>
            {
                if (guarded is not null)
                {
                    Interlocked.Increment(ref guarded.Received);
                }
            },
            PacketWritten = () =>
            {
                if (guarded is not null)
                {
                    Interlocked.Exchange(ref guarded.LastWritten, _platform.GetTimestamp());
                }
            },
            KeepAlive = SecondsOf(_options.KeepAlive),
            ServerKeepAlive = (seconds) =>
            {
                if (guarded is not null)
                {
                    guarded.ServerKeepAlive = seconds;
                }
            },
            Disconnecting = (token) =>
            {
                return guarded is null ? Task.CompletedTask : BeforeDisconnect(guarded, token);
            },
            Disconnected = () =>
            {
                if (guarded is not null)
                {
                    Written(guarded);
                }
            },
            Completing = (completing) =>
            {
                if (guarded is not null)
                {
                    _ = Completed(guarded, completing);
                }
            },
        }, _webSockets);
        var made = new MqttClientFactory().CreateMqttClient(adapters);
        var client = _options.ClientOf?.Invoke(made) ?? made;
        var link = guarded = new Link(client, _platform) { Adapters = adapters, Streams = new RacingStreamProvider(_platform, MqttCloseTimeout) };

        lock (_gate)
        {
            if (_link is { IsEnded: false })
            {
                client.Dispose();

                throw new InvalidOperationException($"the link of {Id} is up already");
            }

            _link = link;
        }

        Listen(link);

        var token = start?.CancellationToken ?? CancellationToken.None;

        // * one connectTimeout from its call: its password's ask, then its CONNACK
        using var timeout = new CancellationTokenSource(_options.ConnectTimeout, _platform);

        // its provider's token, its start's, its timeout's and its stop's, cancelled once its start ends, linked or not
        var asking = _options.PasswordProvider is null ? null : CancellationTokenSource.CreateLinkedTokenSource(token, timeout.Token, link.Life.Token);

        try
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, timeout.Token, link.Life.Token);
            var password = asking is not null && _options.PasswordProvider is { } provider
                ? await BrokerPasswords.Asked(provider, new BrokerPasswordAsk
                {
                    Id = Id,
                    ConnectTimeout = _options.ConnectTimeout,
                    Start = token,
                    Stop = link.Life.Token,
                    Timeout = timeout.Token,
                    Provider = asking.Token,
                })
                : _options.Password;

            // ! stopped as it asked its password: no CONNECT goes
            if (link.IsEnded)
            {
                throw new IOException($"the link of {Id} stopped as it started");
            }

            try
            {
                var connecting = client.ConnectAsync(OptionsOf((start?.Will, password), link), linked.Token);

                // * its receive loop reads past its CONNACK only once that CONNACK put its link up,
                // whatever context this continuation resumes on
                _ = connecting.ContinueWith((connect) =>
                {
                    // ! a start that fails never releases its receive loop, which its client's dispose
                    // ends: nothing past its CONNACK is read (spec 15.26)
                    if (connect.IsCompletedSuccessfully)
                    {
                        if (link.Refusal is { } refused)
                        {
                            // * under a CONNACK of 0x00, told to its broker (MQTT 5.0 §4.13.1)
                            link.IsRefusing = connect.Result is { ResultCode: MqttClientConnectResultCode.Success, IsSessionPresent: true };
                            End((link, null), refused);
                        }
                        else
                        {
                            KeepAlive(link);
                            returned.TrySetResult();
                        }
                    }

                    link.Connected.TrySetResult();
                }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
                await connecting;
            }
            // * a packet its client cannot read, read before its CONNACK or as it: past its own Maximum
            // Packet Size, its CONNACK among them, one it does not read, or a DISCONNECT
            catch (Exception) when (link.Unreadable is not null)
            {
                throw link.Unreadable;
            }
            // * the timeout's, whatever its cancel ended after it: MQTTnet tells the link down as it gives up
            catch (Exception reason) when (timeout.IsCancellationRequested && !token.IsCancellationRequested)
            {
                throw new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"the link of {Id} had no CONNACK within {_options.ConnectTimeout.TotalMilliseconds} ms, its connectTimeout"), reason);
            }
            catch (Exception reason) when (reason is not OperationCanceledException || !token.IsCancellationRequested)
            {
                throw new IOException($"the link of {Id} ended before its CONNACK: {reason.Message}", reason);
            }

            // ! by its CONNACK's refusal alone: one its CONNACK put up may have ended since, by a loss, its
            // down told, or by a stop, and its start succeeds all the same
            if (link.Refusal is { } refusal)
            {
                throw refusal;
            }

            // * what came with its CONNACK read first: a link its broker ended there is lost before its
            // start settles, nothing asked over it (spec 15.21)
            await link.Quiet.Task;
        }
        catch (Exception reason)
        {
            End((link, null), reason);

            // ! what follows it in its caller runs where it settles: never on the thread that ends its link, a stop's own
            // among them, which a caller that waits there for that stop would hold for good
            await Task.CompletedTask.ConfigureAwait(ConfigureAwaitOptions.ForceYielding);

            throw;
        }
        finally
        {
            BrokerPasswords.Release(asking);
        }
    }

    // * its CONNACK as it is read, MQTTnet still connecting: its link up from here, with the bounds it
    // gives, or refused (spec 15.26)
    private void Established(Link link, MqttConnAckPacket answer)
    {
        lock (_gate)
        {
            link.Refusal = RefusalOf(answer);

            if (link.Refusal is not null || link.IsEnded)
            {
                return;
            }

            link.PublicationBound = answer.MaximumPacketSize is > 0 and var maximum ? Math.Min(maximum, MqttPackets.LargestPacketSize) : MqttPackets.LargestPacketSize;
            _publicationBound = link.PublicationBound;
            link.Quota = new MqttSendQuota<Task<MqttClientPublishResult>>(answer.ReceiveMaximum is > 0 and var receiveMaximum ? receiveMaximum : ushort.MaxValue);
            link.IsSharedAvailable = answer.SharedSubscriptionAvailable;
            link.IsUp = true;
        }
    }

    /// <summary>
    /// Holds a subscription to <paramref name="topic"/> of QoS 1, No Local 0, Retain As Published 0
    /// and Retain Handling 2, a group's as its shared subscription; settles once its SUBACK granted
    /// QoS 1, and fails on QoS 0 or 2 granted and on a code of 0x80 or more, whether or not SUBACK's
    /// table names it (spec 15.27); a SUBACK of a code under 0x80 its table does not name, or of a
    /// count of codes other than one, loses its link, which it fails with (spec 15.29). Its filter
    /// is its link's as its SUBSCRIBE goes, so that its stop lets it go whether or not its SUBACK
    /// came, until a SUBACK of 0x80 or more says its broker installed none; one whose SUBACK comes as
    /// its link stops fails with its stop. One whose SUBACK has not come within
    /// <see cref="MqttBrokerAdapterOptions.ConnectTimeout"/> of its call fails, a
    /// <see cref="TimeoutException"/> naming it, its link kept so that no will goes: its UNSUBSCRIBE
    /// goes then, and its request is kept, so that a SUBACK that comes later is read and holds
    /// nothing (spec 15.27). A group its broker offers none of is refused, naming why;
    /// a link down, an <see cref="InvalidOperationException"/>; a topic that is not of tokens, an
    /// <see cref="ArgumentException"/> naming no topic, nothing sent (spec 15.24).
    /// </summary>
    public Task Subscribe(IReadOnlyList<string> topic, BrokerSubscription? subscription = null)
    {
        // ! failed by its broker's refusal as that is read, never behind a continuation of MQTTnet's:
        // its link's loss, read behind that refusal, is told after it (spec 15.27)
        var answer = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        _ = Settle(answer, Subscribing((topic, answer), subscription));

        return answer.Task;
    }

    // what it awaits settled as `asking` settled, unless its broker's refusal failed it first
    private static async Task Settle(TaskCompletionSource answer, Task asking)
    {
        await asking.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        answer.TrySetFromTask(asking);
    }

    private async Task Subscribing((IReadOnlyList<string> Topic, TaskCompletionSource Answer) asking, BrokerSubscription? subscription)
    {
        var (topic, answer) = asking;

        ArgumentNullException.ThrowIfNull(topic);

        // * its caller's misuse, refused as it is asked, naming no topic and sending nothing (spec
        // 15.24)
        if (!BrokerParcels.IsOfTokens(topic))
        {
            throw new ArgumentException(BrokerParcels.SubscriptionNotOfTokens);
        }

        var group = subscription?.Group;

        // ! a group its options say its broker offers none of is a programmer's error, one its
        // broker said it offers none of, the broker's word
        if (group is not null && !_options.Groups)
        {
            throw new ArgumentException($"the adapter of {Id} offers no groups: its options say its broker offers no shared subscription", nameof(subscription));
        }

        var token = subscription?.CancellationToken ?? CancellationToken.None;
        var link = await LinkUp(token).ConfigureAwait(false);

        token.ThrowIfCancellationRequested();

        if (group is not null && !link.IsSharedAvailable)
        {
            throw new IOException($"the broker of {Id} offers no shared subscription: its CONNACK or a SUBACK said so");
        }

        var key = MqttPackets.TopicOf(topic);
        var held = new Held(group is null ? key : MqttPackets.GroupFilterOf((group, topic)), answer);
        var asked = new MqttClientSubscribeOptionsBuilder().WithTopicFilter(new MqttTopicFilterBuilder()
            .WithTopic(held.Filter)
            .WithAtLeastOnceQoS()
            .WithNoLocal(false)
            .WithRetainAsPublished(false)
            .WithRetainHandling(MqttRetainHandling.DoNotSendOnSubscribe)
            .Build()).Build();
        Task<MqttClientSubscribeResult>? subscribing = null;

        lock (_gate)
        {
            // ! its filter its link's before its SUBSCRIBE goes, and that SUBSCRIBE asked under the
            // gate a stop is named under: a stop then finds it, its UNSUBSCRIBE behind it on the
            // link, which its broker reads in their order ([MQTT-3.10.4-2]), or it is refused,
            // nothing sent
            if (Track(link, answer.Task))
            {
                link.Filters[key] = held;
                subscribing = Sent(() =>
                {
                    return link.Client.SubscribeAsync(asked, link.Life.Token);
                });
            }
        }

        if (subscribing is null)
        {
            await EndTold(link, token).ConfigureAwait(false);

            throw new InvalidOperationException($"the link of {Id} is not up");
        }

        // ! its SUBACK read whenever it comes, a late one among them, so that one past its bound
        // holds nothing; its wait alone is bounded
        var answered = SubscribedOf((link, (key, held)), (token, subscribing));

        // ! given up once its packet may have gone: its link retired, so nothing it asked enters another
        using (token.Register(() =>
        {
            Retire(link);
        }))
        {
            try
            {
                await answered.WaitAsync(_options.ConnectTimeout, _platform).ConfigureAwait(false);
            }
            catch (TimeoutException reason)
            {
                LateFailures.Observe(answered);

                // * let go at once, as a filter asked before its SUBACK is: its broker reads that
                // UNSUBSCRIBE after the SUBSCRIBE ([MQTT-3.10.4-2])
                LetGoPastBound((link, (key, held)));

                throw new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"the subscription of {Id} to {held.Filter} had no SUBACK within {_options.ConnectTimeout.TotalMilliseconds} ms, its connectTimeout"), reason);
            }
        }
    }

    // a SUBSCRIBE's SUBACK, whenever it comes: QoS 1 granted, held; of 0x80 or more, its filter its
    // link's no more; any other code a refusal naming it
    private async Task SubscribedOf((Link Link, (string Key, Held Held) Filter) asked, (CancellationToken Token, Task<MqttClientSubscribeResult> Call) subscribing)
    {
        var (link, (key, held)) = asked;
        var subscribed = await Asked((link, subscribing.Token), subscribing.Call).ConfigureAwait(false);
        var code = subscribed.Items.Single().ResultCode;

        // ! its SUBACK come as its link stops: never held, its stop letting it go
        if (link.IsStopping || link.IsEnded)
        {
            await EndTold(link, CancellationToken.None).ConfigureAwait(false);

            throw new IOException(link.Ended?.Message ?? $"the link of {Id} went down");
        }

        if (code == MqttClientSubscribeResultCode.GrantedQoS1)
        {
            return;
        }

        throw Refused((link, key), (held, (int)code));
    }

    // a subscription its broker refused by its SUBACK's code, as its caller is told. Of 0x80 or more,
    // its broker installed none; QoS 0 granted, refused all the same, is one its broker holds, which
    // its stop lets go
    private BrokerDeniedException Refused((Link Link, string Key) refused, (Held Held, int Code) answer)
    {
        if (answer.Code >= MqttPackets.FirstFailure)
        {
            Forget(refused, answer.Held);
        }

        if (answer.Code == (int)MqttClientSubscribeResultCode.SharedSubscriptionsNotSupported)
        {
            refused.Link.IsSharedAvailable = false;
        }

        return new BrokerDeniedException(string.Create(CultureInfo.InvariantCulture, $"the broker of {Id} refused the subscription to {answer.Held.Filter}: 0x{answer.Code:X2}"));
    }

    // a SUBSCRIBE or a PUBLISH as it goes: what its SUBACK answers, or what is unanswered, by its Packet
    // Identifier
    private void Identified(Link link, MqttPacket sent)
    {
        lock (_gate)
        {
            if (sent is MqttPublishPacket or MqttSubscribePacket)
            {
                link.Requests++;
            }

            if (sent is MqttPublishPacket { QualityOfServiceLevel: MqttQualityOfServiceLevel.AtMostOnce })
            {
                // * never answered: its refusal may come at any time after it
                link.FirstUnanswerable = Math.Min(link.FirstUnanswerable, link.Requests);
            }
            else if (sent is MqttPublishPacket publish)
            {
                link.Publishing[publish.PacketIdentifier] = link.Requests;
            }

            if (sent is not MqttSubscribePacket packet)
            {
                return;
            }

            foreach (var (key, held) in link.Filters)
            {
                if (packet.TopicFilters.Any((filter) => { return filter.Topic == held.Filter; }))
                {
                    held.Place = link.Requests;
                    link.Unanswered[packet.PacketIdentifier] = (key, held);
                }
            }
        }
    }

    // an acknowledgement as it is read: a refusal of a subscription fails its caller here, ahead of what
    // is read behind it
    private void Answered(Link link, MqttPacket read)
    {
        int? answer = read switch
        {
            MqttPubAckPacket published => (int)published.ReasonCode,
            MqttSubAckPacket { ReasonCodes: [var granted] } => (int)granted,
            MqttUnsubAckPacket { ReasonCodes: [var letGo] } => (int)letGo,
            _ => null,
        };

        if (answer is null)
        {
            return;
        }

        (string Key, Held Held) answered;

        lock (_gate)
        {
            link.IsRefusalTold = answer == MqttPackets.NotAuthorized;

            if (read is MqttPubAckPacket acknowledged)
            {
                link.Publishing.Remove(acknowledged.PacketIdentifier);
            }

            if (read is not MqttSubAckPacket packet || !link.Unanswered.Remove(packet.PacketIdentifier, out answered) || link.IsStopping || link.IsEnded)
            {
                return;
            }
        }

        if (answer is { } code and >= MqttPackets.FirstFailure)
        {
            answered.Held.Answer.TrySetException(Refused((link, answered.Key), (answered.Held, code)));
        }
    }

    // * a DISCONNECT of 0x87, a request not authorized: its broker's answer to each SUBSCRIBE it
    // leaves without a SUBACK, unless another request may be what it refuses (MQTT 5.0 §3.14.2.1, spec
    // 15.27), a publication sent before the first of them say: its broker answers a SUBSCRIBE before it
    // ends the link for what is behind it. It names none: of several, any may be the one
    private void RefusedByEnd(Link link, Exception ending)
    {
        List<Held> unanswered;

        lock (_gate)
        {
            var first = link.Unanswered.Values.Select((asked) => { return asked.Held.Place; }).DefaultIfEmpty(long.MaxValue).Min();
            var isDoubtful = link.IsRefusalTold || link.FirstUnanswerable < first || link.Publishing.Values.Any((place) => { return place < first; });

            unanswered = link.IsStopping || isDoubtful ? [] : [.. link.Unanswered.Values.Select((asked) => { return asked.Held; })];
        }

        foreach (var held in unanswered)
        {
            var refused = unanswered.Count == 1
                ? $"the subscription to {held.Filter}"
                : string.Create(CultureInfo.InvariantCulture, $"one of the {unanswered.Count} subscriptions it left unanswered, {held.Filter} among them");

            held.Answer.TrySetException(new BrokerDeniedException($"the broker of {Id} refused {refused}: {MqttPackets.DisconnectOf(MqttPackets.NotAuthorized)}", ending));
        }
    }

    // * a subscription past its bound let go by an UNSUBSCRIBE sent at once, its UNSUBACK read
    // whenever it comes and forgetting that subscription's filter alone, its failure observed; on a
    // link that stops or ended, its stop or its end lets it go
    private void LetGoPastBound((Link Link, (string Key, Held Held) Filter) letting)
    {
        var (link, (key, held)) = letting;

        lock (_gate)
        {
            if (link.IsStopping || link.IsEnded)
            {
                return;
            }
        }

        LateFailures.Observe(LeftOf((link, (key, held)), Asked((link, CancellationToken.None), link.Client.UnsubscribeAsync(new MqttClientUnsubscribeOptionsBuilder().WithTopicFilter(held.Filter).Build(), link.Life.Token))));
    }

    /// <summary>
    /// Lets the subscription to <paramref name="topic"/> go, by the filter its SUBSCRIBE named, or
    /// the topic itself where it held none, its UNSUBSCRIBE sent as it is called; settles once its
    /// UNSUBACK came of 0x00, or 0x11 where its broker held none, each PUBLISH its broker sent of it
    /// before then handed on first, its connection carrying both in order ([MQTT-3.10.4-3]); fails
    /// on a code of 0x80 or more, whether or not UNSUBACK's table names it, an
    /// <see cref="IOException"/> naming it, with its link's loss on one under 0x80 it does not name
    /// or of a count of codes other than one (spec 15.29), and with none within
    /// <see cref="MqttBrokerAdapterOptions.ConnectTimeout"/> of its call, a
    /// <see cref="TimeoutException"/> naming it, its link kept so that no will goes (spec 15.27).
    /// Its filter stays its link's until such an UNSUBACK came, a late one among them, so that a
    /// stop meanwhile lets it go too.
    /// </summary>
    public Task Unsubscribe(IReadOnlyList<string> topic)
    {
        var answer = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        _ = Settle(answer, Unsubscribing(topic, answer.Task));

        return answer.Task;
    }

    private async Task Unsubscribing(IReadOnlyList<string> topic, Task answer)
    {
        var link = await LinkUp(CancellationToken.None).ConfigureAwait(false);

        if (!Track(link, answer))
        {
            await EndTold(link, CancellationToken.None).ConfigureAwait(false);

            throw new InvalidOperationException($"the link of {Id} is not up");
        }

        var key = MqttPackets.TopicOf(topic);
        Held? held;

        lock (_gate)
        {
            held = link.Filters.GetValueOrDefault(key);
        }

        var filter = held?.Filter ?? key;

        // ! its request never given up by a token, its link's own but, so that a late UNSUBACK is
        // still read; its wait alone is bounded
        var leaving = LeftOf((link, (key, held)), Asked((link, CancellationToken.None), link.Client.UnsubscribeAsync(new MqttClientUnsubscribeOptionsBuilder().WithTopicFilter(filter).Build(), link.Life.Token)));

        try
        {
            await leaving.WaitAsync(_options.ConnectTimeout, _platform).ConfigureAwait(false);
        }
        catch (TimeoutException reason)
        {
            LateFailures.Observe(leaving);

            throw new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"the subscription of {Id} to {filter} had no UNSUBACK within {_options.ConnectTimeout.TotalMilliseconds} ms, its connectTimeout"), reason);
        }
    }

    // an UNSUBSCRIBE's UNSUBACK, whenever it comes: of 0x00 or 0x11, its filter its link's no more;
    // of 0x80 or more, a refusal naming it
    private async Task LeftOf((Link Link, (string Key, Held? Held) Filter) asked, Task<MqttClientUnsubscribeResult> unsubscribing)
    {
        var (link, (key, held)) = asked;
        var left = await unsubscribing.ConfigureAwait(false);

        // ! MQTTnet hands a PUBLISH on from a queue of its own, and an UNSUBACK at once: its word
        // waits for each PUBLISH its broker sent before it, so that an OPEN matched before the name
        // went reaches its participant first (spec 15.21, 15.31). A caller that awaits it as it asks it
        // hears it behind what those PUBLISH packets posted, and one that awaits it later may not
        await CaughtUp(link).ConfigureAwait(false);

        var code = left.Items.Single().ResultCode;

        if (code is not (MqttClientUnsubscribeResultCode.Success or MqttClientUnsubscribeResultCode.NoSubscriptionExisted))
        {
            throw new IOException(string.Create(CultureInfo.InvariantCulture, $"its broker refused to let the subscription of {Id} to {held?.Filter ?? key} go: UNSUBACK 0x{(int)code:X2}"));
        }

        if (held is not null)
        {
            Forget((link, key), held);
        }
    }

    /// <summary>
    /// Publishes a parcel in one PUBLISH (spec 15.28): of QoS 1 at least once, held to its CONNACK's
    /// Receive Maximum, later ones waiting in their order, <see cref="BrokerPublished.Taken"/> once
    /// its PUBACK came of 0x00 or of none, <see cref="BrokerPublished.NoSubscriber"/> on 0x10, a
    /// <see cref="BrokerDeniedException"/> naming it on a code of 0x80 or more, whether or not PUBACK's table
    /// names it, and its link's loss on one under 0x80 it does not name (spec 15.29); of QoS 0 at
    /// most once, taken as it goes; RETAIN 0, its life in whole seconds rounded up where one is
    /// asked, no other property. One to a topic that is not of tokens is an
    /// <see cref="ArgumentException"/> naming no topic, and one whose packet would pass its CONNACK's
    /// Maximum Packet Size is one too, nothing sent either way; a link down, an
    /// <see cref="InvalidOperationException"/>. Given up while it waits for the quota, it leaves
    /// unsent, its link kept; given up once it may have gone, at either QoS, its link is retired.
    /// </summary>
    public Task<BrokerPublished> Publish(BrokerPublication publication)
    {
        var answer = new TaskCompletionSource<BrokerPublished>(TaskCreationOptions.RunContinuationsAsynchronously);

        _ = Settle(answer, Publishing(publication, answer.Task));

        return answer.Task;
    }

    private static async Task Settle(TaskCompletionSource<BrokerPublished> answer, Task<BrokerPublished> asking)
    {
        await ((Task)asking).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        answer.TrySetFromTask(asking);
    }

    private async Task<BrokerPublished> Publishing(BrokerPublication publication, Task answer)
    {
        ArgumentNullException.ThrowIfNull(publication);

        // * its caller's misuse, refused as it is asked, naming no topic and sending nothing (spec
        // 15.24)
        if (!BrokerParcels.IsOfTokens(publication.Topic))
        {
            throw new ArgumentException(BrokerParcels.PublicationNotOfTokens);
        }

        var token = publication.CancellationToken;
        var link = await LinkUp(token).ConfigureAwait(false);

        token.ThrowIfCancellationRequested();

        var topic = MqttPackets.TopicOf(publication.Topic);
        var qos = QosOf(_options.Delivery);
        var life = SecondsOf(publication.ExpiresAfter);
        var bytes = MqttPackets.PublishBytes((Encoding.UTF8.GetByteCount(topic), publication.Payload.Length), new MqttPublishShape(qos, life is not null));

        // ! counted before it goes: its broker ends the whole link on a packet past its bound
        // ([MQTT-3.2.2-15]), every connection of its participant with it
        if (bytes > link.PublicationBound)
        {
            throw new ArgumentException(string.Create(CultureInfo.InvariantCulture, $"a PUBLISH of {FailureException.ByteCountOf(bytes)}, past its broker's Maximum Packet Size, {FailureException.ByteCountOf(link.PublicationBound)}"));
        }

        var builder = new MqttApplicationMessageBuilder()
            .WithTopic(topic)
            .WithPayload(publication.Payload.ToArray())
            .WithQualityOfServiceLevel(qos == 1 ? MqttQualityOfServiceLevel.AtLeastOnce : MqttQualityOfServiceLevel.AtMostOnce)
            .WithRetainFlag(false);

        if (life is { } seconds)
        {
            builder = builder.WithMessageExpiryInterval(seconds);
        }

        var message = builder.Build();

        if (!Track(link, answer))
        {
            await EndTold(link, token).ConfigureAwait(false);

            throw new InvalidOperationException($"the link of {Id} is not up");
        }

        if (qos == 0)
        {
            var going = Sent(() =>
            {
                return link.Client.PublishAsync(message, link.Life.Token);
            });

            // ! registered once it was asked, as at QoS 1: given up before its packet is written, it
            // may go yet, so its link goes
            using (token.Register(() =>
            {
                Retire(link);
            }))
            {
                await Asked((link, token), going).ConfigureAwait(false);
            }

            return BrokerPublished.Taken;
        }

        var sending = await link.Quota.Enqueue((
            () =>
            {
                return Sent(() =>
                {
                    return link.Client.PublishAsync(message, link.Life.Token);
                });
            },
            token)).ConfigureAwait(false);

        MqttClientPublishResult published;

        try
        {
            using (token.Register(() =>
            {
                Retire(link);
            }))
            {
                published = await Asked((link, token), sending).ConfigureAwait(false);
            }
        }
        finally
        {
            link.Quota.Release();
        }

        var code = (int)published.ReasonCode;

        if (code == (int)MqttClientPublishReasonCode.NoMatchingSubscribers)
        {
            return BrokerPublished.NoSubscriber;
        }

        if (code >= MqttPackets.FirstFailure)
        {
            throw new BrokerDeniedException(string.Create(CultureInfo.InvariantCulture, $"the broker of {Id} refused a publication, PUBACK 0x{code:X2}"));
        }

        return BrokerPublished.Taken;
    }

    /// <summary>
    /// Ends its link once its broker let go of each of its subscriptions, with a DISCONNECT of
    /// 0x00, so that its broker publishes no will (spec 15.26): no new publication taken, what it
    /// was handed to publish before it goes first, each PUBACK awaited, as a graceful close sends
    /// what is queued before its FIN (spec 15.24, RFC 9293 §3.6); then an UNSUBSCRIBE of each
    /// filter its link asked or holds, one filter each, all at once, their UNSUBACKs of 0x00 or
    /// 0x11 awaited together, then the settle of each message it handed on, its PUBACK before its
    /// DISCONNECT, those settled behind one still unsettled at that bound among them; what it was
    /// handed, those UNSUBACKs and those settles within one
    /// <see cref="MqttBrokerAdapterOptions.ConnectTimeout"/> of its call, what has not gone by then
    /// failed; its DISCONNECT within a bound of its own, an UNSUBACK of a code of 0x80 or more that
    /// refuses, or none by then, ending it all the same. It settles within two
    /// <see cref="MqttBrokerAdapterOptions.ConnectTimeout"/>s of its call, though a listener of its
    /// down does not return; one of its messages that does not return holds it. Its link lost before its
    /// DISCONNECT is written ends it at once, no DISCONNECT, its broker publishing its will. Where it
    /// awaits a SUBACK or a PUBACK and its DISCONNECT is not asked yet, its down is told first, what it
    /// awaits then fails with that loss, and it settles last; otherwise no down is told, what is
    /// left fails as stopped, and it settles last too. It waits for no unsubscription its application
    /// asked: one is let go or refused by an UNSUBACK read before that DISCONNECT is asked, and fails at
    /// its own bound or as its link ends otherwise. A packet its client cannot read before its
    /// DISCONNECT is written ends it at once in the same way (spec 15.29); one read after is dropped
    /// and ends nothing. It settles once its broker let go of each subscription of its
    /// link, as its unsubscription lets one go, so that its broker hands it nothing more. Nothing
    /// read once its DISCONNECT is asked is handed on or acknowledged. Over a WebSocket, its close of
    /// 1000 follows its DISCONNECT, and it settles at its broker's end of the connection, within that
    /// DISCONNECT's bound and 5 seconds of its close (RFC 6455 §7.1.1). Over TCP, it ends its writing
    /// once its DISCONNECT is written and settles at its broker's end of the connection, handing
    /// nothing on, within that DISCONNECT's bound and 5 seconds of its write (RFC 9293 §3.6.1).
    /// Nothing where it has none, and nothing sent where its link is down; a later start a new link.
    /// Asked again while it is under way, it settles with it.
    /// </summary>
    public async Task Stop()
    {
        // ! no await below, nor of what a link is asked, resumes on its caller's context: a caller that
        // blocks on its stop, or that pumps no more, would hold that stop for good
        Link? link;
        Link? lost;
        Task? asked;
        var life = CancellationToken.None;
        var stopping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stopped = new InvalidOperationException($"the link of {Id} stopped");

        lock (_gate)
        {
            link = _link is { IsEnded: false } up ? up : null;
            lost = link is null ? _link : null;
            asked = link?.Stopping;

            if (link is not null && asked is null)
            {
                link.Stopping = stopping.Task;

                // ! named before its DISCONNECT goes, which fails what it awaits before its end
                link.IsStopping = true;
                link.Ended = stopped;

                // ! read under its gate while it has not ended: its end disposes its source
                life = link.Life.Token;
            }
        }

        if (link is null)
        {
            // ! a link lost whose down is still being told: its participant, started again behind this
            // stop, would take that down for its next link's
            if (lost is not null)
            {
                await Quietly(lost.Told.Task.WaitAsync(_options.ConnectTimeout, _platform)).ConfigureAwait(false);
            }

            return;
        }

        // ! one stop a link: a second that ran on its own would end the link under the first, whose
        // DISCONNECT would then never go
        if (asked is not null)
        {
            await asked.ConfigureAwait(false);

            return;
        }

        // whether an UNSUBSCRIBE of its let-go failed other than by its bound: its link lost
        var isLost = false;

        try
        {
            // * one connectTimeout from its call: what it was handed, then its broker's let-go, then
            // the settle of what it handed on; and its link's end, a packet its client cannot read
            // among it, ending each wait at once
            using var bounded = new CancellationTokenSource(_options.ConnectTimeout, _platform);
            using var letting = CancellationTokenSource.CreateLinkedTokenSource(bounded.Token, life);

            // * established, its CONNACK read, MQTTnet still connecting: its DISCONNECT goes once that
            // connect returned, so that its broker publishes no will ([MQTT-3.1.2-8])
            if (link.IsUp)
            {
                await Quietly(link.Connected.Task.WaitAsync(letting.Token)).ConfigureAwait(false);
            }

            // * what it was handed goes first, no new publication taken meanwhile: its quota drained,
            // each PUBACK come
            if (link.IsUp && link.Client.IsConnected)
            {
                await Quietly(link.Quota.Drained().WaitAsync(letting.Token)).ConfigureAwait(false);
            }

            // ! after the drain, so that no UNSUBSCRIBE overtakes a CLOSE waiting on the quota, its
            // peer reading no subscriber before its 1001; one filter each, since one packet of
            // every filter may pass its broker's Maximum Packet Size, a Protocol Error that
            // publishes its will
            if (link.IsUp && IsReading(link))
            {
                List<string> filters;

                lock (_gate)
                {
                    filters = [.. link.Filters.Values.Select((held) =>
                    {
                        return held.Filter;
                    }).Distinct(StringComparer.Ordinal)];
                }

                try
                {
                    await Task.WhenAll(filters.Select((filter) =>
                    {
                        // ! its link's client itself: LinkUp refuses a link stopping
                        return Sent(() =>
                        {
                            return link.Client.UnsubscribeAsync(new MqttClientUnsubscribeOptionsBuilder().WithTopicFilter(filter).Build(), letting.Token);
                        });
                    })).WaitAsync(letting.Token).ConfigureAwait(false);
                }
                // ! MQTTnet fails what awaits a link whose reads it cannot go on with before it says
                // that link disconnected, a packet it cannot decode among them (spec 15.29): an
                // UNSUBSCRIBE failed so, or refused as its link is down, is its link lost; one failed
                // as its bound is spent, or its link ended, MQTTnet's timeout, is what follows reads
                catch (Exception reason) when (reason is not OutOfMemoryException)
                {
                    isLost = !letting.IsCancellationRequested;
                }
            }

            // * what its broker sent before its last UNSUBACK is handed on first, MQTTnet dispatching
            // it apart from its reads, and each message handed on is settled, its PUBACK then going
            // before its DISCONNECT ([MQTT-4.3.2-4])
            if (!isLost && IsReading(link))
            {
                await Quietly(CaughtUp(link).WaitAsync(letting.Token)).ConfigureAwait(false);
                await Quietly(Settled(link).WaitAsync(letting.Token)).ConfigureAwait(false);
            }

            // ! a bound of its own: a drain that spent its time leaves its DISCONNECT one, or the
            // broker would read no DISCONNECT and publish its will
            using var timeout = new CancellationTokenSource(_options.ConnectTimeout, _platform);

            if (!isLost && IsMarked(link, timeout.Token))
            {
                var stream = link.Streams.Connected;

                link.Adapters?.WebSocket?.Disconnecting(timeout.Token);
                stream?.Disconnecting(timeout.Token);

                // ! asked at the mark, which ends MQTTnet's Keep Alive, its packet held in
                // BeforeDisconnect; its link's end before that packet is written ends the wait
                var disconnecting = Quietly(link.Client.DisconnectAsync(new MqttClientDisconnectOptionsBuilder().WithReason(MqttClientDisconnectOptionsReason.NormalDisconnection).Build(), timeout.Token));

                await Quietly(disconnecting.WaitAsync(life)).ConfigureAwait(false);

                // ! under its bound, before that bound's source is disposed, which would never end it
                if (stream is not null)
                {
                    await Quietly(stream.Closed.WaitAsync(timeout.Token)).ConfigureAwait(false);
                }
            }
        }
        finally
        {
            IOException? loss;

            lock (_gate)
            {
                loss = link.Loss;
            }

            loss ??= isLost ? new IOException($"the link of {Id} went down") : null;

            // ! one bound for both waits below: a listener of its down may not return, and what its link
            // awaited fails once each listener heard it. That loss is told within the first of its two
            // connectTimeouts, so both end within the second
            using var telling = new CancellationTokenSource(_options.ConnectTimeout, _platform);

            if (loss is null)
            {
                End((link, null), stopped);
            }
            else
            {
                // ! on a thread of its own, since the call that ends its link tells its down; one of the
                // pool's could start past that bound where the pool is busy
                var ending = Task.Factory.StartNew(() =>
                {
                    End((link, new BrokerDown()), loss);
                }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);

                await Quietly(ending.WaitAsync(telling.Token)).ConfigureAwait(false);
            }

            Task[] pending;

            lock (_gate)
            {
                pending = [.. link.Pending];
            }

            await Task.WhenAll(pending).WaitAsync(telling.Token).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            stopping.TrySetResult();
        }
    }

    // * what a stop settles behind: each operation's public task, which its link's end fails
    private bool Track(Link link, Task answer)
    {
        lock (_gate)
        {
            if (link.IsStopping || link.IsEnded)
            {
                return false;
            }

            link.Pending.Add(answer);
        }

        _ = ForgetWhenAnswered(link, answer);

        return true;
    }

    private async Task ForgetWhenAnswered(Link link, Task answer)
    {
        await answer.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);

        lock (_gate)
        {
            link.Pending.Remove(answer);
        }
    }

    // marks its stop's DISCONNECT asked under the bound given, unless its link no longer reads. Sent
    // once MQTTnet says it connected, its CONNACK read, even before its start's continuation counted
    // it up, and never once its link ended or was lost, a packet its client cannot read ending it,
    // which MQTTnet may say connected a moment more
    // ! its link read and marked under one lock: an end told between the two would leave its stop
    // waiting its whole bound for a DISCONNECT no one writes
    private bool IsMarked(Link link, CancellationToken bound)
    {
        CancellationToken? life;

        lock (_gate)
        {
            if (!IsReading(link))
            {
                return false;
            }

            link.IsDisconnecting = true;
            link.Bound = bound;
            life = Acknowledges(link);
        }

        if (life is { } token)
        {
            _ = AcknowledgeInOrder(link, token);
        }

        return true;
    }

    // awaited before a DISCONNECT is written: the acknowledgements under way, whose PUBACKs go first
    // ([MQTT-3.14.4-1]), then its link looked at again, no DISCONNECT begun once it is lost
    // ! a DISCONNECT its stop did not ask passes: that of 0x82, its link ended already
    private async Task BeforeDisconnect(Link link, CancellationToken cancellationToken)
    {
        lock (_gate)
        {
            if (!link.IsDisconnecting)
            {
                return;
            }
        }

        await Acknowledged(link).WaitAsync(cancellationToken).ConfigureAwait(false);

        lock (_gate)
        {
            if (link.IsReadEnded || link.IsEnded)
            {
                throw new IOException($"the link of {Id} went down");
            }
        }
    }

    // told once a DISCONNECT is written, its stop's or that of 0x82: its connection over TCP then
    // closes in stages
    private void Written(Link link)
    {
        lock (_gate)
        {
            if (!link.IsDisconnecting && !link.IsRefusing)
            {
                return;
            }

            link.IsDisconnectWritten = true;
        }

        link.Streams.Connected?.Disconnected();
    }

    // a Maximum Packet Size, a Four Byte Integer no larger than the largest packet MQTT 5 writes
    private static void AssertPacketSize((string Name, long Value) bound)
    {
        if (bound.Value is < 1 or > MqttPackets.LargestPacketSize)
        {
            throw new ArgumentOutOfRangeException(bound.Name, string.Create(CultureInfo.InvariantCulture, $"{bound.Name} is a whole number from 1 to {MqttPackets.LargestPacketSize}, not {bound.Value}"));
        }
    }

    private static int QosOf(BrokerDelivery delivery)
    {
        return delivery == BrokerDelivery.AtLeastOnce ? 1 : 0;
    }

    // a Keep Alive in the whole seconds its CONNECT announces, rounded up, within a Two Byte Integer
    private static ushort SecondsOf(TimeSpan keepAlive)
    {
        return (ushort)Math.Ceiling(keepAlive.TotalSeconds);
    }

    // a life in whole seconds, rounded up, 1 at least, within a Four Byte Integer; none when none
    private static uint? SecondsOf(TimeSpan? life)
    {
        if (life is not { } given)
        {
            return null;
        }

        var seconds = Math.Ceiling(given.TotalSeconds);

        return (uint)Math.Clamp(seconds, 1, uint.MaxValue);
    }

    // what a call started gives, or its throw as a failed task, never a throw into the turn that sends it
    private static Task<T> Sent<T>(Func<Task<T>> call)
    {
        try
        {
            return call();
        }
        catch (Exception reason)
        {
            return Task.FromException<T>(reason);
        }
    }

    // a task whose failure is the link's to find
    private static async Task Quietly(Task task)
    {
        try
        {
            await task.ConfigureAwait(false);
        }
        catch (Exception reason) when (reason is not OutOfMemoryException)
        {
            // its link's end tells what failed
        }
    }

    // the link, up; refused while it is down, so that no library holds what is asked. Up as its
    // CONNACK is read, it takes what it is asked once MQTTnet's connect returned. Its caller's token
    // ends either wait
    private async ValueTask<Link> LinkUp(CancellationToken token)
    {
        Link? link;

        lock (_gate)
        {
            link = _link;
        }

        if (link is { IsUp: true })
        {
            await link.Connected.Task.WaitAsync(token).ConfigureAwait(false);

            lock (_gate)
            {
                if (link is { IsEnded: false, IsStopping: false } && link.Client.IsConnected)
                {
                    return link;
                }
            }

            await EndTold(link, token).ConfigureAwait(false);
        }

        throw new InvalidOperationException($"the link of {Id} is not up");
    }

    // ! a link MQTTnet knows down, or whose end is under way, fails what it is asked once its down was
    // told, as what waits on it is failed, so that its participant judges that failure on a lost link
    // (spec 15.24); where MQTTnet tells no end within a connectTimeout, its link is lost all the same.
    // A caller that gives up waits no more
    private async Task EndTold(Link link, CancellationToken token)
    {
        if (!IsStopping(link))
        {
            await Quietly(link.Told.Task.WaitAsync(_options.ConnectTimeout, _platform, token)).ConfigureAwait(false);
            token.ThrowIfCancellationRequested();
        }

        if (!IsStopping(link))
        {
            End((link, new BrokerDown()), new IOException($"the link of {Id} was lost: its library says it down, and told no end of it"));
        }
    }

    // what a call of a link gives, or why it failed: its link lost, or its own cancel
    private async Task<T> Asked<T>((Link Link, CancellationToken Token) asked, Task<T> call)
    {
        try
        {
            return await call.ConfigureAwait(false);
        }
        catch (Exception reason) when (asked.Token.IsCancellationRequested)
        {
            throw new OperationCanceledException($"what the link of {Id} was asked was given up", reason, asked.Token);
        }
        // ! MQTTnet may fail what waits on a link as it goes down before its end is told, or refuse
        // what is asked once it knows itself down: a lost link all the same, failed once its end was
        // told, its Down raised before, so that its participant, which counts that Down as it is
        // raised, judges what failed of it on a lost link (spec 15.21, 15.24). A packet it cannot
        // decode fails what waits with that packet's violation, before it ends the link
        catch (Exception reason) when (asked.Link.IsEnded || !asked.Link.Client.IsConnected || reason is MqttClientDisconnectedException or MqttClientUnexpectedDisconnectReceivedException or MqttClientNotConnectedException or MqttProtocolViolationException || IsFailedWrite(reason))
        {
            if (IsFailedWrite(reason))
            {
                await Unwritten(asked.Link).ConfigureAwait(false);
            }

            await asked.Link.Told.Task.ConfigureAwait(false);

            throw new IOException(asked.Link.Ended?.Message ?? $"the link of {Id} went down", reason);
        }
    }

    // ! its reads tell the end a failed write is part of; where none does within a connectTimeout, its
    // link is lost all the same, and nothing waits on it for good. A link stopping is left to its
    // stop, whose own bounds end it
    private async Task Unwritten(Link link)
    {
        await Quietly(link.Told.Task.WaitAsync(_options.ConnectTimeout, _platform)).ConfigureAwait(false);

        if (!IsStopping(link))
        {
            End((link, new BrokerDown()), new IOException($"the link of {Id} was lost: a write of its failed"));
        }
    }

    // a PUBCOMP, which no call of its link waits on: a write of it that fails ends its link too
    private async Task Completed(Link link, Task completing)
    {
        try
        {
            await completing.ConfigureAwait(false);
        }
        catch (Exception reason) when (IsFailedWrite(reason))
        {
            await Unwritten(link).ConfigureAwait(false);
        }
        catch (Exception reason) when (reason is not OutOfMemoryException)
        {
            // its link's end tells what failed
        }
    }

    // ! a write that failed is one over a socket's, a stream's or a WebSocket's fault alone: MQTTnet
    // wraps any fault of its send in that type, an encoding's among them, which ends no link. Its
    // types of a link it knows down derive from it, and that link's end is told already or about to be.
    // A cancel its caller did not ask for is one too: ClientWebSocket fails a send so once its read
    // found the connection ended, and MQTTnet a write whose socket was let go of
    private static bool IsFailedWrite(Exception reason)
    {
        return reason is OperationCanceledException
            or (MqttCommunicationException { InnerException: SocketException or IOException or WebSocketException }
                and not (MqttClientDisconnectedException or MqttClientUnexpectedDisconnectReceivedException or MqttClientNotConnectedException));
    }

    // the failure a CONNACK gives its start, in its order: its Reason Code, its Session Present, its Maximum QoS
    private IOException? RefusalOf(MqttConnAckPacket answer)
    {
        // * a code outside MQTT 5's CONNACK table has no name: its code alone
        if (answer.ReasonCode != MqttConnectReasonCode.Success)
        {
            var code = (int)answer.ReasonCode;
            var name = ConnAckNameOf(code);
            var suffix = name is null ? "" : $", {name}";

            return new IOException(string.Create(CultureInfo.InvariantCulture, $"its broker refused the link of {Id}: CONNACK 0x{code:X2}{suffix}"));
        }

        // * Clean Start 1 leaves no session to resume ([MQTT-3.2.2-4])
        if (answer.IsSessionPresent)
        {
            return new IOException($"the broker of {Id} says Session Present 1 under Clean Start 1");
        }

        // * subscriptions of QoS 1 and a will of QoS 1: a broker of Maximum QoS 0 carries neither
        if (answer.MaximumQoS == MqttQualityOfServiceLevel.AtMostOnce)
        {
            return new IOException($"the broker of {Id} says Maximum QoS 0, and its link is of QoS 1");
        }

        return null;
    }

    // a CONNACK's Reason Code's name in MQTT 5.0 §3.2.2.2's Table 3-1, or none
    private static string? ConnAckNameOf(int code)
    {
        return ConnAckNames.GetValueOrDefault(code);
    }

    // the connect's options: one network connection that keeps no session, its id and its means
    private MqttClientOptions OptionsOf((BrokerPublication? Will, string? Password) connect, Link link)
    {
        var (will, password) = connect;
        var held = TlsOf(link);
        var uri = _options.Uri;
        var isTls = uri.Scheme is "mqtts" or "wss";
        var host = uri.Host.Trim('[', ']');
        var builder = new MqttClientOptionsBuilder()
            .WithProtocolVersion(MqttProtocolVersion.V500)
            .WithClientId(Id)
            .WithCleanStart(true)
            .WithSessionExpiryInterval(0)
            .WithReceiveMaximum(ushort.MaxValue)
            .WithTopicAliasMaximum(0)
            .WithMaximumPacketSize((uint)_options.MaximumPacketSize)
            // * kept by its own timer alone, its CONNECT's set as it goes (ReceivingAdapter)
            .WithNoKeepAlive()
            .WithRequestResponseInformation(false)
            .WithTimeout(_options.ConnectTimeout);

        builder = uri.Scheme is "ws" or "wss"
            ? builder.WithWebSocketServer((webSocket) =>
            {
                // * offered and chosen ([MQTT-6.0.0-3], [-4]), set here rather than trusting a default
                webSocket.WithUri($"{uri.GetLeftPart(UriPartial.Authority)}{_target}").WithSubProtocols(["mqtt"]);
            })
                // ! each message one binary frame (spec 15.25): MQTTnet sends a payload as a
                // continuation by default, and Mosquitto 2.1.4 frames what it writes amid one as one
                .WithoutPacketFragmentation()
            : builder.WithTcpServer(host, uri.IsDefaultPort || uri.Port < 0 ? (isTls ? 8883 : 1883) : uri.Port)
                // * its broker's name raced, a localhost name connected to the loopback (spec 13.4)
                .WithStreamProvider(link.Streams);

        // * what its channel over TCP reads; over a WebSocket, its channel's handler speaks its TLS
        if (isTls)
        {
            builder = builder.WithTlsOptions((tls) =>
            {
                // * its server name without a domain's final dot (spec 13.4, RFC 6066 §3)
                tls.UseTls(true).WithTargetHost(UrlHost.TlsServerNameOf(host) ?? host);

                // ! a collection, which the platform presents as its leaf alone, or none, where it
                // builds no chain to the authorities its broker names: its intermediates are its
                // store's (docs/support.md)
                if (held?.Certificates is { } certificates)
                {
                    tls.WithClientCertificates(certificates);
                }

                // ! a handler, never a trust chain: its broker's name, then a chain to its authorities
                // alone, as the AMQP adapter judges
                if (held is { Authorities: not null } trusting)
                {
                    tls.WithCertificateValidationHandler((presented) =>
                    {
                        return trusting.IsTrusted((presented.Certificate, presented.Chain), presented.SslPolicyErrors);
                    }).WithRevocationMode(X509RevocationMode.NoCheck);
                }
            });
        }

        // * its User Name its id, with its Password where it has one; neither under its certificate,
        // which a password never stands beside
        if (_options.Tls?.Certificate is null)
        {
            builder = builder.WithCredentials(Id, password);
        }

        if (will is not null)
        {
            builder = builder
                .WithWillTopic(MqttPackets.TopicOf(will.Topic))
                .WithWillPayload(will.Payload.ToArray())
                .WithWillQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
                .WithWillRetain(false)
                .WithWillDelayInterval(0);
        }

        return builder.Build();
    }

    // what a link's TLS presents and trusts, its key among it, made for that link and let go of at its
    // end: an adapter whose link is down holds its options' text, and no key of the platform's, which
    // Windows writes to a file
    private TlsCredentials? TlsOf(Link link)
    {
        if (_options.Tls is not { } given)
        {
            return null;
        }

        var tls = Tls.CredentialsOf(given);

        lock (_gate)
        {
            // ! its link's end lets go of what the link holds by then: what is read after it is let
            // go of here
            if (!link.IsEnded)
            {
                link.Tls = tls;

                if (link.Adapters is { } adapters)
                {
                    adapters.Tls = tls;
                }

                return tls;
            }
        }

        tls.Dispose();

        throw new IOException($"the link of {Id} stopped");
    }

    // its client's callbacks, each gated by the incarnation it was made for: one of a former does nothing
    private void Listen(Link link)
    {
        link.Client.ApplicationMessageReceivedAsync += (received) =>
        {
            // ! acknowledged by its participant's settle alone, never by the library
            received.AutoAcknowledge = false;

            try
            {
                Take((link, received));
            }
            finally
            {
                HandedOn(link);
            }

            return Task.CompletedTask;
        };
        link.Client.DisconnectedAsync += (disconnected) =>
        {
            // ! a link stopping is lost too until its DISCONNECT is written: its stop ends here, or it
            // waits its whole first bound on a settle no PUBACK can follow
            if (IsUnwritten(link))
            {
                End((link, new BrokerDown()), new IOException($"the link of {Id} was lost: {disconnected.Reason}"));
            }

            return Task.CompletedTask;
        };
        link.Client.InspectPacketAsync += async (inspected) =>
        {
            // ! judged whole, before MQTTnet decodes it, once what came before it was handed on: its
            // end cancels what awaits it before MQTTnet hands that a code, whatever context its caller
            // resumes on
            if (inspected.Direction == MqttPacketFlowDirection.Inbound && MqttPackets.UnreadableOf(inspected.Buffer) is { } words)
            {
                await CaughtUp(link).ConfigureAwait(false);
                Lost((link, new IOException($"the link of {Id} went down: its broker sent {words}")));
            }
        };
    }

    // a packet past its own Maximum Packet Size, a Protocol Error (MQTT 5.0 §3.1.2.11.4, §4.13.1),
    // judged at its Remaining Length by its channel's guard, on MQTTnet's receive loop
    private void PastMaximum((Link Link, long Size) past)
    {
        var (link, size) = past;

        Lost((link, new IOException(string.Create(CultureInfo.InvariantCulture, $"the link of {Id} went down: its broker sent a packet of {FailureException.ByteCountOf(size)}, past its Maximum Packet Size, {FailureException.ByteCountOf(_options.MaximumPacketSize)}"))));
    }

    // its broker's DISCONNECT, or another packet before its CONNACK, on MQTTnet's receive loop, its
    // network connection closed behind it or not (spec 15.26): its start failed, or its link ended,
    // taken over on 0x8E, its guard having waited for each PUBLISH read before it to be handed on
    private Task EndedBy(Link link, MqttPacketEnd end)
    {
        var sent = end.Code is { } code ? MqttPackets.DisconnectOf(code) : "its broker sent another packet first";

        if (end.IsFirst)
        {
            Lost((link, new IOException($"the link of {Id} ended before its CONNACK: {sent}")));

            return Task.CompletedTask;
        }

        // * once its stop's DISCONNECT is written, its broker's ends nothing: its connection's end does
        if (IsUnwritten(link))
        {
            var down = new BrokerDown { IsTakenOver = end.Code == MqttPackets.SessionTakenOver };

            var ending = new IOException(down.IsTakenOver ? $"the link of {Id} was taken over" : $"the link of {Id} was lost: {sent}");

            if (end.Code == MqttPackets.NotAuthorized)
            {
                RefusedByEnd(link, ending);
            }

            End((link, down), ending);
        }

        return Task.CompletedTask;
    }

    // a packet its client cannot read (spec 15.29), on MQTTnet's receive loop, in every phase: its
    // link lost where it was up, its start failed where its CONNACK had not come, its stop ended
    // where it stopped, its down told where it awaits a SUBACK or a PUBACK; never a DISCONNECT
    private void Lost((Link Link, IOException Reason) lost)
    {
        var (link, reason) = lost;

        lock (_gate)
        {
            // ! a link ended already keeps the reason it ended for
            if (!link.IsEnded)
            {
                link.Unreadable = reason;
            }
        }

        End((link, new BrokerDown()), reason);
    }

    // its client's reads ended, told before MQTTnet fails what awaits on that end: a stop then sends
    // no DISCONNECT, MQTTnet saying it connected a moment more
    private void ReadsEnded(Link link)
    {
        IOException? loss = null;

        lock (_gate)
        {
            link.IsReadEnded = true;

            // * kept where its DISCONNECT is not asked yet: MQTTnet tells that end, unless its stop
            // finds first that its link no longer reads, and ends it with this loss
            if (link.IsStopping && IsUnwritten(link))
            {
                link.Loss = new IOException($"the link of {Id} went down");
                loss = link.IsDisconnecting ? link.Loss : null;
            }
        }

        // ! MQTTnet tells no end while the disconnect it was asked is pending: its stop ends here, or
        // it waits its whole bound
        if (loss is not null)
        {
            End((link, new BrokerDown()), loss);
        }
    }

    // whether its link's end is a loss: always where no stop was asked, and at its stop until its
    // DISCONNECT is written or that DISCONNECT's bound is spent
    private bool IsUnwritten(Link link)
    {
        lock (_gate)
        {
            return !link.IsDisconnectWritten && !link.Bound.IsCancellationRequested;
        }
    }

    private bool IsStopping(Link link)
    {
        lock (_gate)
        {
            return link.IsStopping;
        }
    }

    // whether its link still reads: MQTTnet says it connected, its reads did not end, and it did not
    // end
    private bool IsReading(Link link)
    {
        lock (_gate)
        {
            return link.Client.IsConnected && !link.IsReadEnded && !link.IsEnded;
        }
    }

    // a message received, handed on before its PUBACK, which its participant's settle sends, once,
    // on the link it came by alone; one MQTTnet dispatches once its link ended is dropped
    private void Take((Link Link, MqttApplicationMessageReceivedEventArgs Received) taken)
    {
        var (link, received) = taken;
        var message = received.ApplicationMessage;
        var isAcknowledged = message.QualityOfServiceLevel != MqttQualityOfServiceLevel.AtMostOnce;

        if (message.QualityOfServiceLevel == MqttQualityOfServiceLevel.ExactlyOnce)
        {
            Drop((link, received));

            return;
        }

        DeliveryAcknowledgement? acknowledgement = null;

        // ! handed on under its link's hand-on, which its end awaits before it tells its down
        lock (link.Handing)
        {
            lock (_gate)
            {
                // ! nothing read once its stop asked for its DISCONNECT is handed on (spec 15.26)
                if (link.IsEnded || link.IsDisconnecting)
                {
                    return;
                }

                if (isAcknowledged)
                {
                    Interlocked.Increment(ref _unsettled);
                    link.Unsettled += 1;
                    acknowledgement = new DeliveryAcknowledgement(received);
                    link.Acknowledgements.Enqueue(acknowledgement);
                }
            }

            HandOn((link, received), acknowledgement);
        }
    }

    // ! a message of QoS 2, which none of its subscriptions asks: handed on to nobody, its exchange
    // completed, since a broker may send its PUBREL behind a PUBREC that refuses, or keep that one
    // counted against its send quota (spec 15.29); nothing once its stop asked its DISCONNECT
    private void Drop((Link Link, MqttApplicationMessageReceivedEventArgs Received) dropped)
    {
        var (link, received) = dropped;
        CancellationToken life;

        lock (_gate)
        {
            if (link.IsEnded || link.IsDisconnecting)
            {
                return;
            }

            link.Acknowledging += 1;
            life = link.Life.Token;
        }

        _ = Acknowledge((link, received), life);
    }

    // a PUBLISH MQTTnet dispatched, handed on or dropped: each wait for the ones read before it that
    // it completes settles
    private void HandedOn(Link link)
    {
        List<TaskCompletionSource> caught = [];

        lock (_gate)
        {
            link.Dispatched += 1;
            link.Behind.RemoveAll((waiting) =>
            {
                if (waiting.Through > link.Dispatched)
                {
                    return false;
                }

                caught.Add(waiting.Caught);

                return true;
            });
        }

        foreach (var waiting in caught)
        {
            waiting.TrySetResult();
        }
    }

    // settles once MQTTnet dispatched each PUBLISH its link read so far, or once its link ended
    private Task CaughtUp(Link link)
    {
        lock (_gate)
        {
            var through = Interlocked.Read(ref link.Received);

            if (link.IsEnded || link.Dispatched >= through)
            {
                return Task.CompletedTask;
            }

            var caught = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            link.Behind.Add((through, caught));

            return caught.Task;
        }
    }

    // settles once each message its link handed on is settled and its acknowledgement done, or once
    // its link ended
    private Task Settled(Link link)
    {
        lock (_gate)
        {
            if (link.IsEnded || IsSettled(link))
            {
                return Task.CompletedTask;
            }

            link.Settling = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            return link.Settling.Task;
        }
    }

    // under its gate: whether nothing its link handed on is left to acknowledge
    // ! its stop's DISCONNECT marked asked in the lock that reads it, so that no message is handed on
    // between the two, which no PUBACK would follow
    private static bool IsSettled(Link link)
    {
        if (link.Unsettled > 0 || link.Acknowledging > 0)
        {
            return false;
        }

        link.IsDisconnecting = true;

        return true;
    }

    // settles once no acknowledgement of its link is under way, or once its link ended
    private Task Acknowledged(Link link)
    {
        lock (_gate)
        {
            if (link.IsEnded || link.Acknowledging == 0)
            {
                return Task.CompletedTask;
            }

            link.Acknowledged = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            return link.Acknowledged.Task;
        }
    }

    private async Task Acknowledge((Link Link, MqttApplicationMessageReceivedEventArgs Received) acknowledged, CancellationToken life)
    {
        await WriteAcknowledgement(acknowledged, life).ConfigureAwait(false);
        FinishAcknowledging(acknowledged.Link);
    }

    private async Task<bool> WriteAcknowledgement((Link Link, MqttApplicationMessageReceivedEventArgs Received) acknowledged, CancellationToken life)
    {
        var (link, received) = acknowledged;

        try
        {
            // ! off its caller's context, which a stop never waits on
            await received.AcknowledgeAsync(life).ConfigureAwait(false);

            return true;
        }
        catch (Exception reason) when (IsFailedWrite(reason))
        {
            await Unwritten(link).ConfigureAwait(false);
        }
        catch (Exception reason) when (reason is not OutOfMemoryException)
        {
            // its link's end tells what failed
        }

        return false;
    }

    private void FinishAcknowledging(Link link)
    {
        TaskCompletionSource? done;
        TaskCompletionSource? settled;

        lock (_gate)
        {
            link.Acknowledging -= 1;
            done = link.Acknowledging == 0 ? link.Acknowledged : null;
            settled = link.Settling is { } settling && IsSettled(link) ? settling : null;
        }

        done?.TrySetResult();
        settled?.TrySetResult();
    }

    // * one drain per link writes the settled prefix in receive order (MQTT 5.0 §4.6)
    private async Task AcknowledgeInOrder(Link link, CancellationToken life)
    {
        while (true)
        {
            DeliveryAcknowledgement next;

            lock (_gate)
            {
                // * nothing is settled once its DISCONNECT is asked: a message unsettled by then never has
                // its PUBACK, and those settled behind it go
                while (link.IsDisconnecting && link.Acknowledgements.TryPeek(out var left) && !left.IsSettled)
                {
                    link.Acknowledgements.Dequeue();
                }

                if (link.IsEnded || !link.Acknowledgements.TryPeek(out var first) || !first.IsSettled)
                {
                    link.IsAcknowledgingInOrder = false;
                    FinishAcknowledging(link);

                    return;
                }

                next = link.Acknowledgements.Dequeue();
            }

            if (!await WriteAcknowledgement((link, next.Received), life).ConfigureAwait(false))
            {
                // ! a later PUBACK cannot pass a write whose outcome is unknown
                FinishAcknowledging(link);

                return;
            }
        }
    }

    // under its gate: the token its drain starts under, or none where one runs or nothing is to go
    private static CancellationToken? Acknowledges(Link link)
    {
        if (link.IsAcknowledgingInOrder || !link.Acknowledgements.TryPeek(out var first) || (!first.IsSettled && !link.IsDisconnecting))
        {
            return null;
        }

        link.IsAcknowledgingInOrder = true;
        link.Acknowledging += 1;

        return link.Life.Token;
    }

    private void Settle(Link link, DeliveryAcknowledgement acknowledgement)
    {
        CancellationToken? life;

        lock (_gate)
        {
            // ! the delivery belongs to this link, up to its DISCONNECT
            if (link.IsEnded || link.IsDisconnecting)
            {
                return;
            }

            acknowledgement.IsSettled = true;
            Interlocked.Decrement(ref _unsettled);
            link.Unsettled -= 1;
            life = Acknowledges(link);
        }

        if (life is { } token)
        {
            _ = AcknowledgeInOrder(link, token);
        }
    }

    // a message taken, to its participant
    private void HandOn((Link Link, MqttApplicationMessageReceivedEventArgs Received) taken, DeliveryAcknowledgement? acknowledgement)
    {
        var (link, received) = taken;
        var message = received.ApplicationMessage;

        Message?.Invoke(new BrokerMessage(
            new BrokerPublication { Topic = message.Topic.Split('/'), Payload = message.Payload.ToArray() },
            new BrokerMessageOptions
            {
                IsRetained = message.Retain,
                Settle = () =>
                {
                    if (acknowledgement is not null)
                    {
                        Settle(link, acknowledgement);
                    }
                },
            }));
    }

    // its Keep Alive in force, its own or a shorter Server Keep Alive ([MQTT-3.2.2-21]), in the whole
    // seconds its CONNECT announces: a PINGREQ once no packet was written whole for that long (MQTT 5.0
    // §3.1.2.10), and its link lost, no DISCONNECT, once that PINGREQ has had no PINGRESP for half of
    // it, but once its stop asked its DISCONNECT (spec 15.26)
    private void KeepAlive(Link link)
    {
        var own = TimeSpan.FromSeconds(SecondsOf(_options.KeepAlive));
        var told = TimeSpan.FromSeconds(link.ServerKeepAlive);
        var keepAlive = told > TimeSpan.Zero && told < own ? told : own;

        lock (_gate)
        {
            if (link.IsEnded)
            {
                return;
            }

            // ! made under its gate, which its callback takes: it finds itself its link's
            link.Pinger = _platform.CreateTimer((_) =>
            {
                Idle(link, keepAlive);
            }, null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        }

        // * from its CONNECT, its last write yet, however long its CONNACK took
        Idle(link, keepAlive);
    }

    // a Keep Alive's timer due: a PINGREQ where nothing was written for that long, and the timer again
    // for what is left of it otherwise
    private void Idle(Link link, TimeSpan keepAlive)
    {
        lock (_gate)
        {
            // ! once its stop asked its DISCONNECT, that stop's bounds hold the wait, and no PINGRESP
            // is owed
            if (link.IsEnded || link.IsDisconnecting)
            {
                return;
            }

            var left = keepAlive - _platform.GetElapsedTime(Interlocked.Read(ref link.LastWritten));

            if (left > TimeSpan.Zero)
            {
                link.Pinger?.Change(TimeSpan.FromMilliseconds(Math.Ceiling(left.TotalMilliseconds)), Timeout.InfiniteTimeSpan);

                return;
            }
        }

        _ = Task.Run(() =>
        {
            return Ping(link, keepAlive);
        });
    }

    // a PINGREQ and its PINGRESP within half its Keep Alive, then its timer again
    private async Task Ping(Link link, TimeSpan keepAlive)
    {
        try
        {
            using var deadline = new CancellationTokenSource(keepAlive / 2, _platform);

            try
            {
                using var waiting = CancellationTokenSource.CreateLinkedTokenSource(link.Life.Token, deadline.Token);

                await link.Client.PingAsync(waiting.Token);
            }
            // ! judged by its tokens, not by what it throws: MQTTnet's wait may end in its own time-out
            // as in a cancellation
            catch (Exception) when (deadline.IsCancellationRequested && !link.Life.IsCancellationRequested)
            {
                if (!link.IsDisconnecting)
                {
                    End((link, new BrokerDown()), new IOException($"the link of {Id} had no PINGRESP within half its Keep Alive"));
                }

                return;
            }
        }
        catch (Exception reason) when (IsFailedWrite(reason))
        {
            await Unwritten(link);

            return;
        }
        catch (Exception reason) when (reason is not OutOfMemoryException)
        {
            // its link's end tells what failed
            return;
        }

        Idle(link, keepAlive);
    }

    // a filter its broker holds no more, its link's no more, unless a later SUBSCRIBE of its topic
    // recorded its own meanwhile
    private void Forget((Link Link, string Key) forgotten, Held held)
    {
        var (link, key) = forgotten;

        lock (_gate)
        {
            if (link.Filters.TryGetValue(key, out var current) && ReferenceEquals(current, held))
            {
                link.Filters.Remove(key);
            }
        }
    }

    // given up once what it asked may have gone: its link lost, so nothing of it enters another
    private void Retire(Link link)
    {
        End((link, new BrokerDown()), new IOException($"the link of {Id} was retired: what it was asked was given up once it may have gone"));
    }

    // an incarnation's end, once, on a packet past its own Maximum Packet Size as on any other cause:
    // told down where its CONNACK put it up, before or after its start settled, then what it awaits
    // failed, its quota ended, and its client let go of, which closes its
    // network connection without a DISCONNECT
    private void End((Link Link, BrokerDown? Down) ending, Exception reason)
    {
        var (link, down) = ending;
        bool tellLoss;
        List<TaskCompletionSource> behind;

        lock (_gate)
        {
            if (link.IsEnded)
            {
                return;
            }

            link.IsEnded = true;
            link.Quiet.TrySetResult();
            var isAwaitingAcknowledgement = link.Publishing.Count > 0 || link.Unanswered.Values.Any((asked) =>
            {
                return !asked.Held.Answer.Task.IsCompleted;
            });

            tellLoss = link.IsUp && down is not null && IsUnwritten(link)
                && (!link.IsStopping || (!link.IsDisconnecting && isAwaitingAcknowledgement));

            // * a loss its stop does not tell fails nothing in its own words: what is left fails as that
            // stop does, the reason it set as it was asked (spec 15.24)
            reason = link is { IsStopping: true, Ended: { } stopped } && !tellLoss ? stopped : reason;
            link.Ended = reason;

            // * what MQTTnet has not dispatched by its end it never will
            behind = [.. link.Behind.Select((waiting) =>
            {
                return waiting.Caught;
            })];
            link.Behind.Clear();

            // * nor does its stop wait for a settle or an acknowledgement any more
            behind.AddRange(new[] { link.Settling, link.Acknowledged }.OfType<TaskCompletionSource>());
            link.Acknowledgements.Clear();

            Interlocked.Exchange(ref _unsettled, 0);
        }

        // ! a hand-on under way finishes first, and none starts after: nothing of its link reaches
        // its participant once it heard it down, as on the other sides
        lock (link.Handing)
        {
        }

        // * no packet begins once its down is told; its DISCONNECT of 0x82 is one yet
        if (!link.IsRefusing)
        {
            link.Adapters?.WebSocket?.Seal();
            link.Streams.Connected?.Seal();
        }

        // * told first, before Told: its participant counts that Down as it is raised, and judges what
        // fails of the link after it on a lost link (spec 15.24)
        try
        {
            if (tellLoss && down is not null)
            {
                ListenerGuard.Dropping.Tell(Down, down);
            }
        }
        finally
        {
            link.Told.TrySetResult();

            foreach (var waiting in behind)
            {
                waiting.TrySetResult();
            }

            link.Quota.End(new IOException(reason.Message, reason));
            link.Pinger?.Dispose();

            try
            {
                link.Life.Cancel();
            }
            catch (AggregateException)
            {
                // a registration's throw: what it cancelled ended all the same
            }

            // * let go of off this thread: MQTTnet's callback that ended it may be the one running
            _ = Task.Run(async () =>
            {
                if (link.IsRefusing)
                {
                    await RefuseSession(link);
                }

                link.Client.Dispose();
                link.Tls?.Dispose();
                link.Life.Dispose();
            });
        }
    }

    // a Session Present of 1 told to its broker, a DISCONNECT of 0x82, then its connection closed in
    // stages, as a stop's is, 5 seconds at most from its start's failure (spec 15.26)
    private async Task RefuseSession(Link link)
    {
        using var bound = new CancellationTokenSource(MqttCloseTimeout, _platform);
        var stream = link.Streams.Connected;

        link.Adapters?.WebSocket?.Disconnecting(bound.Token);
        stream?.Disconnecting(bound.Token);
        await Quietly(link.Client.DisconnectAsync(new MqttClientDisconnectOptionsBuilder().WithReason(MqttClientDisconnectOptionsReason.ProtocolError).Build(), bound.Token));

        if (stream is not null)
        {
            await Quietly(stream.Closed.WaitAsync(bound.Token));
        }
    }

    // the filter a SUBSCRIBE named, recorded as it goes, an instance of its own, so that what lets
    // it go forgets that one alone
    private sealed class Held(string filter, TaskCompletionSource answer)
    {
        public string Filter { get; } = filter;

        // what its caller awaits, failed by its broker's refusal as that is read
        public TaskCompletionSource Answer { get; } = answer;

        // its SUBSCRIBE's place among its link's requests, once sent
        public long Place { get; set; }
    }

    private sealed class DeliveryAcknowledgement(MqttApplicationMessageReceivedEventArgs received)
    {
        public MqttApplicationMessageReceivedEventArgs Received { get; } = received;

        public bool IsSettled { get; set; }
    }

    // one incarnation: its client, what ends with it, its quota and bounds, and the filters it
    // asked, by topic, each until its broker let it go
    private sealed class Link(IMqttClient client, TimeProvider platform)
    {
        // when the last packet of its was written whole, on its adapter's platform clock
        public long LastWritten = platform.GetTimestamp();

        // its CONNACK's Server Keep Alive, in seconds; 0 where it names none
        public ushort ServerKeepAlive { get; set; }

        // the PUBLISH packets its receive loop read, which MQTTnet dispatches from a queue of its
        // own, and those it dispatched; and what waits for it to dispatch each read before it, by
        // that count
        public long Received;

        public long Dispatched { get; set; }

        public List<(long Through, TaskCompletionSource Caught)> Behind { get; } = [];

        public IMqttClient Client { get; } = client;

        // what a message's hand-on holds, its end awaiting it
        public Lock Handing { get; } = new();

        // whether its client's reads ended, which MQTTnet tells after it failed what awaits on it
        public bool IsReadEnded { get; set; }

        public CancellationTokenSource Life { get; } = new();

        public Dictionary<string, Held> Filters { get; } = new(StringComparer.Ordinal);

        // the SUBSCRIBE and PUBLISH packets it sent, whose count places each in their order
        public long Requests { get; set; }

        // each SUBSCRIBE whose SUBACK has not come, by its Packet Identifier
        public Dictionary<ushort, (string Key, Held Held)> Unanswered { get; } = [];

        // the place of each PUBLISH of QoS 1 whose PUBACK has not come, by its Packet Identifier
        public Dictionary<ushort, long> Publishing { get; } = [];

        // ! the place of its first publication of QoS 0, which nothing answers and its broker may refuse
        // at any time: a DISCONNECT of 0x87 is then no word on a subscription asked behind it
        public long FirstUnanswerable { get; set; } = long.MaxValue;

        // whether the last acknowledgement read was of 0x87, so that a DISCONNECT of 0x87 behind it says
        // again what that one refused
        public bool IsRefusalTold { get; set; }

        // its CONNACK's once it is up, whose Receive Maximum is 65,535 where it names none (MQTT 5.0
        // §3.2.2.3.3); nothing publishes before
        public MqttSendQuota<Task<MqttClientPublishResult>> Quota { get; set; } = new(ushort.MaxValue);

        public long PublicationBound { get; set; } = MqttPackets.LargestPacketSize;

        public bool IsSharedAvailable { get; set; } = true;

        // its CONNACK read, its bounds taken from it, and why its start refuses it otherwise
        public bool IsUp { get; set; }

        public IOException? Refusal { get; set; }

        // settled once its client's connect returned, which takes no call before
        public TaskCompletionSource Connected { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        // settled once what came with its CONNACK is read, or once it ended
        public TaskCompletionSource Quiet { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public bool IsEnded { get; set; }

        public HashSet<Task> Pending { get; } = [];

        // whether its start failed on a Session Present of 1, which its end tells its broker
        public bool IsRefusing { get; set; }

        public bool IsStopping { get; set; }

        // its one stop, which a stop asked again settles with
        public Task? Stopping { get; set; }

        // whether its stop asked for its DISCONNECT: nothing read from then on is handed on
        public bool IsDisconnecting { get; set; }

        // the bound that DISCONNECT is asked under, and whether it is written
        public CancellationToken Bound { get; set; }

        public bool IsDisconnectWritten { get; set; }

        // what its reads ended on before its stop's DISCONNECT was written, which that stop ends it
        // with, so that what it awaited fails with that loss where its down is told
        public IOException? Loss { get; set; }

        // the messages it handed on that are unsettled, and the acknowledgements under way
        public int Unsettled { get; set; }

        public int Acknowledging { get; set; }

        public Queue<DeliveryAcknowledgement> Acknowledgements { get; } = new();

        public bool IsAcknowledgingInOrder { get; set; }

        // its stop's wait for both to come to 0, and that for the acknowledgements alone
        public TaskCompletionSource? Settling { get; set; }

        public TaskCompletionSource? Acknowledged { get; set; }

        // what made its client's adapters, and so its channel over a WebSocket
        public GuardedAdapterFactory? Adapters { get; set; }

        // what its TLS holds, its key among it, let go of at its end
        public TlsCredentials? Tls { get; set; }

        // what connects it over TCP, and so its stream
        public required RacingStreamProvider Streams { get; init; }

        public Exception? Ended { get; set; }

        // its end told, its down first where it was up: what failed of it as it went down settles
        // after it, MQTTnet failing it before its end is told; its stop ends it too, so it comes
        public TaskCompletionSource Told { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        // a packet its client cannot read, set before it ends it, so that its start fails with it,
        // never as a stop's end
        public IOException? Unreadable { get; set; }

        public ITimer? Pinger { get; set; }
    }
}
