using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Security;
using System.Runtime.CompilerServices;
using System.Text;
using Amqp;
using Amqp.Framing;
using Amqp.Handler;
using Amqp.Types;

namespace Bead.Transport.Amqp;

/// <summary>
/// One link of a participant to a broker of AMQP 1.0 that is RabbitMQ 4 (spec 15.32 to 15.38), over
/// AMQPNetLite, as its participant takes it: one network connection opened anew at each start, its
/// container-id the participant's id, authenticated by SASL PLAIN under its id, its password given
/// or asked at each start, or by EXTERNAL under a TLS client certificate, never ANONYMOUS; on it a
/// session for its inbox's receiver, one for each name it serves, and one for each of its two
/// senders, to inboxes and to names, each to the anonymous terminus; its inbox an exclusive queue
/// declared through its broker's management on that connection, so that it ends with it; each
/// publication one message of the profile, counted to its byte before it goes, held to its sender's
/// credit, <c>released</c> read as no subscriber; each message handed on before its
/// <c>accepted</c>, which goes once its participant settled it, with one more credit. AMQPNetLite
/// reconnects nothing, and nothing of a lost link reaches the next: each incarnation is a connection
/// of its own, every late callback of a former one doing nothing. The TypeScript side's adapter over
/// rhea does the same.
/// </summary>
public sealed class AmqpBrokerAdapter : IBrokerAdapter
{
    // how long a connection closes at most once its link ended (spec 15.33)
    private static readonly TimeSpan CloseTimeout = TimeSpan.FromSeconds(5);

    // how long what comes behind a call's failure waits for that call's caller to run: one that blocks its thread
    // there holds it no longer
    private static readonly TimeSpan HearingTimeout = TimeSpan.FromMilliseconds(100);

    // the sessions a connection holds beside its names': its inbox's, its two senders' and its
    // management's while a request is under way (spec 15.33)
    private const int SessionsBesideNames = 4;

    // an OPEN's idle-time-out its library enforces twice over, within the int of milliseconds it counts in
    private static readonly TimeSpan LongestIdleTimeout = TimeSpan.FromMilliseconds(1_073_741_823);

    private readonly AmqpBrokerAdapterOptions _options;
    // * the platform's clock its own bounds of a platform run on: its connect timeout, its stop and
    // its race
    private readonly TimeProvider _platform;
    private readonly bool _isSecure;
    private readonly Lock _gate = new();
    private Incarnation? _link;

    // what it publishes to inboxes and to names is bounded by, the last link's while down, and none before any
    private long _inboxBound = AmqpMessages.LargestBound;
    private long _namesBound = AmqpMessages.LargestBound;
    private int _unsettled;

    // the links each connection draws, so that no two of one connection share a name
    private int _drawn;

    /// <summary>
    /// An adapter of <see cref="AmqpBrokerAdapterOptions.Id"/> to the broker at
    /// <see cref="AmqpBrokerAdapterOptions.Uri"/>, not yet started. A scheme but <c>amqp</c> or
    /// <c>amqps</c>, a certificate in the clear, an id that is no token, or a password refused (a password and
    /// its provider both, either beside a client certificate, neither nor a certificate, or one that is
    /// empty or holds a NUL), is an <see cref="ArgumentException"/>; a bound or a duration out of its
    /// range an <see cref="ArgumentOutOfRangeException"/> naming it. A URL that holds user information
    /// is refused before its scheme is judged, in words that name nothing of it; a password or
    /// its provider over <c>amqp</c> to a host off the loopback last, unless
    /// <see cref="AmqpBrokerAdapterOptions.SecuredElsewhere"/> says its leg is secured elsewhere
    /// (spec 15.33).
    /// </summary>
    public AmqpBrokerAdapter(AmqpBrokerAdapterOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(options.Uri, nameof(options));
        ArgumentNullException.ThrowIfNull(options.Id, nameof(options));

        var idleTimeout = Clocks.AssertHeldWithin((nameof(AmqpBrokerAdapterOptions.IdleTimeout), nameof(AmqpBrokerAdapterOptions.IdleTimeout)), (options.IdleTimeout, LongestIdleTimeout));
        var connectTimeout = Clocks.AssertHeldFinite((nameof(AmqpBrokerAdapterOptions.ConnectTimeout), nameof(AmqpBrokerAdapterOptions.ConnectTimeout)), options.ConnectTimeout);

        if (options.LinkCredit < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(options), string.Create(CultureInfo.InvariantCulture, $"{nameof(AmqpBrokerAdapterOptions.LinkCredit)} is a whole number from 1 to {int.MaxValue}, not {options.LinkCredit}"));
        }

        if (options.MaximumMessageSize is < 1 or > AmqpMessages.LargestBound)
        {
            throw new ArgumentOutOfRangeException(nameof(options), string.Create(CultureInfo.InvariantCulture, $"{nameof(AmqpBrokerAdapterOptions.MaximumMessageSize)} is a whole number from 1 to {AmqpMessages.LargestBound}, not {options.MaximumMessageSize}"));
        }

        if (!BrokerParcels.IsToken(options.Id))
        {
            throw new ArgumentException("an AMQP 1.0 adapter's id is the user its broker authenticates, a token of base64url's alphabet, 1 to 64 characters", nameof(options));
        }

        // * the URL's text, scheme and host are judged before TLS and authentication
        if (BrokerUrls.HoldsUserInformation(options.Uri.OriginalString))
        {
            throw new ArgumentException(BrokerUrls.UserInformationRefusal, nameof(options));
        }

        if (BrokerUrls.SchemeOf(options.Uri.OriginalString) is "ws" or "wss")
        {
            throw new ArgumentException("an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host: no open-source RabbitMQ 4 carries AMQP 1.0 over a WebSocket", nameof(options));
        }

        if (!BrokerUrls.IsWellFormed(options.Uri.OriginalString) || !options.Uri.IsAbsoluteUri || options.Uri.Scheme is not ("amqp" or "amqps"))
        {
            throw new ArgumentException("an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host", nameof(options));
        }

        string host;

        try
        {
            host = TransportSecurity.DialedHost(options.Uri.Host);
        }
        catch (ArgumentException)
        {
            throw new ArgumentException("an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host", nameof(options));
        }

        if (!UrlHost.IsHostName(host))
        {
            throw new ArgumentException("an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host", nameof(options));
        }

        if (Tls.IsGiven(options.Tls) && options.Uri.Scheme is not ("amqps"))
        {
            throw new ArgumentException("an adapter's tls is carried over amqps", nameof(options));
        }

        var tls = Tls.Assert(options.Tls, nameof(options));

        if (BrokerPasswords.RefusalOf((options.Password, options.PasswordProvider is not null), tls?.Certificate is not null) is { } refusal)
        {
            throw new ArgumentException(refusal, nameof(options));
        }

        // * PLAIN's password is one octet at least; ANONYMOUS carries no link (spec 15.33)
        if (options.Password is null && options.PasswordProvider is null && tls?.Certificate is null)
        {
            throw new ArgumentException("an AMQP link authenticates by a password or by its client certificate", nameof(options));
        }

        _options = options with
        {
            Uri = new UriBuilder(options.Uri) { Host = host }.Uri,
            Tls = tls,
            // ! never without end: a link that counts nothing lost waits on a dead connection forever
            IdleTimeout = idleTimeout,
            ConnectTimeout = connectTimeout,
        };
        _isSecure = TransportSecurity.IsSecure((options.Uri.Scheme == "amqps", host));

        // * PLAIN carries its password in the clear unless something beneath it keeps it
        // confidential, judged after its password's other refusals and its host's (spec 15.33)
        if (BrokerPasswords.ClearRefusalOf((options.Password is not null || options.PasswordProvider is not null, _isSecure || options.SecuredElsewhere), "amqps") is { } clear)
        {
            throw new ArgumentException(clear, nameof(options));
        }

#pragma warning disable RS0030 // the platform's clock, read where the stack starts and held there
        _platform = _options.Platform ?? TimeProvider.System;
#pragma warning restore RS0030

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

    /// <summary>Its handles' type, <see cref="TransportTypes.Amqp"/>.</summary>
    public string Type
    {
        get
        {
            return TransportTypes.Amqp;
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
    /// What AMQP 1.0 on RabbitMQ 4 gives: groups, a name's queue its consumers compete on; a
    /// publication <c>released</c> when no queue takes it, at least once alone; a message's life. No
    /// will: AMQP 1.0 has none (spec 15.32).
    /// </summary>
    public BrokerCapabilities Capabilities
    {
        get
        {
            var capabilities = BrokerCapabilities.Groups | BrokerCapabilities.Expiry;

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

    /// <summary>Whether its leg is secure: <c>amqps</c>, or its broker on the loopback, judged as section 13.4 judges a client's URL.</summary>
    public bool IsSecure
    {
        get
        {
            return _isSecure;
        }
    }

    /// <summary>The messages it handed its participant at least once that are not settled yet.</summary>
    public int Unsettled
    {
        get
        {
            return Volatile.Read(ref _unsettled);
        }
    }

    /// <summary>Whether its link is up: its OPEN came and its inbox's receiver attached, and neither stopped nor lost since.</summary>
    public bool IsLinked
    {
        get
        {
            lock (_gate)
            {
                return _link is { IsUp: true, IsStopping: false, IsEnded: false };
            }
        }
    }

    /// <summary>
    /// The largest payload of a message to <paramref name="topic"/>, its inbox, within its own
    /// <see cref="AmqpBrokerAdapterOptions.MaximumMessageSize"/>, a life counted, whatever the
    /// message, as its publisher writes it (spec 15.37).
    /// </summary>
    public long ReceiveBound(IReadOnlyList<string> topic)
    {
        return AmqpMessages.LargestPayload((AmqpMessages.AddressOf(topic), _options.MaximumMessageSize)) ?? 0;
    }

    /// <summary>
    /// The largest payload of what it publishes to <paramref name="topic"/> within its sender ATTACH's
    /// max-message-size, a life counted, or within 4,294,967,295 bytes where it names none; the last
    /// link's while down (spec 15.37).
    /// </summary>
    public long MaximumPayloadBytes(IReadOnlyList<string> topic)
    {
        long bound;

        lock (_gate)
        {
            bound = IsInbox(topic) ? _inboxBound : _namesBound;
        }

        return AmqpMessages.LargestPayload((AmqpMessages.AddressOf(topic), bound)) ?? 0;
    }

    /// <summary>
    /// Opens a link anew (spec 15.33): one network connection, its SASL PLAIN under its id, its
    /// password the one given or its provider's answer, or EXTERNAL under its client certificate, its
    /// OPEN of its id as its container-id, its virtual host as its hostname where it has one and its
    /// idle-time-out; then its two sending sessions, each a sender to the anonymous terminus, whose
    /// ATTACH names what it may publish. A will is an <see cref="ArgumentException"/>: AMQP 1.0 has
    /// none. A connection refused or ended, or a sender refused, before then fails it naming why, an
    /// <see cref="IOException"/>; no password, or none of it, within its connect timeout, a
    /// <see cref="TimeoutException"/>; a link up already, an <see cref="InvalidOperationException"/>.
    /// </summary>
    public Task Start(BrokerStart? start = null)
    {
        var handing = new Handing();
        var started = Starting(start, handing);

        // * as a publication: a stop that fails it settles behind it
        _ = started.ContinueWith(
            (_) =>
            {
                handing.Link?.Started.TrySetResult();
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        return started;
    }

    // a link opened, its start failing off the thread that ends that link
    private async Task Starting(BrokerStart? start, Handing handing)
    {
        if (start?.Will is not null)
        {
            throw new ArgumentException($"the adapter of {Id} offers no will: AMQP 1.0 has none", nameof(start));
        }

        var link = new Incarnation();

        lock (_gate)
        {
            if (_link is { IsEnded: false } or { Stopping: not null })
            {
                throw new InvalidOperationException($"the link of {Id} is up already");
            }

            _link = link;
        }

        handing.Link = link;

        var token = start?.CancellationToken ?? CancellationToken.None;

        // * one connectTimeout from its call: its password's ask, then its OPEN and its sessions
        using var timeout = new CancellationTokenSource(_options.ConnectTimeout, _platform);
        link.StartTimeout = timeout.Token;

        // its provider's token, its start's, its timeout's and its stop's, cancelled once its start ends, linked or not
        var asking = _options.PasswordProvider is null ? null : CancellationTokenSource.CreateLinkedTokenSource(token, timeout.Token, link.Life.Token);

        try
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, timeout.Token, link.Life.Token);
            Sending parcels;
            Sending opens;

            // ! asked outside the connect's own catches, whose words name no password's ask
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

            // ! stopped as it asked its password: no connection is opened
            if (link.IsEnded)
            {
                throw new IOException($"the link of {Id} stopped as it started");
            }

            try
            {
                link.Connection = await Connected((link, password), linked.Token);
                Watch(link);

                // ! fewer than its inbox's, its two sending ones and its management's: no link, since
                // its stop could not ask its inbox's deletion (spec 15.33)
                if (link.ChannelMax + 1 < SessionsBesideNames)
                {
                    throw new IOException(string.Create(CultureInfo.InvariantCulture, $"its broker's channel-max, {link.ChannelMax}, leaves the link of {Id} {link.ChannelMax + 1} sessions, and it takes {SessionsBesideNames}"));
                }

                link.Parcels = SenderOf(new Asking(link, true), link.Life.Token);
                link.Opens = SenderOf(new Asking(link, false), link.Life.Token);

                // * either sender refused fails it at once, whether the other was answered or not
                List<Task<Sending>> attaching = [link.Parcels, link.Opens];

                while (attaching.Count > 0)
                {
                    var answered = await Task.WhenAny(attaching).WaitAsync(linked.Token);

                    attaching.Remove(answered);
                    await answered;
                }

                parcels = await link.Parcels;
                opens = await link.Opens;
            }
            // * the timeout's, whatever its cancel ended after it
            catch (Exception reason) when (timeout.IsCancellationRequested && !token.IsCancellationRequested && (!link.IsEnded || link.EndedAfterStartTimeout))
            {
                throw new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"the link of {Id} had no OPEN and no sessions within {_options.ConnectTimeout.TotalMilliseconds} ms, its connectTimeout"), reason);
            }
            // * its stop's failure, whichever of its ends came first
            catch (Exception reason) when (reason is not (OperationCanceledException or IOException) || (reason is IOException && link.IsStopping) || (reason is OperationCanceledException && !token.IsCancellationRequested))
            {
                throw new IOException(link.Ended?.Message ?? $"the link of {Id} ended before its OPEN and sessions: {reason.Message}", reason);
            }

            lock (_gate)
            {
                // ! lost as it opened: its start fails, and nothing of it reaches the next
                if (link.IsEnded || link.Connection.IsClosed)
                {
                    throw new IOException(link.IsStopping && link.Ended is { } stopped ? stopped.Message : $"the link of {Id} was lost as it opened");
                }

                link.IsOpen = true;
                _inboxBound = parcels.Bound;
                _namesBound = opens.Bound;
            }
        }
        catch (Exception reason)
        {
            End((link, null), reason);

            // ! as a publication its link's end fails: never on that end's thread
            await OffThread();

            throw;
        }
        finally
        {
            BrokerPasswords.Release(asking);
        }
    }

    /// <summary>
    /// Holds a subscription to <paramref name="topic"/> (spec 15.34). Its inbox: declared exclusive,
    /// classic and not durable through its broker's management on its own connection, bound to its
    /// root's exchange by its own name, then read by a receiver on a session of its own; any other
    /// answer, or an end meanwhile, fails it and closes its connection, its inbox ending with it, and
    /// its link is up once its receiver attached. A name: a receiver of its queue on a session of
    /// its own, refused when its ATTACH names no source and a DETACH follows it, when its broker
    /// ends its session, or past what its broker's channel-max leaves the names held and asked, naming
    /// why, its link kept; one not held within its connect timeout of its call, its session's channel,
    /// where an ended session still holds it, its BEGIN and its ATTACH's answer awaited, a
    /// <see cref="TimeoutException"/>, its session ended then or once its BEGIN comes, given no
    /// credit, and its link kept; one under way,
    /// subscribed again, waited for; one whose receiver its broker ended, subscribed again as that
    /// receiver is attached again, held at once (spec 15.33). Each receiver unsettled, first, of no
    /// max-message-size, its credit its own: its inbox's
    /// <see cref="AmqpBrokerAdapterOptions.LinkCredit"/>, a name's 1, and none to a name's receiver
    /// that an unsubscription met as it attached. A name's subscription given up fails, none of its queue's
    /// messages taken, until its credit went; from then on it is held, and succeeds. A departure is an <see cref="ArgumentException"/>,
    /// the adapter offering no will; a link down, an <see cref="InvalidOperationException"/>; a topic
    /// that is not of tokens, an <see cref="ArgumentException"/> naming no topic, nothing attached
    /// (spec 15.24).
    /// </summary>
    public Task Subscribe(IReadOnlyList<string> topic, BrokerSubscription? subscription = null)
    {
        var refusing = new Refusing();

        // ! failed by its broker's refusal before a loss read behind it is told, though what carries that
        // refusal here has not run yet (spec 15.21, 15.24)
        _ = Subscribing(topic, (refusing, subscription)).ContinueWith(
            (done) =>
            {
                refusing.Told.TrySetFromTask(done);

                lock (_gate)
                {
                    refusing.Link?.Refusals.Remove(refusing);
                    refusing.Link?.Subscribing.Remove(refusing.Told.Task);
                }
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        return refusing.Told.Task;
    }

    private async Task Subscribing(IReadOnlyList<string> topic, (Refusing Refusing, BrokerSubscription? Subscription) asked)
    {
        var (refusing, subscription) = asked;

        ArgumentNullException.ThrowIfNull(topic);

        // * its caller's misuse, refused as it is asked, naming no topic and attaching nothing (spec
        // 15.24)
        if (!BrokerParcels.IsOfTokens(topic))
        {
            throw new ArgumentException(BrokerParcels.SubscriptionNotOfTokens);
        }

        if (topic is [_, "d", ..])
        {
            throw new ArgumentException($"the adapter of {Id} offers no will, so no departure to read: AMQP 1.0 has none", nameof(topic));
        }

        var token = subscription?.CancellationToken ?? CancellationToken.None;
        var link = await LinkOpen(token);

        token.ThrowIfCancellationRequested();

        refusing.Link = link;

        lock (_gate)
        {
            link.Subscribing.Add(refusing.Told.Task);
        }

        var naming = new Naming(link, refusing);

        await (IsInbox(topic) ? SubscribeInbox((naming, topic), token) : SubscribeName((naming, topic), token));
    }

    // * a name: a receiver of its queue on a session of its own; one held, subscribed again, held at
    // once, and one met under way waited for, held once its ATTACH named its source
    private async Task SubscribeName((Naming Naming, IReadOnlyList<string> Topic) subscribing, CancellationToken token)
    {
        var (naming, topic) = subscribing;
        var link = naming.Link;
        var key = AmqpMessages.TopicOf(topic);
        TaskCompletionSource<Receiving> attached;

        while (true)
        {
            Task<Receiving> pending;
            bool isMet;

            lock (_gate)
            {
                // * one attached again after its broker ended it is held all the same
                if (link.Names.ContainsKey(key) || link.Reattachments.ContainsKey(key))
                {
                    return;
                }

                if (!link.Pending.TryGetValue(key, out var under))
                {
                    // ! a session each name: one past what its broker's channel-max leaves beside the
                    // inbox's, the senders' and the management's is refused before it begins one, a
                    // name let go counted no more
                    var asked = link.Pending.Keys.Count((pending) =>
                    {
                        return !link.LetGo.Contains(pending);
                    });

                    if (link.Names.Count + asked + link.Reattachments.Count + SessionsBesideNames > link.ChannelMax)
                    {
                        throw new IOException(string.Create(CultureInfo.InvariantCulture, $"its broker's channel-max, {link.ChannelMax}, leaves the link of {Id} no session for its name {key}: it serves {link.Names.Count} names"));
                    }

                    attached = new TaskCompletionSource<Receiving>(TaskCreationOptions.RunContinuationsAsynchronously);
                    link.LetGo.Remove(key);
                    link.Pending[key] = attached.Task;

                    break;
                }

                pending = under;
                isMet = link.LetGo.Contains(key);
            }

            // ! one an unsubscription met before this came, or one given up, is never held: the name
            // is then subscribed anew; any other's outcome is this one's
            Receiving joined;

            try
            {
                joined = await Asked((link, token), pending);
            }
            catch (OperationCanceledException) when (!token.IsCancellationRequested && !link.IsEnded)
            {
                continue;
            }
            catch (Exception reason) when (reason is not OutOfMemoryException && isMet && !token.IsCancellationRequested && !link.IsEnded)
            {
                continue;
            }

            if (!isMet)
            {
                // * the one it joined an unsubscription met as it attached: so is this one
                if (joined.IsLetGo)
                {
                    throw LetGoAsItAttached(key);
                }

                return;
            }
        }

        bool isLetGo;
        var isMissed = false;

        // ! held, or refused, within its connect timeout: past it, it fails, its session ended, and
        // its link kept (spec 15.34). Its sources outlive this call, given up by its caller as they
        // cancel, until its receiver's call ends
        var bound = new CancellationTokenSource(_options.ConnectTimeout, _platform);
        var asking = CancellationTokenSource.CreateLinkedTokenSource(token, bound.Token);
        var receiverOf = ReceiverOf((naming, topic, key, Again: null), asking.Token);

        _ = receiverOf.ContinueWith(
            (_) =>
            {
                asking.Dispose();
                bound.Dispose();
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        try
        {
            var receiving = await Attached((link, token), receiverOf);

            lock (_gate)
            {
                // ! nor held by a stop under way, which fails each subscription awaiting its ATTACH (spec 15.33). One
                // given its credit before that stop was asked is held: its stop detaches it as any other
                if (link.IsEnded || (link.IsStopping && !receiving.IsCredited && !link.LetGo.Contains(key)))
                {
                    throw new IOException(link.Ended?.Message ?? $"the link of {Id} went down");
                }

                link.Pending.Remove(key);

                // ! one an unsubscription met as it attached is never held: that unsubscription lets it
                // go. Nor is one its broker ended as it attached: its reattachment holds the name
                isLetGo = link.LetGo.Contains(key);

                if (isLetGo)
                {
                    receiving.IsLetGo = true;
                }
                else if (!receiving.IsEnded)
                {
                    link.Names[key] = receiving;
                    isMissed = link.IsDetaching;
                }
            }

            // ! its stop took the names it detaches already: detached here, so that its broker hands it nothing more
            if (isMissed)
            {
                receiving.End.Close(receiving.Receiver);
            }

            // * its receiver to the unsubscription that met it, which lets it go
            attached.TrySetResult(receiving);
        }
        catch (Exception reason)
        {
            lock (_gate)
            {
                link.Pending.Remove(key);
            }

            // * past its bound, not its caller's: its session ended as it gave up, and its link kept
            if (bound.IsCancellationRequested && !token.IsCancellationRequested && !link.IsEnded && reason is OperationCanceledException)
            {
                var timeout = new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"the subscription of {Id} to {key} was not held within {_options.ConnectTimeout.TotalMilliseconds} ms, its connectTimeout{UnfreedOf(reason)}"), reason);

                attached.TrySetException(timeout);

                throw timeout;
            }

            // ! its link found ended here, which may still tell its loss: heard down first (spec 15.21, 15.24)
            if (link.IsEnded)
            {
                await link.Told.Task;
            }

            attached.TrySetException(reason);

            throw;
        }

        // * the subscription an unsubscription met fails once its ATTACH is answered (spec 15.34)
        if (isLetGo)
        {
            throw LetGoAsItAttached(key);
        }
    }

    // ! a name's receiver, held though its call is given up once its credit went: its broker may hand it a message
    // from then on, which nobody would take, or answer, for a subscription that failed
    private async Task<Receiving> Attached((Incarnation Link, CancellationToken Token) asked, Task<Receiving> receiverOf)
    {
        try
        {
            return await Asked(asked, receiverOf);
        }
        catch (OperationCanceledException)
        {
            await ((Task)receiverOf).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);

            if (receiverOf.IsCompletedSuccessfully)
            {
                return await receiverOf;
            }

            throw;
        }
    }

    /// <summary>
    /// Lets the subscription to <paramref name="topic"/> go (spec 15.34). A name's within its connect
    /// timeout: once what it handed on was settled, none handed on after, and its receiver's DETACH
    /// came, its session then ended; past that bound its link is lost, an <see cref="IOException"/>,
    /// unless its stop is under way: that stop ends the link, and what it was handed still goes.
    /// One whose link ends before that DETACH came fails with that end, an <see cref="IOException"/>
    /// too, once a loss was told (spec 15.24).
    /// A name's subscription under way, once its ATTACH is answered, given no credit and never held.
    /// A name its broker ended, attached again and given no credit yet, at once, its session ended
    /// (spec 15.33). Its inbox once its broker's management deleted it, answered 200 within its
    /// connect timeout, what comes meanwhile handed on and credited, its receiver detached with it,
    /// which tells no loss; a refusal an <see cref="IOException"/>, and no answer within it a
    /// <see cref="TimeoutException"/>, its inbox still held. A link down, an
    /// <see cref="InvalidOperationException"/>. A name's let-go past its bound fails before its link
    /// is told lost for it, so that what let it go reads that bound passed, never a loss of its link
    /// (spec 15.21).
    /// </summary>
    public Task Unsubscribe(IReadOnlyList<string> topic)
    {
        var settled = new TaskCompletionSource();
        var losing = new Losing();

        // ! settled with its continuations run as it settles, each queued where it awaits it, and heard once they
        // ran: what hears its link lost, or its stop, behind it hears its failure first. Never on the thread that
        // ends its link, its stop's own, which a caller waiting for that stop would hold for good
        _ = Unsubscribing((topic, losing)).ContinueWith(
            (done) =>
            {
                if (losing.Lost is { } lost)
                {
                    _ = Lose(lost, losing.Heard.Task);
                }

                // ! one that no end of its link fails is awaited by no stop: its caller may keep its thread, or stop
                // its adapter there
                Forget(losing, isHeard: false);

                // ! as it ended: one given up is never told let go
                settled.SetFromTask(done);
                Forget(losing, isHeard: true);
                losing.Heard.TrySetResult();
            },
            CancellationToken.None,
            TaskContinuationOptions.None,
            TaskScheduler.Default);

        return settled.Task;
    }

    // ! a link lost by a let-go past its bound, told once that let-go's failure was heard, and no later for a caller
    // that blocks there: it may wait for what waits for that loss, another let-go say
    private async Task Lose((Incarnation Link, IOException Reason) lost, Task heard)
    {
        await heard.WaitAsync(HearingTimeout, _platform).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        End((lost.Link, new BrokerDown()), lost.Reason);
    }

    // its unsubscription, a name's let-go past its bound leaving its link's end to its caller
    private async Task Unsubscribing((IReadOnlyList<string> Topic, Losing Losing) unsubscribing)
    {
        var (topic, losing) = unsubscribing;

        ArgumentNullException.ThrowIfNull(topic);

        var link = await LinkOpen(CancellationToken.None);
        var key = AmqpMessages.TopicOf(topic);

        Hold((link, losing));

        if (IsInbox(topic))
        {
            await UnsubscribeInbox((link, key), CancellationToken.None);

            return;
        }

        Receiving? receiving;
        Task<Receiving>? pending = null;
        var isReattaching = false;
        Receiving? reattached = null;

        lock (_gate)
        {
            link.LetGo.Add(key);

            // * let go as it is asked: none handed on after, and its receiver's end that follows no loss
            if (link.Names.Remove(key, out receiving))
            {
                receiving.IsLetGo = true;
            }

            // ! its reattachment let go whether or not the names held it too
            if (link.Reattachments.Remove(key, out var again))
            {
                isReattaching = true;
                again.IsLetGo = true;
                reattached = again.Receiving;

                if (reattached is not null)
                {
                    reattached.IsLetGo = true;
                }
            }
            else if (receiving is null)
            {
                link.Pending.TryGetValue(key, out pending);
            }

            // * its session waits for a channel still: nothing of it to end, given up at once
            link.Channels.Leave(key, LetGoAsItAttached(key));
        }

        // ! a name attached again, given no credit yet, so that nothing of it was handed on: let go at
        // once, its session ended whether or not its ATTACH was answered, and never given credit. A
        // session that sent its END still reads what its broker sent before it, a late ATTACH among
        // it (AMQP 1.0 §2.5.5)
        if (isReattaching)
        {
            reattached?.End.Close(reattached.Session);

            if (receiving is null)
            {
                return;
            }
        }

        // * a subscription under way, met: never held, and let go once its ATTACH is answered
        if (pending is not null)
        {
            try
            {
                receiving = await Asked((link, CancellationToken.None), pending);
            }
            catch (Exception reason) when (reason is not OutOfMemoryException && !link.IsEnded)
            {
                // refused or given up: nothing is held to let go
                return;
            }
        }

        if (receiving is not null)
        {
            await LetGo((link, receiving), losing);
        }
    }

    // * held with its link until it settles, so that a stop settles behind it
    private void Hold((Incarnation Link, Losing Losing) holding)
    {
        var (link, losing) = holding;

        losing.Link = link;

        lock (_gate)
        {
            link.Leaving.Add(losing.Heard.Task);
        }
    }

    // * a let-go its link's stop awaits no longer: once its caller heard it, or, that link up and not stopping, as
    // it settles
    private void Forget(Losing losing, bool isHeard)
    {
        lock (_gate)
        {
            if (losing.Link is { } link && (isHeard || (!link.IsEnded && !link.IsStopping)))
            {
                link.Leaving.Remove(losing.Heard.Task);
            }
        }
    }

    // * a name let go within its connect timeout: its DETACH once what its receiver handed on was
    // settled, then its session ended once its broker answered it; past that bound, its link lost,
    // which `losing` holds for its caller to end once it failed
    private async Task LetGo((Incarnation Link, Receiving Receiving) letting, Losing losing)
    {
        var (link, receiving) = letting;
        using var timeout = new CancellationTokenSource(_options.ConnectTimeout, _platform);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, link.Life.Token);

        Drain(receiving);

        try
        {
            // ! what it handed on is settled before its DETACH goes: one detached unsettled goes back
            // to its queue, and an OPEN whose connection its server took and has since closed would be
            // answered anew, its pair gone
            await receiving.Drained.WaitAsync(linked.Token);

            var detached = AmqpEndpoints.EndOf(receiving.Receiver);

            receiving.End.Close(receiving.Receiver);
            await detached.WaitAsync(linked.Token);
        }
        catch (OperationCanceledException reason)
        {
            if (receiving.End.Said is null)
            {
                var bound = string.Create(CultureInfo.InvariantCulture, $"it let the name {receiving.Queue} go within no {_options.ConnectTimeout.TotalMilliseconds} ms, its connectTimeout");

                lock (_gate)
                {
                    // ! no loss under a stop, whose own bound ends that link: what it was handed still goes
                    if (!link.IsEnded && link.IsStopping)
                    {
                        throw new IOException($"the link of {Id} stopped: {bound}", reason);
                    }

                    // ! one let-go owns the bound. Its result settles before End tells that loss.
                    if (!link.IsEnded && !link.IsLetGoLost)
                    {
                        var words = $"the link of {Id} was lost: {bound}";
                        var lost = new IOException(words, reason);
                        link.IsLetGoLost = true;
                        losing.Lost = (link, lost);

                        throw new IOException(words, new BrokerParticipant.NameReleaseTimeout(words, reason));
                    }
                }

                await link.Told.Task;
            }
        }

        // ! ended with its link, no DETACH nor END of its broker's read: this let-go fails with that link, once its
        // loss is told (spec 15.24, 15.34)
        if (receiving.End.Said is null && await LossOf((link, new IOException("its connection ended"))) is { } gone)
        {
            throw gone;
        }

        receiving.End.Close(receiving.Session);
        Forget((link, receiving));
    }

    // * an inbox, deleted by its broker's management within its connect timeout, or until `token` gives it up,
    // handing on and crediting what comes meanwhile: its receiver's DETACH that follows is no loss
    private async Task UnsubscribeInbox((Incarnation Link, string Queue) inbox, CancellationToken token)
    {
        var (link, key) = inbox;
        Receiving? receiving;

        lock (_gate)
        {
            receiving = link.Inbox;

            if (receiving is not null)
            {
                receiving.Deletions += 1;
            }
        }

        try
        {
            await Deleted((link, key), token);
        }
        catch
        {
            // * its deletion refused, its inbox still held: its end is its link lost again, unless another deletion
            // of it is under way
            lock (_gate)
            {
                if (receiving is not null)
                {
                    receiving.Deletions -= 1;
                }
            }

            throw;
        }

        lock (_gate)
        {
            if (link.Inbox == receiving)
            {
                link.Inbox = null;
            }
        }

        if (receiving is not null)
        {
            // * its messages end with it: its receiver and its session ended at once, where its broker did not
            receiving.End.Close(receiving.Receiver);
            receiving.End.Close(receiving.Session);
            Forget((link, receiving));
        }
    }

    // an inbox deleted through its broker's management, answered 200 within its connect timeout, or until `token`
    // gives it up
    private async Task Deleted((Incarnation Link, string Queue) deleting, CancellationToken token)
    {
        var (link, key) = deleting;
        var began = _platform.GetTimestamp();

        using var timeout = new CancellationTokenSource(_options.ConnectTimeout, _platform);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, link.Life.Token, token);

        try
        {
            var management = await Asked((link, CancellationToken.None), Managed(link, LostFirst((link, linked.Token))));

            try
            {
                var deleted = await Asked((link, CancellationToken.None), management.Request(("DELETE", $"/queues/{Uri.EscapeDataString(key)}"), null, linked.Token));

                if (deleted.Status != "200")
                {
                    throw new IOException($"its broker refused to delete the inbox {key} of {Id}: {deleted.Said}");
                }
            }
            finally
            {
                // ! within what its own bound leaves: a stop settles behind it, and never grows by it
                var left = _options.ConnectTimeout - _platform.GetElapsedTime(began);

                await management.Close((left > TimeSpan.Zero && !token.IsCancellationRequested ? left : TimeSpan.Zero, _platform));
            }
        }
        // * its own bound's word, at a stop too, where what gave it up is told as that stop's, and where its link
        // ended just behind that bound
        catch (Exception reason) when (timeout.IsCancellationRequested && (reason is OperationCanceledException || (!link.IsEnded && reason.InnerException is OperationCanceledException)))
        {
            throw new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"the broker of {Id} answered the deletion of {key} within no {_options.ConnectTimeout.TotalMilliseconds} ms, its connectTimeout"), reason);
        }
    }

    /// <summary>
    /// Publishes a parcel as one message of format 0 (spec 15.35): to an inbox on its sender to
    /// inboxes, to a name on its sender to names; unsettled at least once, held to its sender's
    /// credit, later ones waiting in their order, <see cref="BrokerPublished.Taken"/> once
    /// <c>accepted</c>, <see cref="BrokerPublished.NoSubscriber"/> on <c>released</c>, a
    /// <see cref="BrokerDeniedException"/> on any other outcome and on its session's end or its
    /// sender's, an <see cref="IOException"/> on its stop, one asked as its session ends going on
    /// the next; settled at most once, taken as it goes; its life, in whole milliseconds rounded up,
    /// its header's ttl where one is asked. One to a topic that is not of tokens is an
    /// <see cref="ArgumentException"/> naming no topic, and one past its sender ATTACH's
    /// max-message-size is one too, nothing sent either way; a link down, an
    /// <see cref="InvalidOperationException"/>. Its session, begun anew where the last ended, has
    /// its sender attached within one connect timeout, past which its link is lost and it fails
    /// with that loss (spec 15.34). Given up while it waits for credit or for its session, it
    /// leaves unsent; given up once sent, its outcome is not read; either way its link is
    /// kept.
    /// </summary>
    public Task<BrokerPublished> Publish(BrokerPublication publication)
    {
        var handing = new Handing();
        var published = Handed(publication, handing);

        // ! counted until it settled, ahead of what follows it in its caller: a stop that fails it settles behind it,
        // and waits for none of that caller's code
        _ = published.ContinueWith(
            (_) =>
            {
                handing.Link?.Answered();
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        return published;
    }

    // a publication asked: counted by its link from its hand-over, and settled off the thread that ends that link
    // ! its outcome read on no context of its caller's: its stop awaits it, and a caller that blocks its one thread on
    // that stop would hold it back for all that stop's bound
    private async Task<BrokerPublished> Handed(BrokerPublication publication, Handing handing)
    {
        ArgumentNullException.ThrowIfNull(publication);

        // * its caller's misuse, refused as it is asked, naming no topic and sending nothing (spec
        // 15.24)
        if (!BrokerParcels.IsOfTokens(publication.Topic))
        {
            throw new ArgumentException(BrokerParcels.PublicationNotOfTokens);
        }

        var link = await LinkOpen(publication.CancellationToken);

        publication.CancellationToken.ThrowIfCancellationRequested();

        // * counted from its hand-over to its outcome, which its link's stop awaits (spec 15.24)
        link.Handed();
        handing.Link = link;

        try
        {
            return await Publishing(link, publication).ConfigureAwait(false);
        }
        finally
        {
            // ! what follows it in its caller runs where it settles: off the thread that ends its link, a stop's own
            // among them, which a caller that waits there for that stop, or for another call, would hold for good
            if (link.IsEnded)
            {
                await OffThread();
            }
        }
    }

    // what follows it run by the pool
    private static ConfiguredTaskAwaitable OffThread()
    {
        return Task.CompletedTask.ConfigureAwait(ConfigureAwaitOptions.ForceYielding);
    }

    // a publication handed over: sent on its sender once that one began, and its outcome read
    private async Task<BrokerPublished> Publishing(Incarnation link, BrokerPublication publication)
    {
        var token = publication.CancellationToken;
        var isInbox = IsInbox(publication.Topic);
        var address = AmqpMessages.AddressOf(publication.Topic);
        var ttl = MillisecondsOf(publication.ExpiresAfter);
        var bytes = AmqpMessages.MessageBytes((Encoding.UTF8.GetByteCount(address), publication.Payload.Length), ttl is not null);
        var published = new TaskCompletionSource<BrokerPublished>(TaskCreationOptions.RunContinuationsAsynchronously);
        var sending = await Asked((link, token), SendingOf((link, isInbox))).ConfigureAwait(false);
        var isBegunAgain = false;
        Message message;

        while (true)
        {
            // ! counted before it goes: its broker ends the whole session on a message past its bound,
            // every publication on it with it
            if (bytes > sending.Bound)
            {
                throw new ArgumentException(string.Create(CultureInfo.InvariantCulture, $"a message of {FailureException.ByteCountOf(bytes)}, past its sender's max-message-size, {FailureException.ByteCountOf(sending.Bound)}"));
            }

            message = AmqpMessages.MessageOf((address, publication.Payload), ttl);

            try
            {
                var asked = sending;

                using (sending.End.Writing())
                {
                    asked.Sender.Send(message, null, (_, _, outcome, _) =>
                    {
                        Read((link, asked, isInbox), (outcome, published));
                    }, null);
                }

                break;
            }
            // ! its broker's END or DETACH read once the sender was chosen: refused with nothing sent.
            // It came after the end, so the next session carries it (spec 15.33), once; never on a link
            // stopping or lost, whose end is its own
            catch (AmqpException) when (!isBegunAgain && sending.End.Said is not null && !link.IsStopping && !link.IsEnded)
            {
                isBegunAgain = true;
            }
            // ! nor one its connection's end met as it was written, on a transport that end closed
            catch (Exception reason) when (reason is AmqpException or ObjectDisposedException)
            {
                throw await LossOf((link, sending.End.Said is null ? CutOf(reason) : reason)).ConfigureAwait(false) ?? new BrokerDeniedException($"{SessionEndOf(isInbox)}: {sending.End.Said}", reason);
            }

            sending = await Asked((link, token), SendingOf((link, isInbox))).ConfigureAwait(false);
        }

        try
        {
            return await Asked((link, token), published.Task).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            Unsent(sending, message);

            throw;
        }
    }

    /// <summary>
    /// Ends its link with no error (spec 15.33), within one connect timeout of its call: no new
    /// publication taken, what it was handed to publish before it goes first, sent as its credit
    /// comes and each outcome awaited, as a graceful close sends what is queued before its FIN
    /// (spec 15.24, RFC 9293 §3.6); then its inbox deleted through its broker's management, as its
    /// unsubscription deletes it, so that a message to it finds no subscriber; then each receiver
    /// detached and its DETACH awaited, each session ended, then its CLOSE and its broker's. A
    /// name's queue keeps what comes to it (spec 15.38). It settles once its broker let go of each
    /// subscription of its link, as its unsubscription lets one go, so that its broker hands it
    /// nothing more: a name attached again, given no credit yet, at once as it is called, its session
    /// ended (spec 15.33). Each publication without an outcome by then, sent or waiting for credit or
    /// for its session, and each subscription awaiting its ATTACH fail with its stop, an <see cref="IOException"/>.
    /// It waits for no unsubscription its application asked, and settles behind the failure of its start, of
    /// each subscription, each publication and each unsubscription it fails: a caller that blocks its thread as
    /// that failure comes holds it a tenth of a second at most.
    /// Nothing where it has none; a later start a new link. Asked again while it is under way, it
    /// settles with it.
    /// </summary>
    public async Task Stop()
    {
        Incarnation? link;
        Incarnation? lost;
        Task? asked;
        var stopping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        // ! the link's end, its message alone: what waits on it fails with an IOException that carries it
        var stopped = new InvalidOperationException($"the link of {Id} stopped");
        List<Receiving> reattached = [];
        var began = _platform.GetTimestamp();

        TimeSpan Left()
        {
            var left = _options.ConnectTimeout - _platform.GetElapsedTime(began);

            return left > TimeSpan.Zero ? left : TimeSpan.Zero;
        }

        // * behind the start, each subscription and each publication its link's end fails, and each let-go it fails once
        // that let-go's caller ran: a caller that blocks its thread there holds it no longer (spec 15.33, 15.34)
        async Task Hearing(Incarnation ended)
        {
            Task[] failing;

            lock (_gate)
            {
                failing = [ended.Started.Task, ended.AllAnswered(), .. ended.Subscribing, .. ended.Leaving];
            }

            await Task.WhenAll(failing).WaitAsync(HearingTimeout, _platform).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }

        lock (_gate)
        {
            link = _link is { IsEnded: false } up ? up : null;
            lost = link is null ? _link : null;
            asked = _link?.Stopping;

            if (link is not null && asked is null)
            {
                // ! named before its ends go, which fail what it awaits before its own end
                link.IsStopping = true;
                link.Channels.Stop();
                link.Ended = stopped;

                // * each name attached again, given no credit yet, let go at once
                foreach (var again in link.Reattachments.Values)
                {
                    again.IsLetGo = true;

                    if (again.Receiving is { } receiving)
                    {
                        receiving.IsLetGo = true;
                        reattached.Add(receiving);
                    }
                }

                link.Reattachments.Clear();
                link.Stopping = stopping.Task;
            }
        }

        // ! no await below resumes on its caller's context or scheduler: a caller that blocks its one thread on its stop,
        // a window's say, would hold that stop for good
        await OffThread();

        // ! one stop a link: a second that ran on its own would ask its inbox's deletion again, and
        // end the link under the first
        if (asked is not null)
        {
            await asked;

            return;
        }

        if (link is null)
        {
            // ! a link lost whose down is still being told: its participant, started again behind this
            // stop, would take that down for its next link's
            if (lost is not null)
            {
                // ! its down told now, no delivery waited for: under one bound for both, this stop would settle
                // ahead of it
                lock (_gate)
                {
                    lost.IsHandingSealed = true;
                    lost.HandedOn?.TrySetResult();
                }

                try
                {
                    await lost.Told.Task.WaitAsync(_options.ConnectTimeout, _platform);
                }
                catch (TimeoutException)
                {
                    // a listener that never returns: its stop settles all the same
                }

                await Hearing(lost);
            }

            return;
        }

        try
        {
            foreach (var receiving in reattached)
            {
                receiving.End.Close(receiving.Session);
            }

            // * one connect timeout from its call, its whole stop: what is not answered within it
            // is not waited for, each end still sent
            using var bounded = new CancellationTokenSource(_options.ConnectTimeout, _platform);

            // * what it was handed goes first, no new publication taken meanwhile: each outcome
            // come
            if (link.Connection is { IsClosed: false })
            {
                try
                {
                    await link.AllAnswered().WaitAsync(bounded.Token);
                }
                catch (OperationCanceledException)
                {
                    // what has not gone by then fails with its stop
                }
            }

            // ! from here, an outcome its library gives as its sessions end is none its broker gave
            link.IsEnding = true;
            link.Channels.End();

            // ! its inbox deleted after the drain, so that no CLOSE waiting on a sender's credit is
            // overtaken, its peer reading released before its 1001; and before its connection ends,
            // which its broker processes later, a message to it taken meanwhile
            Receiving? inbox;

            lock (_gate)
            {
                inbox = link.Inbox;
            }

            if (link.Connection is { IsClosed: false } && inbox is not null && !bounded.IsCancellationRequested)
            {
                try
                {
                    // ! awaited until it ended, never left at that bound: its management's END would go behind this
                    // link's CLOSE
                    await UnsubscribeInbox((link, inbox.Queue), bounded.Token);
                }
                catch (Exception reason) when (reason is not OutOfMemoryException)
                {
                    // refused or past its bound: its inbox ends with its connection all the same
                }
            }

            if (link.Connection is { IsClosed: false } connection)
            {
                List<Receiving> receivings;
                List<Session> sessions = [];

                lock (_gate)
                {
                    link.IsDetaching = true;
                    receivings = [.. link.Names.Values];

                    if (link.Inbox is { } kept)
                    {
                        receivings.Insert(0, kept);
                    }
                }

                await Task.WhenAll(receivings.Select((receiving) =>
                {
                    return AmqpEndpoints.Ending(receiving.Receiver, (Left(), _platform));
                }));
                sessions.AddRange(receivings.Select((receiving) =>
                {
                    return receiving.Session;
                }));

                sessions.AddRange(SendingSessionsOf(link));

                await Task.WhenAll(sessions.Select((session) =>
                {
                    return AmqpEndpoints.Ending(session, (Left(), _platform));
                }));
                await AmqpEndpoints.Ending(connection, (Left(), _platform));
            }
        }
        finally
        {
            try
            {
                End((link, null), stopped);
            }
            finally
            {
                await Hearing(link);

                // ! its link held until here: a stop asked again settles with this one, and a start is refused (spec
                // 15.33)
                lock (_gate)
                {
                    if (_link == link)
                    {
                        _link = null;
                    }
                }

                stopping.TrySetResult();
            }
        }
    }

    /// <summary>
    /// For the tests: awaited once a queue's declaration was answered and before its binding goes,
    /// so that a test loses its link between the two, as no broker can be made to.
    /// </summary>
    internal Func<CancellationToken, Task>? InboxDeclared { get; set; }

    /// <summary>
    /// For the tests: awaited once a name's receiver was given its credit and before what attached
    /// it, its subscription or its reattach, settles, so that a test meets it there, as no broker
    /// can be made to.
    /// </summary>
    internal Func<CancellationToken, Task>? NameCredited { get; set; }

    /// <summary>
    /// For the cases' peers in the client role (<c>spec/transports.json</c>): reads <c>Topic</c>
    /// through <c>Queue</c>, a queue of its link's own, exclusive to it and bound to its root's
    /// exchange by the topic, each message handed on as of the topic, so that each such peer reads
    /// every message to it, as each subscriber of a topic over MQTT 5 does, where the participants
    /// that serve a name compete on its queue (spec 15.32).
    /// </summary>
    internal async Task SubscribeThrough((IReadOnlyList<string> Topic, string Queue) through)
    {
        var link = await LinkOpen(CancellationToken.None);
        var receiving = await Asked((link, CancellationToken.None), Declared((new Naming(link, null), through.Topic, through.Queue), CancellationToken.None));

        lock (_gate)
        {
            link.Names[through.Queue] = receiving;
        }
    }

    // the lock its library takes to send on a link and to take back what waits there: it has no public name
    [UnsafeAccessor(UnsafeAccessorKind.Method, Name = "get_ThisLock")]
    private static extern object LockOf(Link link);

    // a publication given up: one still waiting for credit leaves the library's queue unsent; one
    // that went is left as it is, its outcome naming its own delivery, so nothing of it reaches another
    private static void Unsent(Sending sending, global::Amqp.Message message)
    {
        try
        {
            // ! none taken out once its broker's end of that session was read: its library releases one after the
            // other what the session held, and those behind one taken out meanwhile never settle
            using (sending.End.Writing())
            {
                // ! a delivery tag is drawn as a transfer goes: none, and it waits still. Read under its library's
                // own lock, which its reader takes to send what waits as credit comes: taking out one that went
                // breaks the queue of what its session awaits the outcome of
                lock (LockOf(sending.Sender))
                {
                    if (message.DeliveryTag is null)
                    {
                        sending.Sender.Cancel(message);
                    }
                }
            }
        }
        catch (Exception reason) when (reason is AmqpException or InvalidOperationException or ObjectDisposedException)
        {
            // ended already
        }
    }

    // an inbox: a participant's topic, its second token i
    private static bool IsInbox(IReadOnlyList<string> topic)
    {
        return topic is [_, "i", _];
    }

    // a life in whole milliseconds, rounded up, 1 at least, within a uint; none when none
    private static uint? MillisecondsOf(TimeSpan? life)
    {
        if (life is not { } given)
        {
            return null;
        }

        var milliseconds = Math.Ceiling(given.TotalMilliseconds);

        return (uint)Math.Clamp(milliseconds, 1, uint.MaxValue);
    }

    // a sender ATTACH's max-message-size as a bound: none, or zero, is no maximum (AMQP 1.0 §2.7.3)
    private static long BoundOf(ulong maximum)
    {
        return maximum is 0 or > AmqpMessages.LargestBound ? AmqpMessages.LargestBound : (long)maximum;
    }

    // * what refuses each publication a sending session held as its broker ends it, naming the
    // session by what it sends to, never a topic (spec 15.1, 15.33)
    private string SessionEndOf(bool isInbox)
    {
        return $"the broker of {Id} ended the session that sends to {(isInbox ? "inboxes" : "names")}";
    }

    // a publication's outcome (spec 15.35): accepted taken, released no subscriber, every other
    // refused, naming no topic; one its library gave as its link ended, the end's refusal
    private void Read((Incarnation Link, Sending Sending, bool IsInbox) sent, (Outcome? Outcome, TaskCompletionSource<BrokerPublished> Published) read)
    {
        var (link, sending, isInbox) = sent;
        var (outcome, published) = read;

        // ! none read once its stop's drain ended, or once its connection was lost under it: its library
        // releases what its sessions held as they end, and what a caller's own thread was writing before it
        // tells that end or marks the sender closed. No broker gave that release: what waits for an outcome
        // fails by its link's end, its loss told first (spec 15.21)
        if (link.IsEnding || (link.Connection is { } connection && IsLost(connection)) || (sending.IsEnded && sending.End.Said is null))
        {
            published.TrySetException(CutOf());

            return;
        }

        // ! its broker's END or DETACH read: what its library releases behind it is no outcome of its broker's
        if (sending.End.Said is { } said)
        {
            published.TrySetException(new BrokerDeniedException($"{SessionEndOf(isInbox)}: {said}"));

            return;
        }

        switch (outcome)
        {
            case Accepted:
                published.TrySetResult(BrokerPublished.Taken);

                break;
            case Released:
                published.TrySetResult(BrokerPublished.NoSubscriber);

                break;
            case Rejected rejected:
                published.TrySetException(new BrokerDeniedException($"the broker of {Id} refused a publication, rejected: {AmqpEndpoints.ReasonOf(rejected.Error)}"));

                break;
            case Modified:
                published.TrySetException(new BrokerDeniedException($"the broker of {Id} refused a publication, modified"));

                break;
            default:
                published.TrySetException(new BrokerDeniedException($"the broker of {Id} refused a publication, {outcome?.Descriptor.Name ?? "no outcome"}"));

                break;
        }
    }

    // what fails a publication on a sending session its library ended with no END nor DETACH read
    private ObjectDisposedException CutOf(Exception? reason = null)
    {
        return new ObjectDisposedException($"the connection of {Id} ended", reason);
    }

    // a sender begun and not ended since
    private static bool IsHeld(Task<Sending>? held)
    {
        return held is { IsCompletedSuccessfully: true } && !held.GetAwaiter().GetResult().IsEnded;
    }

    // the sessions of an incarnation's senders that began
    private static List<Session> SendingSessionsOf(Incarnation link)
    {
        return [.. new[] { link.Parcels, link.Opens }.OfType<Task<Sending>>().Where((sending) =>
        {
            return sending.IsCompletedSuccessfully;
        }).Select((sending) =>
        {
            return sending.GetAwaiter().GetResult().Sender.Session;
        })];
    }

    // the link, open; refused while it is down, so that no library holds what is asked. Its caller's
    // token ends its wait
    private async ValueTask<Incarnation> LinkOpen(CancellationToken token)
    {
        Incarnation? link;

        lock (_gate)
        {
            link = _link;

            if (link is { IsOpen: true, IsEnded: false, IsStopping: false } && link.Connection is { IsClosed: false })
            {
                return link;
            }
        }

        // ! a link its library knows closed, or whose end is under way, refuses what it is asked once
        // its down was told, so that its participant judges that refusal on a lost link (spec 15.24)
        if (link is { IsUp: true, IsStopping: false })
        {
            EndIfLost(link);
            await link.Told.Task.WaitAsync(token);
        }

        throw new InvalidOperationException($"the link of {Id} is not up");
    }

    // what a call of a link gives, or why it failed: its link lost, or its own cancel
    private async Task<T> Asked<T>((Incarnation Link, CancellationToken Token) asked, Task<T> call)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(asked.Token, asked.Link.Life.Token);

        try
        {
            return await call.WaitAsync(linked.Token).ConfigureAwait(false);
        }
        catch (Exception reason) when (asked.Token.IsCancellationRequested)
        {
            throw new OperationCanceledException($"what the link of {Id} was asked was given up", reason, asked.Token);
        }
        // ! its broker's word, an outcome or its refusal, read before its link ended, whichever of the two
        // is read here first (spec 15.21, 15.24)
        catch (Exception) when (call.IsCompletedSuccessfully || call.Exception?.InnerException is BrokerDeniedException)
        {
            return await call.ConfigureAwait(false);
        }
        catch (Exception reason)
        {
            if (await LossOf((asked.Link, reason)).ConfigureAwait(false) is { } lost)
            {
                throw lost;
            }

            if (reason is AmqpException amqp)
            {
                throw new IOException(AmqpEndpoints.ReasonOf(amqp.Error), reason);
            }

            throw;
        }
    }

    // a connection of its own: its SASL, its OPEN, its idle-time-out its library enforces twice
    // over, nothing of its library's reconnection, which has none
    private async Task<Connection> Connected((Incarnation Link, string? Password) linking, CancellationToken token)
    {
        var (link, password) = linking;
        var uri = _options.Uri;
        var isTls = uri.Scheme == "amqps";
        var tls = TlsOf(link);
        var certificates = tls?.Certificates;

        // * a connect of Bead's: its broker's name raced, a localhost name connected to the loopback
        // asking no resolver (spec 13.4), its TLS the settings set on its factory below
        var connecting = link.Connecting = new RacingTransportProvider(_platform, token);
        var factory = new ConnectionFactory([connecting]);

        factory.AMQP.ContainerId = Id;

        // * announced as half of it, so its OPEN's idle-time-out is the option, enforced twice over
        factory.AMQP.IdleTimeout = (int)(_options.IdleTimeout.TotalMilliseconds * 2);

        if (isTls)
        {
            factory.SSL.RemoteCertificateValidationCallback = (_, certificate, chain, errors) =>
            {
                return tls is null ? errors == SslPolicyErrors.None : tls.IsTrusted((certificate, chain), errors);
            };

            // ! a collection, which the platform presents as its leaf alone, or none, where it builds
            // no chain to the authorities its broker names: its intermediates are its store's
            // (docs/support.md)
            if (certificates is not null)
            {
                factory.SSL.ClientCertificates.AddRange(certificates);
            }
        }

        connecting.Ssl = isTls ? factory.SSL : null;

        // ! under a client certificate, which a password never stands beside, EXTERNAL: its broker
        // maps the certificate to its user; PLAIN otherwise, its password one octet at least
        var isExternal = certificates is not null;
        var host = uri.Host.Trim('[', ']');

        // ! its own profile under either, which names its broker without a domain's final dot: the
        // library takes a profile only for an address with no user, and runs its own PLAIN otherwise
        factory.SASL.Profile = isExternal ? NamingSaslProfile.ExternalOf(host) : NamingSaslProfile.PlainOf(host, new NetworkCredential(Id, password));

        var port = uri.IsDefaultPort || uri.Port < 0 ? (isTls ? 5671 : 5672) : uri.Port;
        var address = new Address(host, port, null, null, "/", isTls ? "AMQPS" : "AMQP");
        var opening = factory.CreateAsync(address, token, new Opening((link, _options.VirtualHost), (closing) =>
        {
            // ! its library closing it of its own, its idle-time-out passed or a frame it refused, which it
            // names: its link lost at once, though the library tells its end only once its peer answers. Its
            // answer to its broker's CLOSE names none, the loss told in that CLOSE's words
            if (closing.Error is not null && !link.IsStopping && !link.IsEnded)
            {
                _ = Task.Run(() =>
                {
                    End((link, new BrokerDown()), new IOException($"the link of {Id} was lost: its library closed it, {AmqpEndpoints.ReasonOf(closing.Error)}"));
                });
            }
        }));

        try
        {
            return await opening.WaitAsync(token);
        }
        catch
        {
            // ! its library's cancel reaches its TCP connect alone: a connection that opens after its
            // start gave up is closed, and one its link's end lets go of before then fails unheard
            LateFailures.Observe(opening);
            _ = opening.ContinueWith(
                (opened) =>
                {
                    AmqpEndpoints.CloseAtOnce(opened.Result);
                },
                CancellationToken.None,
                TaskContinuationOptions.OnlyOnRanToCompletion | TaskContinuationOptions.ExecuteSynchronously,
                TaskScheduler.Default);

            throw;
        }
    }

    // what a link's TLS presents and trusts, its key among it, made for that link and let go of at its
    // end: an adapter whose link is down holds its options' text, and no key of the platform's, which
    // Windows writes to a file
    private TlsCredentials? TlsOf(Incarnation link)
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

                return tls;
            }
        }

        tls.Dispose();

        throw new IOException($"the link of {Id} stopped");
    }

    // ! its connection lost under it: its library ends each of its endpoints, lowest channel first,
    // before it tells the connection's end, and marks the connection closed only after them on its
    // broker's CLOSE, so the loss is found at the first endpoint's end, and what that end fails waits
    // until it was told: its participant hears its link down before any failure of it (spec 15.21,
    // 15.24). Nothing before its link is up, its start keeping its own words, nor at its stop
    private void EndIfLost(Incarnation link)
    {
        lock (_gate)
        {
            if (!link.IsUp || link.IsStopping || link.IsEnded)
            {
                return;
            }
        }

        if (link.Connection is { } connection && IsLost(connection))
        {
            End((link, new BrokerDown()), new IOException($"the link of {Id} was lost: {AmqpEndpoints.ReasonOf(connection.Error)}"));
        }
    }

    // what an endpoint of a link's ends with: its link's loss found first, and what gives its wait up
    private AmqpEndpointOptions LostFirst((Incarnation Link, CancellationToken Token) losing)
    {
        var (link, token) = losing;

        return new AmqpEndpointOptions
        {
            BeforeFailing = () =>
            {
                EndIfLost(link);
            },
            CancellationToken = token,
            Platform = _platform,
        };
    }

    // a subscription its broker refused, by the end of its session or of its receiver or by its management's
    // answer, the first told alone, kept until its call fails by it or its link ends; none where its link
    // ended or is stopping, or its name was let go, whose ends refuse nothing
    private void Refuse((Naming Naming, string Name) refused, string words)
    {
        var (naming, name) = refused;
        var (link, refusing) = naming;

        lock (_gate)
        {
            if (refusing is not null && !link.IsEnded && !link.IsStopping && !link.LetGo.Contains(name))
            {
                link.Refusals.TryAdd(refusing, new BrokerDeniedException(words));
            }
        }
    }

    // ! what a call fails with where its link was lost or is stopping, in that end's words, held until that
    // loss is told, so that its participant hears its link down first (spec 15.21, 15.24); none where its
    // link holds. A loss before its link is up is told by its connection's end alone
    private async Task<IOException?> LossOf((Incarnation Link, Exception Reason) failed)
    {
        var (link, reason) = failed;

        // ! its transport closed under a write, which its library marks on its connection only after: closed
        // here, so that its link is judged lost. Never under its stop, which closes it once its names were let go
        if (reason is ObjectDisposedException && !link.IsStopping && link.Connection is { } cut && !IsLost(cut))
        {
            AmqpEndpoints.CloseAtOnce(cut);
        }

        EndIfLost(link);

        if (link.IsEnded)
        {
            await link.Told.Task.ConfigureAwait(false);
        }
        else if (!link.IsStopping && !(link.Connection is { } connection && IsLost(connection)))
        {
            return null;
        }

        return new IOException(link.Ended?.Message ?? $"the link of {Id} was lost: {(reason is AmqpException amqp ? AmqpEndpoints.ReasonOf(amqp.Error) : reason.Message)}", reason);
    }

    // whether a connection ended: closed, or ending, as its broker's CLOSE leaves it while its
    // library ends its endpoints
    private static bool IsLost(Connection connection)
    {
        return connection.IsClosed || connection.ConnectionState == ConnectionState.End;
    }

    // its connection's end it did not ask: its link lost
    private void Watch(Incarnation link)
    {
        link.Dialed.AddClosedCallback((_, error) =>
        {
            if (!link.IsStopping)
            {
                End((link, new BrokerDown()), new IOException($"the link of {Id} was lost: {AmqpEndpoints.ReasonOf(error)}"));
            }
        });
    }

    // a sender to the anonymous terminus on a session of its own, to inboxes or to names, once its
    // ATTACH named its target and what it may publish; `token` gives up each of its waits
    private async Task<Sending> SenderOf(Asking asked, CancellationToken token)
    {
        var (link, isInbox) = asked;
        var refused = SessionEndOf(isInbox);
        var ending = new SessionEnd((reason) =>
        {
            if (!link.IsEnded && !IsStopping(link))
            {
                asked.Told?.TrySetException(new BrokerDeniedException($"{refused}: {reason}"));
            }
        });
        var (session, begun) = await Begun(new Beginning(link, AmqpChannelUse.Own) { End = ending }, token);

        try
        {
            await begun.WaitAsync(token);

            var attached = AmqpEndpoints.AttachedOf();
            SenderLink sender;

            // ! its ATTACH too: a broker refuses one by its session's END, read while it is still being written
            using (ending.Writing())
            {
                sender = new SenderLink(
                    session,
                    string.Create(CultureInfo.InvariantCulture, $"{(isInbox ? "parcels" : "opens")}-{Interlocked.Increment(ref _drawn)}"),
                    new Attach
                    {
                        SndSettleMode = _options.Delivery == BrokerDelivery.AtLeastOnce ? SenderSettleMode.Unsettled : SenderSettleMode.Settled,
                        RcvSettleMode = ReceiverSettleMode.First,
                        Source = new Source(),

                        // * the anonymous terminus: each message's to its destination
                        Target = new Target(),
                    },
                    (_, attach) =>
                    {
                        // ! one of no target is no answer yet: its end, right behind it, fails what waits here
                        if (attach.Target is null)
                        {
                            refused = $"its broker refused the sender of {Id}";

                            return;
                        }

                        ending.IsOver = true;
                        attached.TrySetResult(attach);
                    });
            }

            AmqpEndpoints.FailOnEnd((sender, attached), LostFirst((link, CancellationToken.None)));

            var attach = await attached.Task.WaitAsync(token);

            // ! its sender detached by its broker, its session kept: that session ended here, or it
            // holds its channel for as long as its link lasts (spec 15.33)
            sender.AddClosedCallback((_, _) =>
            {
                ending.Close(session);
            });

            return new Sending(sender, ending) { Bound = BoundOf(attach.MaxMessageSize) };
        }
        catch (Exception reason)
        {
            // * what refuses it as its link starts, in its start's words: a publication failed by it already
            var said = ending.IsOver ? null : ending.Said;

            ending.IsOver = true;
            ending.Close(session);

            if (said is not null)
            {
                throw new IOException($"{refused}: {said}", reason);
            }

            throw;
        }
    }

    // * a sending session begun once its link is up: its sender attached within one connect timeout of
    // its asking, its channel, its BEGIN and its ATTACH's answer awaited, past which its link is lost
    // (spec 15.34); from its stop's call, that stop's own bound holds it
    private async Task<Sending> SenderAnew(Asking asked)
    {
        var (link, isInbox) = asked;
        using var given = CancellationTokenSource.CreateLinkedTokenSource(link.Life.Token);
        await using var bound = _platform.CreateTimer(
            (_) =>
            {
                if (!IsStopping(link))
                {
                    given.Cancel();
                }
            },
            null,
            _options.ConnectTimeout,
            Timeout.InfiniteTimeSpan);

        try
        {
            return await SenderOf(asked, given.Token);
        }
        // ! a stop called as its bound passed ends its link itself, once its drain ended
        catch (OperationCanceledException reason) when (!link.Life.IsCancellationRequested && !IsStopping(link))
        {
            var lost = new IOException(string.Create(CultureInfo.InvariantCulture, $"the link of {Id} was lost: its sender to {(isInbox ? "inboxes" : "names")} was not attached within {_options.ConnectTimeout.TotalMilliseconds} ms, its connectTimeout{UnfreedOf(reason)}"), reason);

            End((link, new BrokerDown()), lost);

            throw lost;
        }
    }

    // the sender a publication goes on: the one held, or, once it ended, another begun for it
    private Task<Sending> SendingOf((Incarnation Link, bool IsInbox) asked)
    {
        var (link, isInbox) = asked;
        var begun = new TaskCompletionSource<Sending>(TaskCreationOptions.RunContinuationsAsynchronously);

        lock (_gate)
        {
            var held = isInbox ? link.Parcels : link.Opens;

            if (held is not null && (!held.IsCompleted || IsHeld(held)))
            {
                return held;
            }

            // * a sending session that ended refused what it held, its link kept: the next begins another
            if (isInbox)
            {
                link.Parcels = begun.Task;
            }
            else
            {
                link.Opens = begun.Task;
            }
        }

        // ! begun once out of the gate: its library begins a session under its connection's own lock,
        // which its reader holds as it ends that connection's sessions, each end taking the gate. And begun by the
        // pool: the publications that wait for it hold a stop, so that it waits on no context of a caller's
        _ = Task.Run(() =>
        {
            return SenderAnew(new Asking(link, isInbox) { Told = begun });
        }).ContinueWith(
            (done) =>
            {
                begun.TrySetFromTask(done);
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        return begun.Task;
    }

    // its inbox declared, bound and read, within its connect timeout; any failure closes its
    // connection, its inbox, exclusive to it, ending with it
    private async Task SubscribeInbox((Naming Naming, IReadOnlyList<string> Topic) inbox, CancellationToken token)
    {
        var (naming, topic) = inbox;
        var link = naming.Link;

        try
        {
            var receiving = await Declared((naming, topic, AmqpMessages.TopicOf(topic)), token);

            lock (_gate)
            {
                if (link.IsEnded)
                {
                    throw new IOException(link.Ended?.Message ?? $"the link of {Id} went down");
                }

                link.Inbox = receiving;
                link.IsUp = true;
            }
        }
        catch (Exception reason)
        {
            // ! asked again while its link is up: that link's loss, told as any other (spec 15.33). A first one's
            // link was not up, and tells none
            End((link, new BrokerDown()), reason);

            // ! its link's loss told first, as to each call that link held (spec 15.24). A refusal kept has failed
            // this call ahead of that loss, and what fails it behind a loss, a refusal among it, is that loss
            await link.Told.Task;

            if (reason is IOException && link.Ended != reason)
            {
                throw new IOException(link.Ended?.Message ?? $"the link of {Id} went down", reason);
            }

            throw;
        }
    }

    // ! its management's session takes no channel of the count, one kept for it: the next is begun
    // once its broker's END of the last came, which frees that channel (spec 15.34)
    private static async Task<AmqpManagement> Managed(Incarnation link, AmqpEndpointOptions options)
    {
        await link.Managing.WaitAsync(options.CancellationToken);

        (Session Session, Task Begun) began;

        try
        {
            began = await AmqpEndpoints.Begin(link.Dialed, options with
            {
                Ended = () =>
                {
                    link.Managing.Release();
                },
            });
        }
        catch
        {
            // ! no session began, whose end would have given its turn back
            link.Managing.Release();

            throw;
        }

        return await AmqpManagement.Open(began, options);
    }

    // a queue of its connection's own declared, exclusive, classic and not durable, through its
    // broker's management on that connection, bound to its root's exchange by its topic, then read,
    // within its connect timeout
    private async Task<Receiving> Declared((Naming Naming, IReadOnlyList<string> Topic, string Queue) declared, CancellationToken token)
    {
        var (naming, topic, queue) = declared;
        var link = naming.Link;
        using var timeout = new CancellationTokenSource(_options.ConnectTimeout, _platform);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, timeout.Token, link.Life.Token);
        var ending = new SessionEnd((reason) =>
        {
            // ! never by the END that answers this side's own, which goes as what waits here is given up
            if (!linked.IsCancellationRequested)
            {
                Refuse((naming, queue), RefusedBy(reason));
            }
        });
        AmqpManagement? management = null;

        string RefusedBy(string reason)
        {
            return $"its broker refused the queue {queue} of {Id}: {reason}";
        }

        // * 400 where another connection of its id holds the inbox: the earlier keeps it
        string? DeclarationRefused(AmqpManagementAnswer answer)
        {
            return answer.Status is "200" or "201" ? null : $"its broker refused to declare the queue {queue} of {Id}: {answer.Said}";
        }

        string? BindingRefused(AmqpManagementAnswer answer)
        {
            if (answer.Status != "204")
            {
                return $"its broker refused to bind the queue {queue} of {Id}: {answer.Said}";
            }

            // * all its management was asked is granted: that session's end refuses nothing from here
            ending.IsOver = true;

            return null;
        }

        Func<AmqpManagementAnswer, string?> refusalOf = DeclarationRefused;

        try
        {
            try
            {
                management = await Managed(link, LostFirst((link, linked.Token)) with
                {
                    Beginning = (begin) =>
                    {
                        link.Ends.Add(begin, ending);
                    },
                });

                // ! a refusal kept as it is read: a CLOSE right behind it tells the loss after it (spec 15.24)
                management.Answering = (read) =>
                {
                    if (refusalOf(read) is { } words)
                    {
                        Refuse((naming, queue), words);
                    }
                };

                var answer = await management.Request(
                    ("PUT", $"/queues/{Uri.EscapeDataString(queue)}"),
                    new Map { ["durable"] = false, ["exclusive"] = true, ["auto_delete"] = false, ["arguments"] = new Map { ["x-queue-type"] = "classic" } },
                    linked.Token);

                if (refusalOf(answer) is { } undeclared)
                {
                    throw new BrokerDeniedException(undeclared);
                }

                linked.Token.ThrowIfCancellationRequested();

                if (InboxDeclared is { } isDeclared)
                {
                    await isDeclared(linked.Token);
                }

                refusalOf = BindingRefused;

                var bound = await management.Request(
                    ("POST", "/bindings"),
                    new Map { ["source"] = topic[0], ["destination_queue"] = queue, ["binding_key"] = AmqpMessages.TopicOf(topic), ["arguments"] = new Map() },
                    linked.Token);

                if (refusalOf(bound) is { } unbound)
                {
                    throw new BrokerDeniedException(unbound);
                }
            }
            catch (Exception reason)
            {
                var said = ending.Said;

                // ! before its session is ended here, whose end is no refusal
                ending.IsOver = true;

                // * its END not awaited, so that its caller reads what failed at once: an inbox's ends its link
                _ = management?.Close((_options.ConnectTimeout, _platform));

                // ! refused by its broker's end of that session or of a link of it: a request its permissions
                // refuse is answered by no status (spec 15.33)
                if (said is not null && reason is not BrokerDeniedException)
                {
                    throw new BrokerDeniedException(RefusedBy(said));
                }

                throw;
            }

            // ! its END past its bound is this queue's bound passed too: of two timers of one length
            // either fires first, and a session begun in between would stand beside its management's
            if (!await management.Close((_options.ConnectTimeout, _platform)))
            {
                await timeout.CancelAsync();
            }

            return await ReceiverOf((naming, topic, queue, Again: null), linked.Token);
        }
        catch (Exception reason) when (link.IsStopping)
        {
            // * its stop's failure, whichever of its ends came first
            throw new IOException(link.Ended?.Message, reason);
        }
        catch (Exception reason) when (timeout.IsCancellationRequested && !token.IsCancellationRequested && !link.IsEnded)
        {
            throw new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"the link of {Id} had no queue {queue} within {_options.ConnectTimeout.TotalMilliseconds} ms, its connectTimeout{UnfreedOf(reason)}"), reason);
        }
        catch (Exception reason) when (token.IsCancellationRequested)
        {
            throw new OperationCanceledException($"the queue {queue} of {Id} was given up", reason, token);
        }
        catch (Exception reason) when (reason is not IOException)
        {
            throw new IOException(link.Ended?.Message ?? $"the queue {queue} of {Id} was refused: {reason.Message}", reason);
        }
    }

    // a receiver of a topic's queue on a session of its own, held once its ATTACH named its source
    // and its credit went; its session ended where it is refused or given up. A name attached again
    // is its link's before its credit goes, or, let go as it attached, given none
    private async Task<Receiving> ReceiverOf((Naming Naming, IReadOnlyList<string> Topic, string Queue, Reattachment? Again) asked, CancellationToken token)
    {
        var (naming, topic, name, again) = asked;
        var (link, refusing) = naming;
        var refused = $"the broker of {Id} refused the subscription to {AmqpMessages.TopicOf(topic)}: ";
        var ending = new SessionEnd((reason) =>
        {
            Refuse((naming, name), refused + reason);
        });
        var isOwn = name == AmqpMessages.TopicOf(topic);
        var use = IsInbox(topic) ? AmqpChannelUse.Own : again is null ? AmqpChannelUse.Name : AmqpChannelUse.Reattached;
        var (session, begun) = await Begun(new Beginning(link, use) { Name = use == AmqpChannelUse.Own ? null : name, Again = again, End = ending }, token);
        var receiving = new Receiving((topic, name), session) { IsInbox = IsInbox(topic) && isOwn, IsServed = !IsInbox(topic) && isOwn, Bound = ReceiveBound(topic), End = ending };
        var queue = AmqpMessages.QueueAddressOf(name);

        // * one attached again, let go before its session began: that session ended at once
        if (again is not null && !Stands(new Standing(link, again, receiving), false))
        {
            return receiving;
        }

        try
        {
            await begun.WaitAsync(token);

            // ! nor any link begun on a session its let-go ended
            if (again is not null && !Stands(new Standing(link, again, receiving), false))
            {
                return receiving;
            }

            var attached = AmqpEndpoints.AttachedOf();
            ReceiverLink receiver;

            // ! its ATTACH too, as a sender's
            using (ending.Writing())
            {
                receiver = new ReceiverLink(
                    session,
                    string.Create(CultureInfo.InvariantCulture, $"{(receiving.IsInbox ? "inbox" : "name")}-{Interlocked.Increment(ref _drawn)}"),
                    new Attach
                    {
                        Source = new Source { Address = queue },
                        Target = new Target(),
                        SndSettleMode = _options.Delivery == BrokerDelivery.AtLeastOnce ? SenderSettleMode.Unsettled : SenderSettleMode.Settled,

                        // ! no max-message-size: its broker ends a receiver's session past it, and every
                        // participant may write every inbox (spec 15.34)
                        RcvSettleMode = ReceiverSettleMode.First,
                    },
                    (_, attach) =>
                    {
                        // ! one of no source is no answer yet: its end, right behind it, fails what waits here
                        // by its broker's refusal, or by its connection's end, which refuses nothing
                        if (attach.Source is not null)
                        {
                            ending.IsOver = true;
                            attached.TrySetResult(attach);
                        }
                    });
            }

            receiving.Receiver = receiver;
            AmqpEndpoints.FailOnEnd((receiver, attached), LostFirst((link, CancellationToken.None)));

            await attached.Task.WaitAsync(token);

            // ! a name attached again is held by the names before its credit goes: from then on, an
            // unsubscription lets it go by its DETACH, which its connection's reader reads only after
            // each message it read before, so that no OPEN reaches its participant once its let-go
            // settled (spec 15.21). One let go before is given no credit, its session ended
            if (again is not null && !Stands(new Standing(link, again, receiving), true))
            {
                return receiving;
            }

            // ! a name's first receiver an unsubscription met as it attached is given no credit, so
            // that its broker sends it nothing before its DETACH: under at most once, a message sent
            // settled and not handed on would be lost
            bool isMet;

            lock (_gate)
            {
                // ! given up by now, given no credit: from its credit on it is held, as Attached says
                if (again is null)
                {
                    token.ThrowIfCancellationRequested();
                }

                isMet = again is null && receiving.IsServed && (link.IsStopping || link.LetGo.Contains(name));
                receiving.IsCredited = !isMet;
            }

            // * its credit its own: none restored by the library, one more as each message is settled;
            // a served name's 1, so that its queue hands a member one OPEN at a time, the others
            // waiting there for whichever member reads next (AMQP 1.0 §2.6.7)
            receiver.Start(0, (_, message) =>
            {
                Take((link, receiving), message);
            });

            if (!isMet)
            {
                using (ending.Held())
                {
                    receiver.SetCredit(receiving.IsServed ? 1 : _options.LinkCredit, CreditMode.Manual);
                }
            }

            session.AddClosedCallback((_, error) =>
            {
                Lost((link, receiving), $"its session ended: {AmqpEndpoints.ReasonOf(error)}");
            });
            receiver.AddClosedCallback((_, error) =>
            {
                Lost((link, receiving), $"it was detached: {AmqpEndpoints.ReasonOf(error)}");
            });

            if (!isMet && receiving.IsServed && NameCredited is { } isCredited)
            {
                await isCredited(token);
            }

            return receiving;
        }
        catch (Exception reason)
        {
            BrokerDeniedException? denied = null;

            // ! before its session is ended here, whose end is no refusal
            ending.IsOver = true;

            lock (_gate)
            {
                if (refusing is not null)
                {
                    denied = link.Refusals.GetValueOrDefault(refusing);
                }
            }

            EndOnceBegun((session, begun), ending);

            if (denied is not null)
            {
                throw denied;
            }

            if (reason is not OperationCanceledException && await LossOf((link, reason)) is { } lost)
            {
                throw lost;
            }

            if (reason is AmqpException amqp)
            {
                throw new IOException($"{refused}{AmqpEndpoints.ReasonOf(amqp.Error)}", reason);
            }

            // * its session's end as it began named by its reason alone
            if (reason is IOException && !reason.Message.StartsWith(refused, StringComparison.Ordinal))
            {
                throw new IOException(refused + (reason.Message.StartsWith(AmqpEndpoints.EndedAsItBegan, StringComparison.Ordinal) ? reason.Message[AmqpEndpoints.EndedAsItBegan.Length..] : reason.Message), reason);
            }

            throw;
        }
    }

    // * a session of its link's but its management's, begun once a channel is free, counted until its
    // broker's END came: its library frees its channel only then (AMQP 1.0 §2.7.1)
    private async Task<(Session Session, Task Begun)> Begun(Beginning beginning, CancellationToken token)
    {
        var link = beginning.Link;
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, link.Life.Token);
        Task taken;

        // ! asked under the gate its let-go is told under, so that no wait begins after that let-go
        lock (_gate)
        {
            ThrowIfGivenUp(beginning);
            taken = link.Channels.Take((beginning.Use, beginning.Name), linked.Token);
        }

        await taken;

        try
        {
            // ! judged again once given its channel: let go meanwhile, nothing is begun for it
            lock (_gate)
            {
                ThrowIfGivenUp(beginning);
            }

            linked.Token.ThrowIfCancellationRequested();

            return await AmqpEndpoints.Begin(link.Dialed, LostFirst((link, linked.Token)) with
            {
                Ended = () =>
                {
                    link.Channels.Free(beginning.Use);
                },
                Beginning = (begin) =>
                {
                    link.Ends.Add(begin, beginning.End);
                },
            });
        }
        catch
        {
            link.Channels.Free(beginning.Use);

            throw;
        }
    }

    // under its gate: a name let go, or its link stopping, begins no session for it; a name attached
    // again by its own let-go, never its name's, which a subscription after it clears
    private void ThrowIfGivenUp(Beginning beginning)
    {
        if (beginning.Name is not { } name)
        {
            return;
        }

        if (beginning.Link.IsStopping)
        {
            throw new IOException(beginning.Link.Ended?.Message ?? $"the link of {Id} stopped");
        }

        if (beginning.Again?.IsLetGo ?? beginning.Link.LetGo.Contains(name))
        {
            throw LetGoAsItAttached(name);
        }
    }

    // a name's subscription an unsubscription met
    private static IOException LetGoAsItAttached(string name)
    {
        return new IOException($"the name {name} was let go as it attached");
    }

    // what a bound says after its own words where what it held waited for a channel (spec 15.34)
    private static string UnfreedOf(Exception reason)
    {
        return reason is AmqpChannelException ? $", {reason.Message}" : "";
    }

    private bool IsStopping(Incarnation link)
    {
        lock (_gate)
        {
            return link.IsStopping;
        }
    }

    // a session given up: ended once its broker's BEGIN came, at once where it did (spec 15.34)
    private static void EndOnceBegun((Session Session, Task Begun) begins, SessionEnd ending)
    {
        var (session, begun) = begins;

        if (begun.IsCompleted)
        {
            ending.Close(session);

            return;
        }

        _ = begun.ContinueWith(
            (_) =>
            {
                ending.Close(session);
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
    }

    // whether a name attached again still stands, its receiving its own; at its credit, held by its
    // link in its place. One let go meanwhile, or whose link ended or is stopping, has its session
    // ended, no credit
    private bool Stands(Standing standing, bool isCredited)
    {
        var (link, again, receiving) = standing;

        lock (_gate)
        {
            if (!link.IsEnded && !link.IsStopping && !again.IsLetGo)
            {
                again.Receiving = receiving;

                if (isCredited)
                {
                    link.Reattachments.Remove(receiving.Queue);
                    link.Names[receiving.Queue] = receiving;
                }

                return true;
            }

            receiving.IsLetGo = true;
        }

        receiving.End.Close(receiving.Session);

        return false;
    }

    // a receiver's end it did not ask: its inbox's, its link lost; a held name's, attached again
    // once on a fresh session, and its link lost where that is refused or the name is lost again
    private void Lost((Incarnation Link, Receiving Receiving) lost, string reason)
    {
        var (link, receiving) = lost;
        Reattachment? again = null;

        lock (_gate)
        {
            if (link.IsEnded || receiving.IsEnded)
            {
                return;
            }

            receiving.IsEnded = true;
            Interlocked.Add(ref _unsettled, -receiving.Unsettled);
            receiving.Unsettled = 0;
            receiving.Settled.TrySetResult();

            if (link.IsStopping || receiving.IsLetGo || receiving.Deletions > 0)
            {
                return;
            }

            if (!receiving.IsInbox)
            {
                var key = receiving.Queue;

                link.Names.Remove(key);
                link.Losses[key] = link.Losses.GetValueOrDefault(key) + 1;

                // ! held, and attached again, from here, under the same gate: an unsubscription or a
                // subscription that comes as it attaches again finds it
                if (link.Losses[key] == 1)
                {
                    again = new Reattachment();
                    link.Reattachments[key] = again;
                }
            }
        }

        receiving.End.Close(receiving.Session);

        // its inbox, or a name lost before: its link lost
        if (again is null)
        {
            End((link, new BrokerDown()), new IOException(receiving.IsInbox ? $"the link of {Id} lost its inbox: {reason}" : $"the link of {Id} lost its name {receiving.Queue} again: {reason}"));

            return;
        }

        _ = Reattach((link, receiving.Topic, receiving.Queue), again);
    }

    // a held name's receiver attached again, once, in place, on a fresh session, its core told nothing
    private async Task Reattach((Incarnation Link, IReadOnlyList<string> Topic, string Queue) lost, Reattachment again)
    {
        var (link, topic, key) = lost;
        using var timeout = new CancellationTokenSource(_options.ConnectTimeout, _platform);

        try
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, link.Life.Token);

            // ! held by its reattachment from its loss on, and by the names at its credit, as
            // ReceiverOf says: an unsubscription meanwhile always finds it, never settling while a
            // message already through the gate is on its way to its participant
            await ReceiverOf((new Naming(link, null), topic, key, again), linked.Token);
        }
        catch (Exception reason) when (reason is not OutOfMemoryException)
        {
            bool isLetGo;

            // ! its own let-go, never its name's: a subscription after an unsubscription clears that
            lock (_gate)
            {
                isLetGo = again.IsLetGo;

                if (link.Reattachments.TryGetValue(key, out var held) && held == again)
                {
                    link.Reattachments.Remove(key);
                }
            }

            if (!isLetGo)
            {
                var why = reason is OperationCanceledException && timeout.IsCancellationRequested
                    ? string.Create(CultureInfo.InvariantCulture, $" within {_options.ConnectTimeout.TotalMilliseconds} ms, its connectTimeout{UnfreedOf(reason)}")
                    : $": {reason.Message}";

                End((link, new BrokerDown()), new IOException($"the link of {Id} could not attach its name {key} again{why}", reason));
            }
        }
    }

    // a receiver let go: what it held unsettled counted no more
    private void Forget((Incarnation Link, Receiving Receiving) forgotten)
    {
        var (link, receiving) = forgotten;

        lock (_gate)
        {
            receiving.IsEnded = true;

            if (!link.IsEnded)
            {
                Interlocked.Add(ref _unsettled, -receiving.Unsettled);
            }

            receiving.Unsettled = 0;
        }

        receiving.Settled.TrySetResult();
    }

    // a message received, handed on before its accepted, which its participant's settle sends, once,
    // on the receiver it came on alone; one whose body is other than one Data section, or whose
    // payload passes its receive bound, handed on as no parcel
    private void Take((Incarnation Link, Receiving Receiving) taken, global::Amqp.Message message)
    {
        var (link, receiving) = taken;
        var isAcknowledged = _options.Delivery == BrokerDelivery.AtLeastOnce;

        lock (_gate)
        {
            // * none handed on once let go, or once an unsubscription met it as it attached: unsettled,
            // it goes back to its queue
            if (link.IsEnded || receiving.IsEnded || receiving.IsLetGo || (receiving.IsServed && link.LetGo.Contains(receiving.Queue)))
            {
                return;
            }

            if (isAcknowledged)
            {
                receiving.Unsettled += 1;
                Interlocked.Increment(ref _unsettled);
            }

            link.Handing += 1;
        }

        var payload = message.BodySection is Data data && data.GetType() == typeof(Data) ? data.Binary : null;

        if (payload is null || payload.LongLength > receiving.Bound)
        {
            payload = [];
        }

        var delivery = new BrokerMessage(
            new BrokerPublication { Topic = receiving.Topic, Payload = payload },
            new BrokerMessageOptions
            {
                Settle = () =>
                {
                    Settle((link, receiving), (message, isAcknowledged));
                },
            });

        try
        {
            foreach (var listener in Delegate.EnumerateInvocationList(Message))
            {
                lock (_gate)
                {
                    if (link.IsHandingSealed)
                    {
                        break;
                    }
                }

                ListenerGuard.Dropping.Tell(listener, delivery);
            }
        }
        finally
        {
            lock (_gate)
            {
                link.Handing -= 1;

                if (link.Handing == 0)
                {
                    link.HandedOn?.TrySetResult();
                }
            }
        }
    }

    // a message settled accepted, never released or modified, and one more credit on its receiver
    private void Settle((Incarnation Link, Receiving Receiving) settled, (global::Amqp.Message Message, bool IsAcknowledged) message)
    {
        var (link, receiving) = settled;

        lock (_gate)
        {
            // ! a message of a lost receiver is never settled on its successor
            if (link.IsEnded || receiving.IsEnded)
            {
                return;
            }

            if (message.IsAcknowledged)
            {
                receiving.Unsettled -= 1;
                Interlocked.Decrement(ref _unsettled);
            }
        }

        try
        {
            using (receiving.End.Writing())
            {
                if (message.IsAcknowledged)
                {
                    receiving.Receiver.Accept(message.Message);
                }

                if (!receiving.IsLetGo)
                {
                    receiving.Receiver.SetCredit(1, CreditMode.Manual);
                }
            }
        }
        catch (Exception reason) when (reason is AmqpException or InvalidOperationException or ObjectDisposedException)
        {
            // its receiver's end tells what failed
        }
        finally
        {
            Drain(receiving);
        }
    }

    // a receiver let go whose every message handed on was settled: its DETACH may go
    private void Drain(Receiving receiving)
    {
        bool isDrained;

        lock (_gate)
        {
            isDrained = receiving.IsLetGo && (receiving.Unsettled == 0 || receiving.IsEnded);
        }

        if (isDrained)
        {
            receiving.Settled.TrySetResult();
        }
    }

    // an incarnation's end, once: told down where it was up, then what it awaits failed, and its
    // connection closed, its inbox ending with it
    private void End((Incarnation Link, BrokerDown? Down) ending, Exception reason)
    {
        var (link, down) = ending;
        bool wasUp;
        List<(Refusing Refusing, BrokerDeniedException Denied)> refusals;

        lock (_gate)
        {
            if (link.IsEnded)
            {
                return;
            }

            // * a connection ending after the start's deadline cannot replace its timeout
            link.EndedAfterStartTimeout = link.StartTimeout.IsCancellationRequested;
            link.IsEnded = true;
            link.Ended ??= reason;
            wasUp = link.IsUp;
            refusals = [.. link.Refusals.Select((refusal) => { return (refusal.Key, refusal.Value); })];
            link.Refusals.Clear();

            Interlocked.Exchange(ref _unsettled, 0);

            if (down is null || !wasUp || link.IsStopping)
            {
                link.IsHandingSealed = true;
            }
        }

        var ended = (link, wasUp && !link.IsStopping ? down : null);

        if (down is null)
        {
            Ended(ended, refusals);

            return;
        }

        // ! a loss told off the thread that found it: a caller's own, where its library fails a write, holds the
        // lock of the session it writes on, which a thread its listener waits for may be waiting for. On a thread
        // of its own: behind a busy pool, a stop would settle ahead of it
        new Thread(() =>
        {
            Ended(ended, refusals);
        })
        { IsBackground = true, Name = "Bead AMQP loss" }.Start();
    }

    // what an incarnation's end tells and lets go of, its down none where it tells none
    private void Ended((Incarnation Link, BrokerDown? Down) ended, List<(Refusing Refusing, BrokerDeniedException Denied)> refusals)
    {
        var (link, down) = ended;

        // ! each subscription its broker refused before that end fails by its refusal, ahead of the loss
        foreach (var (refusing, denied) in refusals)
        {
            refusing.Told.TrySetException(denied);
        }

        // ! closed before its down is told: a live connection kept for as long as a listener takes would have its
        // broker hand this link what its names' queues hold, lost at most once (spec 15.33)
        _ = LetGo(link);

        // * told before what its end fails, so that its participant hears its link down before any
        // failure of it; what its library failed as its connection ended waits for it on `Told`
        try
        {
            if (down is not null)
            {
                AwaitHandingOn(link);
                ListenerGuard.Dropping.Tell(Down, down);
            }
        }
        finally
        {
            link.Told.TrySetResult();

            try
            {
                link.Life.Cancel();
            }
            catch (AggregateException)
            {
                // a registration's throw: what it cancelled ended all the same
            }

            link.Tls?.Dispose();
        }
    }

    // * let admitted deliveries finish handing on within one bound, then admit no further listener
    private void AwaitHandingOn(Incarnation link)
    {
        Task? handing = null;

        lock (_gate)
        {
            if (link.Handing != 0 && !link.IsHandingSealed)
            {
                link.HandedOn = new(TaskCreationOptions.RunContinuationsAsynchronously);
                handing = link.HandedOn.Task;
            }
        }

        try
        {
            handing?.WaitAsync(_options.ConnectTimeout, _platform).GetAwaiter().GetResult();
        }
        catch (TimeoutException)
        {
            // a listener still runs: leave it to return on its own
        }
        finally
        {
            lock (_gate)
            {
                link.IsHandingSealed = true;
            }
        }
    }

    // its connection closed, and ended once its broker answered its CLOSE, or 5 seconds later (AMQP
    // 1.0 §2.4.3, spec 15.33); one that never opened, at once
    private async Task LetGo(Incarnation link)
    {
        if (link.Connection is { } connection)
        {
            await AmqpEndpoints.Ending(connection, (CloseTimeout, _platform)).ConfigureAwait(false);
        }

        link.Connecting?.LetGo();
    }

    // what its library tells of its connection: its OPEN's hostname its virtual host's alone, its
    // broker's channel-max read, a CLOSE it sends of its own, and a sending session's end as it is read
    private sealed class Opening((Incarnation Link, string? VirtualHost) opening, Action<Close> closing) : IHandler
    {
        public bool CanHandle(EventId id)
        {
            return id is EventId.ConnectionLocalOpen or EventId.ConnectionRemoteOpen or EventId.ConnectionLocalClose or EventId.SessionLocalOpen or EventId.SessionRemoteClose or EventId.LinkRemoteClose;
        }

        public void Handle(Event protocolEvent)
        {
            // ! a session known by its BEGIN before that goes, so that its end is heard as it is read: before
            // its library marks it ended or answers it, so that a publication that reads the answer finds its
            // sending ended and begins another (spec 15.33), and before a CLOSE behind it is read. A session
            // holds its one link
            if (protocolEvent.Session is { } session)
            {
                if (protocolEvent.Id == EventId.SessionLocalOpen)
                {
                    if (opening.Link.Ends.TryGetValue(protocolEvent.Context, out var begun))
                    {
                        opening.Link.Ends.Add(session, begun);
                    }
                }
                else if (opening.Link.Ends.TryGetValue(session, out var ending))
                {
                    ending.Read((protocolEvent.Context as global::Amqp.Framing.End)?.Error ?? (protocolEvent.Context as Detach)?.Error);

                    // ! its END answered here, under its session's lock, and nothing goes on that session after.
                    // Its library's own answer would wait behind a frame another thread began meanwhile, and go
                    // once that channel is another session's
                    if (protocolEvent.Id == EventId.SessionRemoteClose)
                    {
                        ending.Close(session);
                    }
                }

                return;
            }

            if (protocolEvent.Context is Close close)
            {
                closing(close);

                return;
            }

            if (protocolEvent.Context is not Open open)
            {
                return;
            }

            if (protocolEvent.Id == EventId.ConnectionLocalOpen)
            {
                // * its broker's default virtual host where it names none (RabbitMQ 4: hostname vhost:…)
                open.HostName = opening.VirtualHost is { } virtualHost ? $"vhost:{virtualHost}" : null;
            }
            else
            {
                opening.Link.ChannelMax = open.ChannelMax;
            }
        }
    }

    // a subscription as its caller asked it: what that caller awaits, and its link
    private sealed class Refusing
    {
        public TaskCompletionSource Told { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Incarnation? Link { get; set; }
    }

    // a receiver's link, and the call that asked it; none for one attached again
    private sealed record Naming(Incarnation Link, Refusing? Refusing);

    // the link a start opens or a publication was handed to, none where it was refused as it was asked
    private sealed class Handing
    {
        public Incarnation? Link { get; set; }
    }

    // a link a let-go past its bound lost, ended once that let-go failed
    private sealed class Losing
    {
        // ! the let-go settled, and what follows it in its caller run: a stop that waited on the let-go's own task
        // would find it complete while that caller still runs, and settle beside it
        public TaskCompletionSource Heard { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        // the link that holds it until it settles, none where it was refused as it was asked
        public Incarnation? Link { get; set; }

        public (Incarnation Link, IOException Reason)? Lost { get; set; }
    }

    // what a session's broker ends it or its one link with, told `refused` where it came before its ATTACH's
    // answer: its library marks either closed only once it answered that end
    private sealed class SessionEnd(Action<string> refused)
    {
        private readonly Lock _writing = new();
        private volatile string? _said;
        private volatile bool _isOver;

        // what its broker ended it with, once read
        public string? Said
        {
            get
            {
                return _said;
            }
        }

        // its ATTACH answered, or given up here: its end from then on refuses nothing
        public bool IsOver
        {
            get
            {
                return _isOver;
            }

            set
            {
                _isOver = value;
            }
        }

        // ! what a thread but its reader's writes on a session once it began, none of it under way as its broker's
        // end is read. Behind a write, the END that answers it would be queued and its library give the channel
        // back at once: that END would then end the next session begun there, and a publication its sender took
        // from another caller's would be lost, never told
        public Lock.Scope Held()
        {
            return _writing.EnterScope();
        }

        // * as Held, and none begun once that end was read
        public Lock.Scope Writing()
        {
            var scope = Held();

            if (_said is null)
            {
                return scope;
            }

            scope.Dispose();

            throw new AmqpException(ErrorCode.IllegalState, _said);
        }

        // its session, or its one link, ended by its adapter, not awaited
        public void Close(AmqpObject ended)
        {
            using (Held())
            {
                AmqpEndpoints.CloseAtOnce(ended);
            }
        }

        public void Read(Error? error)
        {
            lock (_writing)
            {
                // * a DETACH's END behind it says nothing more
                if (_said is not null)
                {
                    return;
                }

                _said = AmqpEndpoints.ReasonOf(error);

                // * told here, so that an ATTACH this end refuses finds its refusal told
                if (!_isOver)
                {
                    refused(_said);
                }
            }
        }
    }

    // a sender attached on a session of its own, and what its ATTACH lets it publish
    private sealed record Sending(SenderLink Sender, SessionEnd End)
    {
        public required long Bound { get; init; }

        public bool IsEnded
        {
            get
            {
                return End.Said is not null || Sender.Session.IsClosed || Sender.IsClosed;
            }
        }
    }

    // a sender its link asks for, to inboxes or to names
    private sealed record Asking(Incarnation Link, bool IsInbox)
    {
        // the publications that wait for it, which its broker's refusal fails as it is read. None as its link
        // starts: what refuses it there fails that start, no publication (spec 15.24, 15.33)
        public TaskCompletionSource<Sending>? Told { get; init; }
    }

    // a session its link begins: what it takes its channel for, what hears its broker's end, and, a name's, that
    // name and its reattachment
    private sealed record Beginning(Incarnation Link, AmqpChannelUse Use)
    {
        public string? Name { get; init; }

        public Reattachment? Again { get; init; }

        public required SessionEnd End { get; init; }
    }

    // a receiver attached again, judged whether it still stands: its link, its reattachment and the
    // receiving it draws
    private sealed record Standing(Incarnation Link, Reattachment Again, Receiving Receiving);

    // a held name attached again: the receiving it draws once its session begins, and whether an
    // unsubscription let it go before its credit went
    private sealed class Reattachment
    {
        public Receiving? Receiving { get; set; }

        public bool IsLetGo { get; set; }
    }

    // a receiving session and its receiver: the topic it reads, its receive bound, and what it handed on unsettled
    private sealed class Receiving((IReadOnlyList<string> Topic, string Queue) read, Session session)
    {
        private ReceiverLink? _receiver;

        public IReadOnlyList<string> Topic { get; } = read.Topic;

        public string Queue { get; } = read.Queue;

        public Session Session { get; } = session;

        public required SessionEnd End { get; init; }

        // set as its session began: a receiving let go before then has none, and none asks it
        public ReceiverLink Receiver
        {
            get
            {
                return _receiver ?? throw new UnreachableException();
            }

            set
            {
                _receiver = value;
            }
        }

        public long Bound { get; init; }

        public bool IsInbox { get; init; }

        // a name it serves, read from the name's own queue, whose members compete on it
        public bool IsServed { get; init; }

        public int Unsettled { get; set; }

        public bool IsEnded { get; set; }

        // a name let go as asked: none handed on or credited after, and its end no loss
        public bool IsLetGo { get; set; }

        // its broker may hand it messages: its credit goes, or went
        public bool IsCredited { get; set; }

        // an inbox's deletions under way, or done: its receiver's end that follows is no loss
        public int Deletions { get; set; }

        // settles once it is let go and every message it handed on was settled, or it ended
        public TaskCompletionSource Settled { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task Drained
        {
            get
            {
                return Settled.Task;
            }
        }
    }

    // one incarnation: its connection, what ends with it, its sessions and receivers, and its names
    private sealed class Incarnation
    {
        private readonly Lock _gate = new();

        // the publications handed to it without an outcome, and what its stop awaits of them
        private int _unanswered;
        private TaskCompletionSource? _answered;

        public CancellationTokenSource Life { get; } = new();

        // delivery admission and draining belong to the adapter's gate
        public int Handing { get; set; }

        public TaskCompletionSource? HandedOn { get; set; }

        public bool IsHandingSealed { get; set; }

        // the first name's timed-out let-go owns the loss it ends it with
        public bool IsLetGoLost { get; set; }

        // its end told, its down first where it was up
        public TaskCompletionSource Told { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public CancellationToken StartTimeout { get; set; }

        public bool EndedAfterStartTimeout { get; set; }

        public Connection? Connection { get; set; }

        // its connection, for what is begun on it once it opened
        public Connection Dialed
        {
            get
            {
                return Connection ?? throw new UnreachableException();
            }
        }

        public int ChannelMax
        {
            get
            {
                return Channels.ChannelMax;
            }

            set
            {
                Channels.ChannelMax = value;
            }
        }

        // what its sessions but its management's take of its broker's channel-max
        public AmqpChannels Channels { get; } = new(SessionsBesideNames);

        // the one session of its management under way
        public SemaphoreSlim Managing { get; } = new(1, 1);

        public Task<Sending>? Parcels { get; set; }

        public Task<Sending>? Opens { get; set; }

        // what hears the end of each session begun on it but its stop's, by its BEGIN, then by its session,
        // which its library's events name
        public ConditionalWeakTable<object, SessionEnd> Ends { get; } = new();

        public Receiving? Inbox { get; set; }

        public Dictionary<string, Receiving> Names { get; } = new(StringComparer.Ordinal);

        // each name's subscription under way, until its ATTACH is answered
        public Dictionary<string, Task<Receiving>> Pending { get; } = new(StringComparer.Ordinal);

        // each held name its broker ended, attached again, until its receiver is given credit
        public Dictionary<string, Reattachment> Reattachments { get; } = new(StringComparer.Ordinal);

        public HashSet<string> LetGo { get; } = new(StringComparer.Ordinal);

        // its start settled, held or failed
        public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        // each subscription asked that has not settled
        public HashSet<Task> Subscribing { get; } = [];

        // each unsubscription its application asked and whose caller has not heard it settle
        public HashSet<Task> Leaving { get; } = [];

        // each subscription its broker refused whose call has not failed yet
        public Dictionary<Refusing, BrokerDeniedException> Refusals { get; } = [];

        public Dictionary<string, int> Losses { get; } = new(StringComparer.Ordinal);

        public bool IsOpen { get; set; }

        public bool IsUp { get; set; }

        public bool IsEnded { get; set; }

        public bool IsStopping { get; set; }

        // its stop took the names it detaches: one held after that is none of them
        public bool IsDetaching { get; set; }

        // its one stop, which a stop asked again settles with, and a start is refused until it settles
        public Task? Stopping { get; set; }

        // what dialed it, which ends its network connection
        public RacingTransportProvider? Connecting { get; set; }

        // what its TLS holds, its key among it, let go of at its end
        public TlsCredentials? Tls { get; set; }

        // its stop's drain ended: an outcome its library gives from now on is none its broker gave
        public bool IsEnding { get; set; }

        public Exception? Ended { get; set; }

        /// <summary>A publication handed to it, counted until its outcome.</summary>
        public void Handed()
        {
            lock (_gate)
            {
                _unanswered += 1;
            }
        }

        /// <summary>A publication's outcome come, or its failure: its stop told once none is left.</summary>
        public void Answered()
        {
            TaskCompletionSource? answered = null;

            lock (_gate)
            {
                _unanswered -= 1;

                if (_unanswered == 0 && _answered is not null)
                {
                    answered = _answered;
                    _answered = null;
                }
            }

            answered?.TrySetResult();
        }

        /// <summary>Settles once every publication handed to it has its outcome.</summary>
        public Task AllAnswered()
        {
            lock (_gate)
            {
                if (_unanswered == 0)
                {
                    return Task.CompletedTask;
                }

                _answered ??= new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

                return _answered.Task;
            }
        }
    }
}
