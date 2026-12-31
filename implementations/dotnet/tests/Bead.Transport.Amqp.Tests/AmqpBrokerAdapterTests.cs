using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Reflection;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading.Channels;
using Amqp;
using Amqp.Framing;
using Amqp.Handler;
using Amqp.Types;
using Bead.Tests;
using AmqpClose = Amqp.Framing.Close;
using AmqpConnection = Amqp.Connection;
using AmqpEnd = Amqp.Framing.End;
using AmqpMessage = Amqp.Message;
using AmqpSession = Amqp.Session;
using AmqpTransfer = Amqp.Framing.Transfer;

namespace Bead.Transport.Amqp.Tests;

/// <summary>
/// The adapter over AMQPNetLite against a scripted AMQP 1.0 peer, <see cref="AmqpScript"/>, which
/// answers as RabbitMQ 4 does unless a test holds a frame and answers it itself, so that every frame
/// the adapter sends is read as it goes; and, where <c>BEAD_AMQP_URL</c> names a RabbitMQ (<c>node
/// tools/amqp-broker.mjs run -- dotnet test</c>), what only a real broker shows: an id's inbox held
/// by a silent connection until its broker reaps it, a queue gone with its connection, a name its
/// permissions deny, a message past a bound, and a name's queue its consumers share. The TypeScript
/// side's <c>amqp-broker-adapter.test.ts</c> plays the same sentences.
/// </summary>
[Collection(AmqpFixture.Collection)]
public sealed class AmqpBrokerAdapterTests : IAsyncLifetime
{
    private sealed class HeldContinuations : SynchronizationContext
    {
        private readonly Channel<(SendOrPostCallback Callback, object? State)> _posted = Channel.CreateUnbounded<(SendOrPostCallback, object?)>();

        public override void Post(SendOrPostCallback callback, object? state)
        {
            _posted.Writer.TryWrite((callback, state));
        }

        private void Run((SendOrPostCallback Callback, object? State) posted)
        {
            var caller = Current;

            SetSynchronizationContext(this);
            try
            {
                posted.Callback(posted.State);
            }
            finally
            {
                SetSynchronizationContext(caller);
            }
        }

        // what it asks awaited within it
        public Task Begin(Func<Task> work)
        {
            var caller = Current;

            SetSynchronizationContext(this);
            try
            {
                return work();
            }
            finally
            {
                SetSynchronizationContext(caller);
            }
        }

        public async Task Until(Task task)
        {
            while (!task.IsCompleted)
            {
                await Task.WhenAny(task, _posted.Reader.WaitToReadAsync(Cancelled).AsTask()).WaitAsync(Patience, Cancelled);
                if (task.IsCompleted)
                {
                    break;
                }
                if (_posted.Reader.TryRead(out var posted))
                {
                    Run(posted);
                }
            }
        }
    }

    [Fact]
    public async Task Refuses_an_AMQP_1_0_id_that_is_no_token()
    {
        foreach (var id in new[] { "", "a\0b", new string('a', 65), new string('a', 65_536), "a.b", "é", "a b" })
        {
            var error = Assert.Throws<ArgumentException>(() =>
            {
                return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = id, Uri = new Uri("amqp://127.0.0.1"), Password = Password });
            });

            Assert.Equal("an AMQP 1.0 adapter's id is the user its broker authenticates, a token of base64url's alphabet, 1 to 64 characters (Parameter 'options')", error.Message);
        }

        foreach (var id in new[] { "ada", new string('a', 64), "A-_0" })
        {
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = id, Uri = new Uri("amqp://127.0.0.1"), Password = Password });
            await using var adapterEnd = AdapterEnd.Of(adapter);

            Assert.Equal(id, adapter.Id);
        }
    }

    // spec 13.4, 15.33
    [Fact]
    public void Refuses_an_AMQP_1_0_URL_whose_host_is_no_host_name_as_it_is_built_as_a_example()
    {
        const string Words = "an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host (Parameter 'options')";

        foreach (var scheme in new[] { "amqp", "amqps" })
        {
            foreach (var host in new[] { "-a.example", new string('a', 64) + ".example" })
            {
                // * .NET's Uri builds both: the refusal is the adapter's own
                var uri = new Uri($"{scheme}://{host}");
                var error = Assert.Throws<ArgumentException>(() =>
                {
                    return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Uri = uri, Password = Password });
                });

                Assert.Equal((uri.OriginalString, Words, null), (uri.OriginalString, error.Message, error.InnerException));
            }
        }
    }

    [Fact]
    public async Task Refuses_an_AMQP_1_0_URL_in_words_that_name_nothing_of_it()
    {
        const string Words = "an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host";
        string[] urls =
        [
            "http://sentinel.example/p?token=sentinel#sentinel", "unknown://sentinel.example/",
            "sentinel.example:1883", "localhost:1883", "ada:pw＠sentinel.example",
            "amqp:127.0.0.1", "amqp:/127.0.0.1", "amqp://",
            "amqp://sentinel.example:0", "amqp://sentinel.example:+1883", "amqp://sentinel.example:65536",
            "amqp://[::1]junk?token=sentinel", "amqp://sentinel.123/", @"amqp://sentinel.example\x", "",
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
                return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Uri = uri, Password = Password });
            });

            Assert.Equal(Words + " (Parameter 'options')", error.Message);
            Assert.Null(error.InnerException);
            Assert.DoesNotContain("sentinel", error.Message, StringComparison.Ordinal);
        }

        foreach (var url in new[] { "amqp://sentinel.example/?token=sentinel", "amqp://sentinel.example/#sentinel" })
        {
            var error = Assert.Throws<ArgumentException>(() =>
            {
                return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Uri = new Uri(url), Tls = CertifiedOf(false) });
            });

            Assert.Equal("an adapter's tls is carried over amqps (Parameter 'options')", error.Message);
            Assert.Null(error.InnerException);
        }
        foreach (var url in new[] { "ws://sentinel.example/?token=sentinel", "wss://[::1]junk/", "ws:sentinel.example", "ws://sentinel.example:0", "\u00A0 WS://sentinel.example/" })
        {
            var error = Assert.Throws<ArgumentException>(() =>
            {
                return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Uri = new Uri(url, UriKind.RelativeOrAbsolute), Password = Password });
            });

            Assert.Equal(Words + ": no open-source RabbitMQ 4 carries AMQP 1.0 over a WebSocket (Parameter 'options')", error.Message);
            Assert.Null(error.InnerException);
        }
        foreach (var url in new[] { "amqp://127.0.0.1:05672", "amqp://127.0.0.1:" })
        {
            var uri = new Uri(url);
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Uri = uri, Password = Password });
            await using var adapterEnd = AdapterEnd.Of(adapter);

            Assert.True(adapter.IsSecure);
            Assert.True(uri.Port is 5672 or -1);
        }

        // * amqps that names no port dials 5671 (spec 15.33; AMQP 1.0 §5.2.1)
        using var certificate = Pki.Serving("addressed-server");
        await using var securedScript = AmqpScript.Start(certificate, port: 5671);
        var secured = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions
        {
            Id = Id,
            Tls = CertifiedOf(false) with { Authorities = Pki.Read("root.pem") },
            Uri = new Uri("amqps://127.0.0.1:"),
        });
        await using var securedEnd = AdapterEnd.Of(secured);
        var securedConnection = await Started((secured, securedScript));

        Assert.Equal(Id, securedConnection.Open.ContainerId);
        await secured.Stop();
    }

    [Fact]
    public async Task Refuses_simultaneous_invalid_AMQP_options_in_one_order()
    {
        var asked = 0;
        ValueTask<string> Provider(CancellationToken _)
        {
            asked++;

            return ValueTask.FromResult(Password);
        }

        var options = new AmqpBrokerAdapterOptions { Id = "", Uri = new Uri("ftp://user@sentinel.example:0/?token=sentinel"), IdleTimeout = TimeSpan.Zero, LinkCredit = 0, MaximumMessageSize = 0, ConnectTimeout = TimeSpan.Zero, Tls = new TlsOptions { Certificate = CertifiedOf(false).Certificate }, Password = "", PasswordProvider = Provider };
        (Func<AmqpBrokerAdapterOptions, AmqpBrokerAdapterOptions> Change, string Words, bool Exact)[] rows =
        [
            ((given) => { return given; }, "IdleTimeout", false),
            ((given) => { return given with { IdleTimeout = TimeSpan.FromSeconds(1) }; }, "ConnectTimeout", false),
            ((given) => { return given with { ConnectTimeout = TimeSpan.FromSeconds(1) }; }, "LinkCredit", false),
            ((given) => { return given with { LinkCredit = 1 }; }, "MaximumMessageSize", false),
            ((given) => { return given with { MaximumMessageSize = 2_048 }; }, "an AMQP 1.0 adapter's id is the user its broker authenticates, a token of base64url's alphabet, 1 to 64 characters", true),
            ((given) => { return given with { Id = Id }; }, BrokerUrls.UserInformationRefusal, true),
            ((given) => { return given with { Uri = new Uri("ws://sentinel.example:0") }; }, "an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host: no open-source RabbitMQ 4 carries AMQP 1.0 over a WebSocket", true),
            ((given) => { return given with { Uri = new Uri("amqp://sentinel.123:0") }; }, "an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host", true),
            ((given) => { return given with { Uri = new Uri("amqp://127.0.0.1") }; }, "an adapter's tls is carried over amqps", true),
            ((given) => { return given with { Uri = new Uri("amqps://127.0.0.1") }; }, "a TLS client certificate is given with its key, and a key with its certificate", true),
            ((given) => { return given with { Tls = CertifiedOf(false) }; }, "a link takes a password or a password provider, not both", true),
            ((given) => { return given with { PasswordProvider = null }; }, "a link authenticates by its client certificate or by a password, not both", true),
            ((given) => { return given with { Tls = null, Password = null }; }, "an AMQP link authenticates by a password or by its client certificate", true),
            ((given) => { return given with { Tls = null, Password = "" }; }, "a password is a non-empty string holding no NUL", true),
            ((given) => { return given with { Password = Password, Uri = new Uri("amqp://broker.example") }; }, "a password crosses off the machine under TLS or over a leg secured elsewhere: link over amqps, or to a host on the loopback, or say its leg is secured elsewhere", true),
        ];

        foreach (var (change, expected, exact) in rows)
        {
            options = change(options);
            var error = Assert.ThrowsAny<ArgumentException>(() =>
            {
                return new AmqpBrokerAdapter(options);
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

        var adapter = new AmqpBrokerAdapter(options with { SecuredElsewhere = true });
        await using var adapterEnd = AdapterEnd.Of(adapter);

        Assert.Equal(0, asked);
    }

    [Fact]
    public void Prints_its_URL_without_its_user_information_query_or_fragment()
    {
        var options = new AmqpBrokerAdapterOptions { Id = Id, Uri = new Uri("amqp://broker.example:1883/mqtt?token=sentinel#sentinel") };
        var written = options.ToString();

        Assert.Contains("broker.example", written, StringComparison.Ordinal);
        Assert.DoesNotContain("sentinel", written, StringComparison.Ordinal);
        written = (options with { Uri = new Uri("amqp://ada:sentinel@broker.example/") }).ToString();
        Assert.Contains("(holds user information)", written, StringComparison.Ordinal);
        Assert.DoesNotContain("sentinel", written, StringComparison.Ordinal);
        written = (options with { Uri = new Uri("relative/path?token=sentinel#sentinel", UriKind.Relative) }).ToString();
        Assert.Contains("relative/path", written, StringComparison.Ordinal);
        Assert.DoesNotContain("sentinel", written, StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_fixture_subscription_binds_its_own_exclusive_queue_and_reports_its_messages_under_the_requested_topic()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, _) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        const string queueName = "bead.i.fixture";
        const string address = "/queues/bead.i.fixture";

        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, address);
        };
        var subscribing = adapter.SubscribeThrough((Name, queueName));
        var (declared, _) = await connection.NextRequest(2);
        var (bound, _) = await connection.NextRequest(3);
        var attaching = await connection.Next((frame) =>
        {
            return IsAttachOf(frame, address);
        });

        Assert.Equal(("PUT", "/queues/bead.i.fixture", "POST", "/bindings"), (declared.Method, declared.Path, bound.Method, bound.Path));
        Assert.Equal(true, ((Map)declared.Body!)["exclusive"]);
        var binding = (Map)bound.Body!;

        Assert.Equal(((object)queueName, (object)"bead.s.interop"), (binding["destination_queue"], binding["binding_key"]));
        Assert.False(subscribing.IsCompleted);
        await connection.AnswerAttach(attaching);
        await subscribing.WaitAsync(Patience, Cancelled);
        await connection.Deliver((connection.LinkOf(address), ParcelOf([7])));
        await Until(() =>
        {
            return messages.Count == 1;
        });
        var message = Assert.Single(messages);

        Assert.Equal(Name, message.Topic);
        Assert.Equal(new byte[] { 7 }, message.Payload.ToArray());
        message.Settle();
        await adapter.Stop();
    }

    [Fact]
    public async Task Exposes_its_configured_delivery_policy_before_its_link_opens()
    {
        foreach (var delivery in new[] { BrokerDelivery.AtLeastOnce, BrokerDelivery.AtMostOnce })
        {
            var adapter = AdapterOf((options) =>
            {
                return options with { Delivery = delivery };
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);

            Assert.Equal(delivery, ((IBrokerAdapter)adapter).Delivery);
            Assert.False(adapter.IsLinked);
        }

        var defaults = AdapterOf();
        await using var defaultsEnd = AdapterEnd.Of(defaults);

        Assert.Equal(BrokerDelivery.AtLeastOnce, ((IBrokerAdapter)defaults).Delivery);
    }

    // constants

    private const string Id = "ada";
    private const string Password = "secret";

    // where a test plays: against the script, or against the run's broker
    private const string Scripted = "scripted";
    private const string Fixture = "fixture";

    // when the ATTACH of a reattach let go is answered: before its name is subscribed anew, after
    // it, or never
    private const string Before = "before";
    private const string After = "after";
    private const string Never = "never";

    private const string InboxQueue = "/queues/bead.i.ada";
    private const string NameQueue = "/queues/bead.s.interop";

    private static readonly string[] Inbox = ["bead", "i", Id];
    private static readonly string[] Name = ["bead", "s", "interop"];
    private static readonly string[] PeerInbox = ["bead", "i", "peer"];
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(5);

    // a start is some fifteen round trips, near 5 seconds behind a relay that makes each take 300 ms
    private static readonly TimeSpan RelayedPatience = TimeSpan.FromSeconds(20);

    // a self-signed certificate for 127.0.0.1, its server's and its client's alike, as PEM text with
    // its key's
    private static readonly Lazy<(string Pem, string Key)> SelfSigned = new(SelfSignedOf);

    // and as its server serves it
    private static readonly Lazy<X509Certificate2> Certificate = new(CertificateOf);

    private AmqpScript _script = null!;

    // helpers

    /// <summary>Whether a broker is given, or asked for: what plays against it runs, and fails where none is.</summary>
    public static bool IsBroker
    {
        get
        {
            return AmqpFixture.IsGiven;
        }
    }

    /// <summary>Whether the fixture's TLS listener is given, or required by CI.</summary>
    public static bool IsTlsBroker
    {
        get
        {
            return Environment.GetEnvironmentVariable("BEAD_AMQP_TLS_URL") is { Length: > 0 } || Environment.GetEnvironmentVariable("BEAD_AMQP_REQUIRED") == "1";
        }
    }

    [Fact(Skip = "no broker: BEAD_AMQP_TLS_URL is not set (node tools/amqp-broker.mjs start)", SkipUnless = nameof(IsTlsBroker))]
    public async Task Starts_participants_over_amqps_with_SASL_EXTERNAL_sends_and_receives_a_parcel_and_stops_their_links()
    {
        var url = new Uri(Environment.GetEnvironmentVariable("BEAD_AMQP_TLS_URL") ?? throw new InvalidOperationException("BEAD_AMQP_TLS_URL is not set"));
        var certificates = Environment.GetEnvironmentVariable("BEAD_AMQP_CERTIFICATES") ?? throw new InvalidOperationException("BEAD_AMQP_CERTIFICATES is not set");
        var authorities = await File.ReadAllTextAsync(Environment.GetEnvironmentVariable("BEAD_AMQP_CA") ?? throw new InvalidOperationException("BEAD_AMQP_CA is not set"), Cancelled);

        // * each a leaf its fixture's own CA issues, no intermediate between (docs/support.md)
        async Task<AmqpBrokerAdapter> AdapterFor(string id)
        {
            return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions
            {
                Id = id,
                Uri = url,
                Tls = new TlsOptions
                {
                    Authorities = authorities,
                    Certificate = await File.ReadAllTextAsync(Path.Combine(certificates, $"{id}.pem"), Cancelled),
                    Key = await File.ReadAllTextAsync(Path.Combine(certificates, $"{id}.key"), Cancelled),
                },
            });
        }

        var servingAdapter = await AdapterFor("ada");
        await using var servingAdapterEnd = AdapterEnd.Of(servingAdapter);
        var callingAdapter = await AdapterFor("bob");
        await using var callingAdapterEnd = AdapterEnd.Of(callingAdapter);
        await using var serving = new BrokerParticipant(servingAdapter, new BrokerParticipantOptions { Heartbeat = Timeout.InfiniteTimeSpan });
        await using var calling = new BrokerParticipant(callingAdapter, new BrokerParticipantOptions { Heartbeat = Timeout.InfiniteTimeSpan });
        await using var server = serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        await using var client = calling.Client();
        var received = new ConcurrentQueue<byte[]>();
        var answered = new ConcurrentQueue<byte[]>();
        byte[] payload = [0xA1, 0x16, 0, 2, 0, 0, 0, 1];

        server.Message += (message, _) =>
        {
            received.Enqueue(message.Bytes.ToArray());
        };
        client.Message += (message) =>
        {
            answered.Enqueue(message.Bytes.ToArray());
        };

        try
        {
            await serving.Start().WaitAsync(Patience, Cancelled);
            await calling.Start().WaitAsync(Patience, Cancelled);
            Assert.Equal((true, true, true, true), (serving.IsLinked, calling.IsLinked, servingAdapter.IsSecure, callingAdapter.IsSecure));
            await server.Start().WaitAsync(Patience, Cancelled);
            await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            await client.Send(new TransportMessage(payload, false)).WaitAsync(Patience, Cancelled);
            await Until(() =>
            {
                return received.Count == 1;
            });
            Assert.Equal(payload, Assert.Single(received));
            var handle = Assert.Single(server.Clients).ConnectionHandle;
            Assert.NotNull(handle);
            await server.Send(new TransportMessage(payload, false), handle).WaitAsync(Patience, Cancelled);
            await Until(() =>
            {
                return answered.Count == 1;
            });
            Assert.Equal(payload, Assert.Single(answered));
            await client.CloseConnection().WaitAsync(Patience, Cancelled);
            await server.Stop().WaitAsync(Patience, Cancelled);
        }
        finally
        {
            await calling.Stop().WaitAsync(Patience, Cancelled);
            await serving.Stop().WaitAsync(Patience, Cancelled);
        }

        Assert.Equal((false, false, false, false), (calling.IsLinked, serving.IsLinked, callingAdapter.IsLinked, servingAdapter.IsLinked));
        Assert.Equal("404", await AmqpFixture.QueueStatusOf("bead.i.ada"));
        Assert.Equal("404", await AmqpFixture.QueueStatusOf("bead.i.bob"));
    }

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    public ValueTask InitializeAsync()
    {
        _script = AmqpScript.Start();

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
    private AmqpBrokerAdapter AdapterOf(Func<AmqpBrokerAdapterOptions, AmqpBrokerAdapterOptions>? changed = null)
    {
        var options = new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = _script.Uri };

        return new AmqpBrokerAdapter(changed?.Invoke(options) ?? options);
    }

    // an adapter of an id to the run's broker, through a relay where one is given
    private static AmqpBrokerAdapter BrokerAdapterOf((string Id, LinkRelay? Relay) linked, Func<AmqpBrokerAdapterOptions, AmqpBrokerAdapterOptions>? changed = null)
    {
        var options = new AmqpBrokerAdapterOptions { Id = linked.Id, Password = AmqpFixture.Password, Uri = linked.Relay?.Uri ?? AmqpFixture.Url };

        return new AmqpBrokerAdapter(changed?.Invoke(options) ?? options);
    }

    // the adapter started, its connection the script's next
    private static async Task<ScriptedConnection> Started((AmqpBrokerAdapter Adapter, AmqpScript Script) starting)
    {
        var started = starting.Adapter.Start();
        var connection = await starting.Script.Connection();

        await started.WaitAsync(Patience, Cancelled);

        return connection;
    }

    // the adapter started and its inbox subscribed: its link up
    private static async Task<ScriptedConnection> LinkUp((AmqpBrokerAdapter Adapter, AmqpScript Script) linking)
    {
        var connection = await Started(linking);

        await linking.Adapter.Subscribe(Inbox).WaitAsync(Patience, Cancelled);

        return connection;
    }

    // the messages and the downs an adapter tells, as they come
    private static (ConcurrentQueue<BrokerMessage> Messages, ConcurrentQueue<BrokerDown> Downs) HeardOf(AmqpBrokerAdapter adapter)
    {
        var messages = new ConcurrentQueue<BrokerMessage>();
        var downs = new ConcurrentQueue<BrokerDown>();

        adapter.Message += messages.Enqueue;
        adapter.Down += downs.Enqueue;

        return (messages, downs);
    }

    // polls on the real clock until it holds, within its patience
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

    // a sender's session its broker ended, its END answered and its channel freed, so that a name's
    // next session takes that channel, below its inbox's
    private static async Task Below((ScriptedConnection Connection, AmqpBrokerAdapter Adapter) below)
    {
        var (connection, adapter) = below;
        var parcels = connection.Links.First((link) =>
        {
            return !link.IsReceiver && link.Name.StartsWith("parcels-", StringComparison.Ordinal);
        });
        var from = connection.Mark;

        await connection.End(parcels.Channel);
        await connection.Next(
            (frame) =>
            {
                return frame.Performative is AmqpEnd && frame.Channel == parcels.Channel;
            },
            from: from);

        // ! its library frees that channel only once its END went and its close callbacks ran: a
        // session begun before then takes a channel above its inbox's
        await Until(() =>
        {
            return IsFreed((adapter, parcels.Channel));
        });
    }

    private const BindingFlags Hidden = BindingFlags.NonPublic | BindingFlags.Instance;

    // whether the library beneath an adapter's link holds no session on a channel of its own, read
    // from its connection's private table: nothing public tells it
    private static bool IsFreed((AmqpBrokerAdapter Adapter, ushort Channel) freed)
    {
        var sessions = (AmqpSession?[])typeof(AmqpConnection).GetField("localSessions", Hidden)!.GetValue(LibrarysOf(freed.Adapter))!;

        return freed.Channel >= sessions.Length || sessions[freed.Channel] is null;
    }

    private static object HiddenLinkOf(AmqpBrokerAdapter adapter)
    {
        return typeof(AmqpBrokerAdapter).GetField("_link", Hidden)!.GetValue(adapter)!;
    }

    // the connection its library holds beneath an adapter's link
    private static AmqpConnection LibrarysOf(AmqpBrokerAdapter adapter)
    {
        var link = HiddenLinkOf(adapter);

        return (AmqpConnection)link.GetType().GetProperty("Connection")!.GetValue(link)!;
    }

    // what a link hears of its library's connection, and what a test does behind it, on that same thread
    private sealed class HeardBehind(IHandler heard, Action<Event> behind) : IHandler
    {
        // an event its link hears nothing of
        public EventId? Also { get; init; }

        public bool CanHandle(EventId id)
        {
            return id == Also || heard.CanHandle(id);
        }

        public void Handle(Event protocolEvent)
        {
            if (protocolEvent.Id != Also)
            {
                heard.Handle(protocolEvent);
            }

            behind(protocolEvent);
        }
    }

    // the thread that writes a frame held behind it, once, until its library frees that session's channel, if it
    // does, and the next session begins, a name's
    private sealed class NextBehind : IDisposable
    {
        private readonly Traced _traced;

        public NextBehind((AmqpBrokerAdapter Adapter, ScriptedConnection Connection) linked, Func<object?, bool> isHeld)
        {
            var (adapter, connection) = linked;

            _traced = new Traced((format, args) =>
            {
                if (IsWritten || !format.StartsWith("SEND (ch={0}) {1}", StringComparison.Ordinal) || !isHeld(args[1]))
                {
                    return;
                }

                var from = connection.Mark;

                IsWritten = true;
                SpinWait.SpinUntil(() =>
                {
                    return IsFreed((adapter, (ushort)args[0]));
                }, Unmet);
                Next = Task.Run(() =>
                {
                    return adapter.Subscribe(Name);
                }, Cancelled);
                SpinWait.SpinUntil(() =>
                {
                    return connection.Frames.Skip(from).Any((frame) =>
                    {
                        return frame.Performative is Begin;
                    });
                }, Patience);
            });
        }

        // what a held thread waits at most for what the adapter no longer lets happen
        public static TimeSpan Unmet { get; } = TimeSpan.FromMilliseconds(250);

        public bool IsWritten { get; private set; }

        public Task? Next { get; private set; }

        public void Dispose()
        {
            _traced.Dispose();
        }
    }

    // what its library traces, told on the thread that traces it, which a test holds there as no broker can.
    // Process-wide, as the broker's classes run alone
    private sealed class Traced : IDisposable
    {
        public Traced(Action<string, object[]> heard)
        {
            global::Amqp.Trace.TraceListener = (_, format, args) =>
            {
                heard(format, args);
            };
            global::Amqp.Trace.TraceLevel = global::Amqp.TraceLevel.Error | global::Amqp.TraceLevel.Frame;
        }

        public void Dispose()
        {
            global::Amqp.Trace.TraceLevel = 0;
            global::Amqp.Trace.TraceListener = null;
        }
    }

    // its connection's reader held in a message's listener until `reading` is set, so that a write finds that
    // connection ended before its reader does
    private static async Task HeldReader((AmqpBrokerAdapter Adapter, ScriptedConnection Connection) held, ManualResetEventSlim reading)
    {
        var (adapter, connection) = held;
        var isRead = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        adapter.Message += (_) =>
        {
            isRead.TrySetResult();
            reading.Wait(Patience);
        };
        await connection.Deliver((connection.LinkOf(InboxQueue), ParcelOf([1])));
        await isRead.Task.WaitAsync(Patience, Cancelled);
    }

    // its connection cut, and publications to a name written until one finds it
    private static async Task WriteCut((AmqpBrokerAdapter Adapter, ScriptedConnection Connection) cut, Func<bool> isFound)
    {
        var (adapter, connection) = cut;

        connection.Cut();

        for (var each = 0; each < 100 && !isFound(); each++)
        {
            _ = Task.Run(() =>
            {
                LateFailures.Observe(adapter.Publish(ToName));
            }, Cancelled);
            await Task.Delay(5, Cancelled);
        }
    }

    // whether a frame is an ATTACH of the adapter's to or from an address
    private static bool IsAttachOf(ScriptedFrame frame, string address)
    {
        return frame.Performative is Attach attach && (attach.Role ? (attach.Source as Source)?.Address : (attach.Target as Target)?.Address) == address;
    }

    // whether a frame is the DETACH of a link of the adapter's
    private static bool IsDetachOf(ScriptedFrame frame, ScriptedLink link)
    {
        return frame.Performative is global::Amqp.Framing.Detach detach && frame.Channel == link.Channel && detach.Handle == link.Handle;
    }

    // credit to the sender of the adapter's parcels, for one more
    private static Task CreditParcels(ScriptedConnection connection)
    {
        return connection.Credit((connection.Links.First((link) =>
        {
            return link.Name.StartsWith("parcels", StringComparison.Ordinal);
        }), 1));
    }

    // whether a frame is a management request of a method, whole in one frame
    private static bool IsRequestOf(ScriptedFrame frame, string method)
    {
        if (frame.Performative is not AmqpTransfer || frame.Payload.Length == 0)
        {
            return false;
        }

        try
        {
            return AmqpMessage.Decode(new ByteBuffer(frame.Payload, 0, frame.Payload.Length, frame.Payload.Length)).Properties?.Subject == method;
        }
        catch (AmqpException)
        {
            return false;
        }
    }

    // a message of one Data section, as a broker delivers a parcel
    private static AmqpMessage ParcelOf(byte[] payload)
    {
        return new AmqpMessage { Properties = new Properties { To = "/exchanges/bead/bead.i.ada" }, BodySection = new Data { Binary = payload } };
    }

    // an OPEN of the peer's, its opener told apart by its last byte, as its name's queue holds one
    private static AmqpMessage OpenOf(byte opener)
    {
        return ParcelOf(BrokerParcels.Write(new BrokerParcel
        {
            Kind = BrokerParcelKinds.Open,
            Opener = 0xA0UL << 56 | opener,
            Sequence = 1,
            Id = "peer",
            Incarnation = UInt128.Zero,
            Bound = 65_536,
        }));
    }

    // the kinds of the parcels the adapter published to an address, in their order
    private static List<byte> KindsTo((ScriptedConnection Connection, string Address) sent)
    {
        return [.. TransfersTo(sent).Select((transfer) =>
        {
            return ((Data)transfer.Message.BodySection).Binary[1];
        })];
    }

    private static List<ScriptedTransfer> TransfersTo((ScriptedConnection Connection, string Address) sent)
    {
        return [.. sent.Connection.Transfers.Where((transfer) =>
        {
            return transfer.Message.Properties?.To == sent.Address;
        })];
    }

    // definition

    // spec 13.4.2: the platform's resolver stood in for, process-wide, as the broker's classes run alone
    [Fact]
    public async Task Reaches_a_localhost_name_on_the_loopback_whatever_the_platforms_resolver_answers()
    {
        using var resolver = new StandInResolver();
        await using var listener = new HeadListener();
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(1), Uri = new Uri($"amqp://bead-probe.localhost:{listener.Port}") };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);

        // * its protocol header reaches the listener, which answers nothing
        await FailureOf(() =>
        {
            return adapter.Start();
        });

        Assert.All(await listener.Next(), (header) =>
        {
            Assert.StartsWith("AMQP", header, StringComparison.Ordinal);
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
            var adapter = AdapterOf((options) =>
            {
                return options with { ConnectTimeout = TimeSpan.FromSeconds(1), Uri = new Uri($"amqp://{host}:{listener.Port}") };
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);

            // * its protocol header reaches the listener on 127.0.0.1, which answers nothing; judged on
            // the loopback, as it is named
            await FailureOf(() =>
            {
                return adapter.Start();
            });

            Assert.All(await listener.Next(), (header) =>
            {
                Assert.StartsWith("AMQP", header, StringComparison.Ordinal);
            });
            Assert.True(adapter.IsSecure);
        }

        Assert.Empty(resolver.Asked);
    }

    // spec 13.4, 15.33, 15.39; RFC 6066 §3; AMQP 1.0 security §5.3.3.2
    [Fact]
    public async Task Links_over_AMQP_1_0_naming_its_broker_without_its_final_dot_in_its_TLS_server_name_and_its_SASL_hostname()
    {
        // * localhost. is off the loopback, so a resolver is asked, which answers the loopback
        using var resolver = new StandInResolver(IPAddress.Loopback);
        // ! TLS 1.2 beside 1.3: on Windows, after TLS 1.2 to a host, a front of TLS 1.3 alone at that
        // host refuses a client given authorities alone, its alert ProtocolVersion. ! No client
        // certificate asked: given as a collection, it goes as its leaf alone on Linux, which the
        // front chains to no root; its SASL is EXTERNAL all the same
        var serving = new TlsFrontOptions { IsRequiring = false, Protocol = SslProtocols.Tls12 | SslProtocols.Tls13, Serving = "named-server" };

        AmqpBrokerAdapter AdapterTo(string host, int port)
        {
            return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { ConnectTimeout = TimeSpan.FromSeconds(2), Id = Id, Tls = Pki.Client(), Uri = new Uri($"amqps://{host}:{port}") });
        }

        // * under TLS, the leaf naming localhost alone, which the handshake checked: EXTERNAL
        await using (var front = TlsFront.Start(_script.Uri.Port, serving))
        {
            var adapter = AdapterTo("localhost.", front.Port);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var connection = await Started((adapter, _script));

            await adapter.Stop();

            Assert.Equal(["localhost."], resolver.Asked.Distinct());
            Assert.Equal(["localhost"], front.ServerNames.Distinct());
            Assert.Equal(("EXTERNAL", "localhost", 0), (connection.SaslInit!.Mechanism.ToString(), connection.SaslInit.HostName, connection.SaslInit.InitialResponse.Length));
        }

        // * a name the leaf does not hold refused on it, no SASL reaching the peer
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

        // * in the clear, PLAIN over a leg its application says is secured elsewhere
        await using (var adapterEnd = AdapterEnd.Of(AdapterOf((options) =>
        {
            return options with { SecuredElsewhere = true, Uri = new Uri($"amqp://localhost.:{_script.Uri.Port}") };
        })))
        {
            var adapter = adapterEnd.Adapter;
            var connection = await Started((adapter, _script));

            await adapter.Stop();

            Assert.Equal(("PLAIN", "localhost"), (connection.SaslInit!.Mechanism.ToString(), connection.SaslInit.HostName));
            Assert.Equal([0, .. Encoding.UTF8.GetBytes(Id), 0, .. Encoding.UTF8.GetBytes(Password)], connection.SaslInit.InitialResponse);
        }
    }

    // spec 13.4; RFC 3696 §2
    [Fact]
    public void Refuses_a_host_the_URL_Standard_fails_on_foo_123_or_x_20_localhost_before_any_socket_opens()
    {
        using var resolver = new StandInResolver();
        var refused = Assert.Throws<ArgumentException>(() =>
        {
            return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = new Uri("amqp://foo.123:5672") });
        });

        Assert.Equal("an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host (Parameter 'options')", refused.Message);

        // ! .NET's Uri, which the options take, refuses a percent-escaped host as it parses it
        Assert.Throws<UriFormatException>(() =>
        {
            return new Uri("amqp://x%20.localhost:5672");
        });
        Assert.Empty(resolver.Asked);
    }

    [Fact]
    public async Task Fails_its_start_over_TLS_where_its_broker_s_certificate_chains_to_no_authority_it_trusts()
    {
        await using var secured = AmqpScript.Start(Certificate.Value);

        foreach (var certificate in new[] { false, true })
        {
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions
            {
                ConnectTimeout = TimeSpan.FromSeconds(1),
                Id = Id,
                Password = certificate ? null : Password,
                Tls = certificate ? CertifiedOf(false) : null,
                Uri = secured.Uri,
            });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var failure = await FailureOf(() =>
            {
                return adapter.Start();
            });

            Assert.IsType<IOException>(failure);
            Assert.IsType<AuthenticationException>(failure.InnerException);
            Assert.DoesNotContain(Password, failure.ToString(), StringComparison.Ordinal);
            Assert.False(adapter.IsLinked);
            Assert.Empty(downs);
        }
    }

    // spec 15.39
    [Fact]
    public async Task Links_over_TLS_by_a_host_its_broker_s_certificate_names_and_fails_its_start_by_one_it_does_not()
    {
        // * the script asks a certificate of any chain: its broker judged by the PKI's root, it presents the self-signed one
        var tls = CertifiedOf(false) with { Authorities = Pki.Read("root.pem") };

        // * each leaf names one host alone, which takes it, and the other host of the same script refuses it
        foreach (var (serving, named, other) in new[] { ("named-server", "localhost", "127.0.0.1"), ("addressed-server", "127.0.0.1", "localhost") })
        {
            using var certificate = Pki.Serving(serving);
            await using var secured = AmqpScript.Start(certificate);
            var taken = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Tls = tls, Uri = new Uri($"amqps://{named}:{secured.Uri.Port}") });
            await using var takenEnd = AdapterEnd.Of(taken);

            await Started((taken, secured));
            Assert.True(taken.IsSecure);
            await taken.Stop();

            var refused = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Tls = tls, Uri = new Uri($"amqps://{other}:{secured.Uri.Port}") });
            await using var refusedEnd = AdapterEnd.Of(refused);
            var failure = await FailureOf(() =>
            {
                return refused.Start();
            });

            Assert.IsType<IOException>(failure);
            Assert.IsType<AuthenticationException>(failure.InnerException);
            Assert.False(refused.IsLinked);

            // * no OPEN came: its broker's certificate was refused before it
            await Assert.ThrowsAsync<TimeoutException>(() =>
            {
                return secured.Connection(TimeSpan.FromMilliseconds(200));
            });
        }
    }

    [Fact]
    public async Task Fails_its_queued_publications_and_pending_name_subscription_when_stopped_and_lets_none_reach_its_next_link()
    {
        _script.SenderCredit = 1;
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        };

        var adapter = AdapterOf((options) =>
        {
            // * its stop's drain bounded short: what has not gone by then fails (spec 15.24)
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(300) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Payload = (byte[])[1], Topic = Inbox }));
        var waiting = adapter.Publish(new BrokerPublication { Payload = (byte[])[2], Topic = Inbox });
        var subscribing = adapter.Subscribe(Name);

        await connection.Next((frame) =>
        {
            return frame.Performative is AmqpTransfer && !IsRequestOf(frame, "PUT") && !IsRequestOf(frame, "POST");
        });
        await connection.Next((frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        });
        Assert.Single(TransfersTo((connection, "/exchanges/bead/bead.i.ada")));
        await adapter.Stop();

        foreach (var pending in new Task[] { waiting, subscribing })
        {
            var failure = await FailureOf(() =>
            {
                return pending;
            });

            Assert.IsType<IOException>(failure);
            Assert.Equal("the link of ada stopped", failure.Message);
        }

        await connection.Closed.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
        Assert.False(adapter.IsLinked);
        Assert.Equal(0, adapter.Unsettled);
        Assert.Single(TransfersTo((connection, "/exchanges/bead/bead.i.ada")));
        _script.Holding = (_) =>
        {
            return false;
        };

        var next = await LinkUp((adapter, _script));

        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Payload = (byte[])[3], Topic = Inbox }));
        Assert.Equal((byte[])[3], ((Data)Assert.Single(next.Transfers, (transfer) =>
        {
            return transfer.Message.Properties?.To == "/exchanges/bead/bead.i.ada";
        }).Message.BodySection).Binary);
        Assert.Empty(downs);
        Assert.True(adapter.IsLinked);
    }

    [Fact]
    public async Task Fails_a_transmitted_publication_without_an_outcome_a_queued_publication_and_a_pending_name_subscription_alike_when_stopped_none_NoSubscriber()
    {
        _script.SenderCredit = 1;
        _script.Holding = (frame) =>
        {
            return (frame.Performative is AmqpTransfer && !IsRequestOf(frame, "PUT") && !IsRequestOf(frame, "POST")) || IsAttachOf(frame, NameQueue);
        };

        var adapter = AdapterOf((options) =>
        {
            // * its stop's drain bounded short: what has not gone by then fails (spec 15.24)
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(300) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var sent = adapter.Publish(new BrokerPublication { Payload = (byte[])[1], Topic = Inbox });
        var waiting = adapter.Publish(new BrokerPublication { Payload = (byte[])[2], Topic = Inbox });
        var subscribing = adapter.Subscribe(Name);

        await connection.Next((frame) =>
        {
            return frame.Performative is AmqpTransfer && !IsRequestOf(frame, "PUT") && !IsRequestOf(frame, "POST");
        });
        await connection.Next((frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        });
        await adapter.Stop();

        // * its library releases what an ending session held: none of it is the broker's released
        foreach (var pending in new Task[] { sent, waiting, subscribing })
        {
            var failure = await FailureOf(() =>
            {
                return pending;
            });

            Assert.IsType<IOException>(failure);
            Assert.Equal("the link of ada stopped", failure.Message);
        }

        await connection.Closed.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
        Assert.False(adapter.IsLinked);
        Assert.Equal(0, adapter.Unsettled);
        Assert.Equal(1, connection.Frames.Count((frame) =>
        {
            return frame.Performative is AmqpTransfer && !IsRequestOf(frame, "PUT") && !IsRequestOf(frame, "POST");
        }));
    }

    [Fact]
    public async Task Fails_an_inbox_subscription_awaiting_its_ATTACH_with_its_stop_and_tells_no_loss_spec_15_33()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await Started((adapter, _script));

        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, InboxQueue);
        };

        var subscribing = adapter.Subscribe(Inbox);

        await connection.Next((frame) =>
        {
            return IsAttachOf(frame, InboxQueue);
        });
        await adapter.Stop();
        var failure = await FailureOf(() =>
        {
            return subscribing;
        });

        Assert.IsType<IOException>(failure);
        Assert.Equal("the link of ada stopped", failure.Message);
        await connection.Closed.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
        Assert.False(adapter.IsLinked);
    }

    [Fact]
    public async Task Names_its_brokers_refusal_of_a_name_or_of_an_OPEN_though_its_connection_ends_right_behind_it_spec_15_21_15_24()
    {
        for (var attempt = 0; attempt < 48; attempt++)
        {
            // * a start, then a connect, refused by its session's end, a connect by its OPEN's outcome, and one
            // by the end of its fresh sender's session; then that start and that last connect, refused with their
            // session's BEGIN
            var path = attempt % 6;
            await using var script = AmqpScript.Start();
            await using var participant = new BrokerParticipant(
                new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri }),
                new BrokerParticipantOptions { Heartbeat = Timeout.InfiniteTimeSpan, Reconnects = false });
            var starting = participant.Start();
            var link = await script.Connection();
            var error = new Error(new Symbol("amqp:unauthorized-access"));

            await starting.WaitAsync(Patience, Cancelled);

            if (path is 3 or 5)
            {
                var opens = link.Links.First((each) =>
                {
                    return !each.IsReceiver && each.Name.StartsWith("opens", StringComparison.Ordinal);
                });
                var ending = link.Frames.Count;

                await link.End(opens.Channel);
                await link.Next(
                    (frame) =>
                    {
                        return frame.Performative is AmqpEnd && frame.Channel == opens.Channel;
                    },
                    from: ending);
            }

            Func<ScriptedFrame, bool> isAsked = (frame) =>
            {
                return path switch
                {
                    0 => IsAttachOf(frame, "/queues/bead.s.denied"),
                    3 => frame.Performative is Attach { Role: false },
                    4 or 5 => frame.Performative is Begin,
                    _ => frame.Performative is AmqpTransfer && frame.Payload.Length > 0,
                };
            };
            var from = link.Frames.Count;

            // ! the ATTACH that follows an answered BEGIN is held with it: answered before the END, it grants the name
            script.Holding = (frame) =>
            {
                return isAsked(frame) || (path > 3 && frame.Performative is Attach);
            };

            var refused = path is 0 or 4
                ? participant.Server(new BrokerTransportServerOptions { Names = ["denied"] }).Start()
                : participant.Client().Connect(new BrokerTransportClientConnectOptions { Server = "denied", Timeout = Patience });
            var asked = await link.Next(isAsked, from: from);

            if (path == 2)
            {
                await Until(() =>
                {
                    return TransfersTo((link, "/exchanges/bead/bead.s.denied")).Count == 1;
                });
                await link.Settle(TransfersTo((link, "/exchanges/bead/bead.s.denied")).Single(), new Rejected { Error = error });
            }
            else if (path > 3)
            {
                await Task.WhenAll(
                    link.Send(asked.Channel, new Begin { RemoteChannel = asked.Channel, NextOutgoingId = 0, IncomingWindow = 2_048, OutgoingWindow = 2_048 }),
                    link.End(asked.Channel, error));
            }
            else
            {
                await link.End(asked.Channel, error);
            }

            await link.Close();

            var failure = await FailureOf(() =>
            {
                return refused;
            });

            Assert.Contains("amqp:unauthorized-access", failure.Message, StringComparison.Ordinal);
            Assert.IsType<BrokerDeniedException>(path is 0 or 4 ? failure : failure.InnerException);
        }
    }

    [Theory]
    [InlineData("PUT")]
    [InlineData("POST")]
    [InlineData("DETACH")]
    [InlineData("END")]
    public async Task Names_its_brokers_refusal_of_its_inbox_by_its_managements_answer_its_ATTACH_or_its_sessions_end_though_its_connection_ends_right_behind_it_spec_15_21_15_24(string way)
    {
        for (var attempt = 0; attempt < 12; attempt++)
        {
            await using var script = AmqpScript.Start();

            script.Holding = (frame) =>
            {
                return way switch
                {
                    "PUT" => frame.Performative is AmqpTransfer,
                    "POST" => frame.Performative is AmqpTransfer { DeliveryId: 1 },
                    _ => IsAttachOf(frame, InboxQueue),
                };
            };

            await using var participant = new BrokerParticipant(
                new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri }),
                new BrokerParticipantOptions { Heartbeat = Timeout.InfiniteTimeSpan, Reconnects = false });
            var starting = participant.Start();
            var link = await script.Connection();
            var error = new Error(new Symbol("amqp:unauthorized-access"));

            if (way is "PUT" or "POST")
            {
                var (_, asked) = await link.NextRequest(way == "PUT" ? 0 : 1);

                // * its credit read first, so that the answer goes ahead of the CLOSE
                await Until(() =>
                {
                    return link.Links.Last((each) =>
                    {
                        return each.IsReceiver;
                    }).Credit > 0;
                });
                await Task.WhenAll(link.Answer(asked, ("400", "refused")), link.Close());
            }
            else
            {
                var asked = await link.Next((frame) =>
                {
                    return IsAttachOf(frame, InboxQueue);
                });

                await Task.WhenAll(way == "END" ? link.End(asked.Channel, error) : link.AnswerAttach(asked, error), link.Close());
            }

            var failure = await FailureOf(() =>
            {
                return starting;
            });

            Assert.IsType<BrokerDeniedException>(failure);
            Assert.Contains(way is "PUT" or "POST" ? "400, refused" : "amqp:unauthorized-access", failure.Message, StringComparison.Ordinal);
        }
    }

    [Theory]
    [InlineData("PUT", "END")]
    [InlineData("PUT", "DETACH")]
    [InlineData("POST", "END")]
    [InlineData("POST", "DETACH")]
    [InlineData("PUT", "CLOSE")]
    [InlineData("POST", "CLOSE")]
    [InlineData("PUT", Fixture, Skip = AmqpFixture.Reason, SkipUnless = nameof(IsBroker))]
    public async Task Names_its_brokers_refusal_of_its_inbox_by_the_end_of_its_managements_session_or_link_though_its_connection_ends_right_behind_it_and_never_by_that_connections_end_alone_spec_15_21_15_24_15_33(string method, string way)
    {
        const string Refused = "amqp:unauthorized-access";

        if (way == Fixture)
        {
            // * another's inbox, which its broker's permissions refuse it
            var refused = BrokerAdapterOf((Id, null));
            await using var refusedEnd = AdapterEnd.Of(refused);

            await refused.Start().WaitAsync(Patience, Cancelled);
            Assert.Contains(Refused, (await Assert.ThrowsAsync<BrokerDeniedException>(() =>
            {
                return refused.Subscribe(["bead", "i", "other"]).WaitAsync(Patience, Cancelled);
            })).Message, StringComparison.Ordinal);

            return;
        }

        for (var attempt = 0; attempt < 12; attempt++)
        {
            await using var script = AmqpScript.Start();

            script.Holding = (frame) =>
            {
                return IsRequestOf(frame, method);
            };

            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var link = await Started((adapter, script));
            var subscribing = adapter.Subscribe(Inbox);
            var error = new Error(new Symbol(Refused));

            await link.NextRequest(method == "PUT" ? 0 : 1);

            var asked = link.Links.First((each) =>
            {
                return each.Address == AmqpManagement.Node && !each.IsReceiver;
            });

            await Task.WhenAll(
                way switch
                {
                    "END" => link.End(asked.Channel, error),
                    "DETACH" => link.Detach(asked, error),
                    _ => Task.CompletedTask,
                },
                link.Close());

            var failure = await FailureOf(() =>
            {
                return subscribing;
            });

            if (way == "CLOSE")
            {
                Assert.IsNotType<BrokerDeniedException>(failure);
            }
            else
            {
                Assert.IsType<BrokerDeniedException>(failure);
                Assert.Contains(Refused, failure.Message, StringComparison.Ordinal);
            }

            // * its stop settles once what its link's end tells was told
            await adapter.Stop().WaitAsync(Patience, Cancelled);
            Assert.Empty(downs);
        }
    }

    [Theory]
    [InlineData("400")]
    [InlineData("400, CLOSE")]
    [InlineData("400, END, CLOSE")]
    [InlineData("END")]
    [InlineData("END, CLOSE")]
    [InlineData("DETACH")]
    [InlineData("ATTACH")]
    public async Task Tells_its_link_lost_behind_its_brokers_refusal_of_an_inbox_asked_again_while_it_is_up_spec_15_24_15_33(string way)
    {
        for (var attempt = 0; attempt < 12; attempt++)
        {
            await using var script = AmqpScript.Start();
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var link = await LinkUp((adapter, script));

            await adapter.Unsubscribe(Inbox).WaitAsync(Patience, Cancelled);

            var error = new Error(new Symbol("amqp:unauthorized-access"));
            var from = link.Mark;

            script.Holding = (frame) =>
            {
                return way == "ATTACH" ? IsAttachOf(frame, InboxQueue) : IsRequestOf(frame, "PUT");
            };

            Task? subscribing = null;
            var downs = new ConcurrentQueue<bool>();

            // * whether its refusal was told by then
            adapter.Down += (_) =>
            {
                downs.Enqueue(Volatile.Read(ref subscribing)?.IsFaulted == true);
            };
            Volatile.Write(ref subscribing, adapter.Subscribe(Inbox));

            if (way == "ATTACH")
            {
                var asked = await link.Next(
                    (frame) =>
                    {
                        return IsAttachOf(frame, InboxQueue);
                    },
                    from: from);

                await link.End(asked.Channel, error);
            }
            else
            {
                var (_, asked) = await link.NextRequest(3);
                var sender = link.Links.Last((each) =>
                {
                    return each.Address == AmqpManagement.Node && !each.IsReceiver;
                });

                if (way.StartsWith("400", StringComparison.Ordinal))
                {
                    await link.Answer(asked, ("400", "refused"));
                }

                if (way == "DETACH")
                {
                    await link.Detach(sender, error);
                }

                if (way.Contains("END", StringComparison.Ordinal))
                {
                    await link.End(asked.Channel, error);
                }

                if (way.EndsWith("CLOSE", StringComparison.Ordinal))
                {
                    await link.Close();
                }
            }

            var refusal = Assert.IsType<BrokerDeniedException>(await FailureOf(() =>
            {
                return subscribing;
            }));

            // * by the first refusal it read, whatever its session's end says behind it
            Assert.Equal(way.StartsWith("400", StringComparison.Ordinal), refusal.Message.Contains("400", StringComparison.Ordinal));
            await Until(() =>
            {
                return !downs.IsEmpty;
            });
            Assert.False(adapter.IsLinked);

            // * its stop settles once what its link's end tells was told
            await adapter.Stop().WaitAsync(Patience, Cancelled);
            Assert.True(Assert.Single(downs));
        }
    }

    [Theory]
    [InlineData("ATTACH")]
    [InlineData("PUT")]
    public async Task Fails_an_inbox_asked_again_by_its_callers_cancel_never_as_refused_by_the_END_that_answers_its_own_spec_15_24(string unanswered)
    {
        for (var attempt = 0; attempt < 24; attempt++)
        {
            await using var script = AmqpScript.Start();
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var link = await LinkUp((adapter, script));

            await adapter.Unsubscribe(Inbox).WaitAsync(Patience, Cancelled);

            var from = link.Mark;
            bool IsUnanswered(ScriptedFrame frame)
            {
                return unanswered == "PUT" ? IsRequestOf(frame, "PUT") : IsAttachOf(frame, AmqpManagement.Node);
            }

            script.Holding = IsUnanswered;

            using var cancel = new CancellationTokenSource();
            var subscribing = adapter.Subscribe(Inbox, new BrokerSubscription { CancellationToken = cancel.Token });

            await link.Next(IsUnanswered, from: from);
            await cancel.CancelAsync();
            Assert.IsType<OperationCanceledException>(await FailureOf(() =>
            {
                return subscribing;
            }));
        }
    }

    [Fact]
    public async Task Fails_an_inbox_asked_again_as_lost_never_as_refused_its_managements_session_and_its_connection_ended_behind_its_bindings_answer_spec_15_24_15_33()
    {
        for (var attempt = 0; attempt < 24; attempt++)
        {
            await using var script = AmqpScript.Start();
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var link = await LinkUp((adapter, script));

            await adapter.Unsubscribe(Inbox).WaitAsync(Patience, Cancelled);
            script.Holding = (frame) =>
            {
                // ! its receiver never attached, and its own END unanswered: the END below is the one its management's
                // session ends by, never one that a session begun on the same channel meets, however late it goes
                return IsRequestOf(frame, "POST") || IsAttachOf(frame, InboxQueue) || frame.Performative is AmqpEnd;
            };

            var subscribing = adapter.Subscribe(Inbox);
            var (_, asked) = await link.NextRequest(4);

            await link.Answer(asked, ("204", null));
            await link.End(asked.Channel, new Error(new Symbol("amqp:unauthorized-access")));
            await link.Close();

            Assert.IsNotType<BrokerDeniedException>(await FailureOf(() =>
            {
                return subscribing;
            }));

            // * its link heard down by then, as by its twin
            Assert.Single(downs);
            await adapter.Stop().WaitAsync(Patience, Cancelled);
            Assert.Single(downs);
        }
    }

    [Theory]
    [InlineData("cancel")]
    [InlineData("silence")]
    [InlineData("CLOSE")]
    public async Task Fails_an_inbox_its_broker_did_not_refuse_once_its_links_loss_was_told_spec_15_24(string way)
    {
        await using var script = AmqpScript.Start();
        var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions
        {
            Id = Id,
            Password = Password,
            Uri = script.Uri,
            ConnectTimeout = way == "silence" ? TimeSpan.FromSeconds(1) : Patience,
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, script));

        await adapter.Unsubscribe(Inbox).WaitAsync(Patience, Cancelled);
        script.Holding = (frame) =>
        {
            return IsRequestOf(frame, "PUT");
        };

        using var cancel = new CancellationTokenSource();
        var asked = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);
        var settled = new ConcurrentQueue<bool>();

        adapter.Down += (_) =>
        {
            // * long enough for a call that does not wait for this listener
            settled.Enqueue(Task.WaitAny([asked.Task.GetAwaiter().GetResult()], 250) == 0);
        };

        var subscribing = adapter.Subscribe(Inbox, new BrokerSubscription { CancellationToken = cancel.Token });

        asked.SetResult(subscribing);
        await link.NextRequest(3);

        if (way == "cancel")
        {
            await cancel.CancelAsync();
        }

        if (way == "CLOSE")
        {
            await link.Close();
        }

        var failure = await FailureOf(() =>
        {
            return subscribing;
        });

        Assert.IsNotType<BrokerDeniedException>(failure);

        if (way == "CLOSE")
        {
            // * in the words of that loss, never in those its library ends the request with
            Assert.StartsWith($"the link of {Id} was lost", failure.Message, StringComparison.Ordinal);
        }

        Assert.False(Assert.Single(settled));
    }

    [Theory]
    [InlineData("400")]
    [InlineData("END")]
    [InlineData("CLOSE")]
    [InlineData("cut")]
    [InlineData("stop")]
    [InlineData("bound")]
    public async Task Fails_the_let_go_of_a_name_once_its_links_loss_was_told_its_DETACH_unanswered_spec_15_24_15_34(string way)
    {
        await using var script = AmqpScript.Start();
        var clock = way == "bound" ? new SteppingClock(DateTimeOffset.UnixEpoch) : null;

        // * a let-go's bound under the 5 seconds that a connection its broker does not close is kept
        var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, ConnectTimeout = clock is null ? RelayedPatience : TimeSpan.FromSeconds(4), Platform = clock });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        if (way == "400")
        {
            await adapter.Unsubscribe(Inbox).WaitAsync(Patience, Cancelled);
        }

        script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach || IsRequestOf(frame, "PUT") || (way == "bound" && frame.Performative is AmqpClose);
        };

        var from = link.Mark;
        var leaving = adapter.Unsubscribe(Name);
        var settled = new ConcurrentQueue<bool>();

        adapter.Down += (_) =>
        {
            // * its own bound, passed while its loss is told
            Task.WaitAll(clock?.Advance(TimeSpan.FromSeconds(4)) ?? Task.CompletedTask);

            // * long enough for a let-go that does not wait for this listener
            settled.Enqueue(Task.WaitAny([leaving], 250) == 0);
        };
        await link.Next(
            (frame) =>
            {
                return frame.Performative is global::Amqp.Framing.Detach;
            },
            from: from);

        if (way == "400")
        {
            var refused = adapter.Subscribe(Inbox);
            var (_, asked) = await link.NextRequest(3);

            await link.Answer(asked, ("400", "refused"));
            Assert.IsType<BrokerDeniedException>(await FailureOf(() =>
            {
                return refused;
            }));
        }

        if (way is "END" or "bound")
        {
            await link.End(link.LinkOf(InboxQueue).Channel, new Error(new Symbol("amqp:resource-deleted")));
        }

        if (way == "CLOSE")
        {
            await link.Close();
        }

        if (way == "cut")
        {
            link.Cut();
        }

        if (way == "stop")
        {
            await adapter.Stop().WaitAsync(Patience * 2, Cancelled);
        }

        Assert.IsType<IOException>(await FailureOf(() =>
        {
            return leaving;
        }));

        // * a stop tells no loss
        Assert.Equal(way == "stop" ? [] : [false], settled);
    }

    [Fact]
    public async Task Lets_a_name_go_by_its_DETACH_though_its_connection_ends_right_behind_it_spec_15_24_15_34()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach;
        };

        var from = link.Mark;
        var context = SynchronizationContext.Current;
        Task leaving;

        // * what its let-go does once its DETACH came, held until its connection's end was read too
        SynchronizationContext.SetSynchronizationContext(new Behind(AmqpEndpoints.EndOf(LibrarysOf(adapter))));

        try
        {
            leaving = adapter.Unsubscribe(Name);
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(context);
        }

        await link.Next(
            (frame) =>
            {
                return frame.Performative is global::Amqp.Framing.Detach;
            },
            from: from);
        await link.Detach(link.LinkOf(NameQueue));
        await link.Close();
        await leaving.WaitAsync(Patience, Cancelled);
        Assert.False(adapter.IsLinked);
    }

    [Fact]
    public async Task Fails_an_inbox_by_its_links_loss_never_by_a_refusal_read_behind_it_spec_15_24()
    {
        // ! again and again: that refusal is read behind the loss only where it comes before its link's own CLOSE
        for (var attempt = 0; attempt < 24; attempt++)
        {
            await using var script = AmqpScript.Start();
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var link = await LinkUp((adapter, script));

            script.Holding = (frame) =>
            {
                return IsRequestOf(frame, "PUT");
            };

            // * a second inbox, whose link is lost by the end of the first one's session
            var subscribing = adapter.Subscribe(["bead", "i", "other"]);
            var (_, asked) = await link.NextRequest(2);

            await link.End(link.LinkOf(InboxQueue).Channel, new Error(new Symbol("amqp:resource-deleted")));
            await link.Answer(asked, ("400", "refused"));

            var lost = Assert.IsType<IOException>(await FailureOf(() =>
            {
                return subscribing;
            }));

            Assert.StartsWith($"the link of {Id} lost its inbox", lost.Message, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task Closes_the_connection_of_a_link_that_ended_while_a_listener_of_its_down_still_runs_spec_15_33()
    {
        await using var script = AmqpScript.Start();
        var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await LinkUp((adapter, script));
        var closed = new ConcurrentQueue<bool>();

        adapter.Down += (_) =>
        {
            var closing = link.Next((frame) =>
            {
                return frame.Performative is AmqpClose;
            });

            Task.WaitAny([closing], Patience);
            closed.Enqueue(closing.IsCompletedSuccessfully);
        };

        await adapter.Unsubscribe(Inbox).WaitAsync(Patience, Cancelled);
        script.Holding = (frame) =>
        {
            return IsRequestOf(frame, "PUT");
        };

        var subscribing = adapter.Subscribe(Inbox);
        var (_, asked) = await link.NextRequest(3);

        // ! a connection its broker leaves open, whose names it would hand their messages until it is closed
        await link.Answer(asked, ("400", "refused"));
        Assert.IsType<BrokerDeniedException>(await FailureOf(() =>
        {
            return subscribing;
        }));
        await adapter.Stop().WaitAsync(Patience * 2, Cancelled);
        Assert.True(Assert.Single(closed));
    }

    [Fact]
    public Task Hands_a_message_to_each_of_its_listeners_ahead_of_its_links_down_though_the_first_still_runs_as_that_link_is_cut_spec_15_33()
    {
        return EndBehindMessage(false);
    }

    [Fact]
    public Task Tells_its_down_past_its_delivery_bound_and_hands_nothing_more_to_its_listeners_spec_15_33()
    {
        return EndBehindMessage(true);
    }

    private static async Task EndBehindMessage(bool expires)
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var bound = TimeSpan.FromSeconds(4);
        await using var script = AmqpScript.Start();
        var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, ConnectTimeout = bound, Platform = clock });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var release = new ManualResetEventSlim();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var heard = new ConcurrentQueue<string>();
        var down = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        adapter.Message += (_) =>
        {
            entered.SetResult();
            release.Wait(Patience);

            throw new InvalidOperationException("a message listener that throws");
        };
        adapter.Message += (_) =>
        {
            heard.Enqueue("message");
        };
        adapter.Down += (_) =>
        {
            heard.Enqueue("down");
            down.SetResult();
        };

        var link = await LinkUp((adapter, script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        await adapter.Subscribe(NameOf("other")).WaitAsync(Patience, Cancelled);
        script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach;
        };

        var from = link.Mark;
        var leaving = adapter.Unsubscribe(NameOf("other"));

        await link.Next(
            (frame) =>
            {
                return frame.Performative is global::Amqp.Framing.Detach;
            },
            from: from);
        await link.Deliver((link.LinkOf(NameQueue), ParcelOf([1])));
        await entered.Task.WaitAsync(Patience, Cancelled);

        try
        {
            await clock.Advance(bound);
            await Until(() =>
            {
                return clock.Dues().Contains(bound) || !heard.IsEmpty;
            });

            if (expires)
            {
                Assert.Empty(heard);
                await clock.Advance(bound);
                await Until(() =>
                {
                    return !heard.IsEmpty;
                });
            }
        }
        finally
        {
            release.Set();
        }

        Assert.IsType<IOException>(await FailureOf(() =>
        {
            return leaving;
        }));
        await down.Task.WaitAsync(Patience, Cancelled);
        await link.Closed.WaitAsync(Patience, Cancelled);
        Assert.Equal(expires ? ["down"] : ["message", "down"], heard);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Reports_once_as_a_server_of_two_names_stops_that_its_broker_let_neither_go_spec_15_21(bool holdsClose)
    {
        var clock = holdsClose ? null : new SteppingClock(DateTimeOffset.UnixEpoch);
        var bound = TimeSpan.FromMilliseconds(500);
        await using var script = AmqpScript.Start();
        var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, ConnectTimeout = bound, Platform = clock });
        await using var participant = new BrokerParticipant(adapter, new BrokerParticipantOptions { Heartbeat = Timeout.InfiniteTimeSpan });
        var heard = new ConcurrentQueue<string>();
        var lost = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        participant.Error += (reason) =>
        {
            heard.Enqueue(reason.Message);
        };
        adapter.Down += (_) =>
        {
            lost.TrySetResult();
        };

        var server = participant.Server(new BrokerTransportServerOptions { Names = ["one", "two"] });

        await participant.Start().WaitAsync(Patience, Cancelled);
        await server.Start().WaitAsync(Patience, Cancelled);
        var link = await script.Connection();
        var from = link.Mark;

        script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach || (holdsClose && frame.Performative is AmqpClose);
        };

        var stopping = server.Stop();

        await link.Next((frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach || (holdsClose && frame.Performative is AmqpClose);
        }, from: from);
        await Until(() =>
        {
            return link.Frames.Skip(from).Count((frame) =>
            {
                return frame.Performative is global::Amqp.Framing.Detach || (holdsClose && frame.Performative is AmqpClose);
            }) == 2;
        });

        if (clock is not null)
        {
            await clock.Advance(bound);
        }

        await lost.Task.WaitAsync(Patience, Cancelled);
        await stopping.WaitAsync(Patience, Cancelled);

        link.Cut();

        var report = Assert.Single(heard);
        Assert.Matches("it let the name bead[.]s[.](one|two) go", report);
    }

    [Fact]
    public async Task Tells_the_down_of_a_link_its_refused_inbox_ended_though_the_next_is_up_where_a_start_was_asked_right_behind_that_refusal_spec_15_24()
    {
        await using var script = AmqpScript.Start();
        var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var isUpAgain = new ManualResetEventSlim();
        var linked = new ConcurrentQueue<bool>();

        adapter.Down += (_) =>
        {
            isUpAgain.Wait(Patience);
            linked.Enqueue(adapter.IsLinked);
        };

        var link = await LinkUp((adapter, script));

        await adapter.Unsubscribe(Inbox).WaitAsync(Patience, Cancelled);
        script.Holding = (frame) =>
        {
            return IsRequestOf(frame, "PUT");
        };

        var subscribing = adapter.Subscribe(Inbox);
        var (_, asked) = await link.NextRequest(3);

        await link.Answer(asked, ("400", "refused"));
        Assert.IsType<BrokerDeniedException>(await FailureOf(() =>
        {
            return subscribing;
        }));
        script.Holding = (_) =>
        {
            return false;
        };
        await LinkUp((adapter, script));
        isUpAgain.Set();
        await Until(() =>
        {
            return !linked.IsEmpty;
        });
        Assert.True(Assert.Single(linked));
    }

    [Fact]
    public async Task Fails_an_inbox_by_its_callers_cancel_never_as_refused_by_an_END_read_behind_it_spec_15_24()
    {
        await using var script = AmqpScript.Start();
        var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await Started((adapter, script));
        using var cancel = new CancellationTokenSource();

        // ! that END read, its answer come, while what asks the inbox has not unwound yet
        adapter.InboxDeclared = async (token) =>
        {
            var channel = link.Links.Last((each) =>
            {
                return each.Address == AmqpManagement.Node;
            }).Channel;

            await cancel.CancelAsync();
            await link.End(channel, new Error(new Symbol("amqp:unauthorized-access")));
            await link.Next((frame) =>
            {
                return frame.Channel == channel && frame.Performative is AmqpEnd;
            });
            token.ThrowIfCancellationRequested();
        };

        Assert.IsType<OperationCanceledException>(await FailureOf(() =>
        {
            return adapter.Subscribe(Inbox, new BrokerSubscription { CancellationToken = cancel.Token });
        }));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Refuses_its_inbox_as_its_managements_session_ends_behind_the_declarations_answer_and_fails_it_by_its_stop_once_that_was_asked_spec_15_33(bool isStopped)
    {
        await using var script = AmqpScript.Start();

        script.Holding = (frame) =>
        {
            return frame.Performative is AmqpTransfer;
        };

        var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var link = await Started((adapter, script));

        // * no outcome to it, so that a stop drains it as that session ends
        var publishing = adapter.Publish(new BrokerPublication { Payload = new byte[] { 1 }, Topic = Name });
        var subscribing = adapter.Subscribe(Inbox);
        var (_, asked) = await link.NextRequest(0);
        var stopping = Task.CompletedTask;

        if (isStopped)
        {
            stopping = adapter.Stop();
        }
        else
        {
            await link.Answer(asked, ("201", new Map()));
        }

        await link.End(asked.Channel, new Error(new Symbol("amqp:unauthorized-access")));

        var failure = await FailureOf(() =>
        {
            return subscribing;
        });

        if (isStopped)
        {
            Assert.IsNotType<BrokerDeniedException>(failure);
            Assert.Contains("stopped", failure.Message, StringComparison.Ordinal);
        }
        else
        {
            Assert.IsType<BrokerDeniedException>(failure);
        }

        await FailureOf(() =>
        {
            return publishing;
        });
        await stopping.WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Settles_a_start_whose_name_its_broker_granted_then_ended_its_connection_right_behind_that_end_refusing_nothing_spec_15_21_15_24()
    {
        for (var attempt = 0; attempt < 24; attempt++)
        {
            await using var script = AmqpScript.Start();
            await using var participant = new BrokerParticipant(
                new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri }),
                new BrokerParticipantOptions { Heartbeat = Timeout.InfiniteTimeSpan, Reconnects = false });
            var linking = participant.Start();
            var link = await script.Connection();

            await linking.WaitAsync(Patience, Cancelled);

            Func<ScriptedFrame, bool> isAsked = (frame) =>
            {
                return IsAttachOf(frame, "/queues/bead.s.granted");
            };

            script.Holding = isAsked;

            var starting = participant.Server(new BrokerTransportServerOptions { Names = ["granted"] }).Start();
            var asked = await link.Next(isAsked);

            // * its ATTACH, its session's END and its CLOSE behind each other
            await Task.WhenAll(link.AnswerAttach(asked), link.End(asked.Channel, new Error(new Symbol("amqp:resource-deleted"))), link.Close());
            await starting.WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task Reads_each_outcome_its_broker_gave_before_it_ended_its_connection_and_fails_as_lost_never_as_refused_each_publication_it_gave_none_spec_15_21_15_24()
    {
        for (var attempt = 0; attempt < 24; attempt++)
        {
            await using var script = AmqpScript.Start();
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var connection = await LinkUp((adapter, script));
            var opens = connection.Links.Single((each) =>
            {
                return each.Name.StartsWith("opens", StringComparison.Ordinal);
            });
            var isTaken = attempt % 2 == 0;

            script.Holding = (frame) =>
            {
                return frame.Performative is AmqpTransfer && frame.Channel == opens.Channel;
            };

            Task<BrokerPublished>[] handed = [.. Enumerable.Range(0, 64).Select((_) =>
            {
                return adapter.Publish(ToName);
            })];

            // * others still written, from threads of their own, as its connection ends
            Task<Exception>[] writing = [.. Enumerable.Range(0, 4).Select((_) =>
            {
                return Task.Run(() =>
                {
                    return FailureOf(async () =>
                    {
                        while (true)
                        {
                            await adapter.Publish(ToPeer);
                        }
                    });
                });
            })];

            await Until(() =>
            {
                return connection.Transfers.Count((transfer) =>
                {
                    return transfer.Channel == opens.Channel;
                }) == handed.Length;
            });

            var held = connection.Transfers.Where((transfer) =>
            {
                return transfer.Channel == opens.Channel;
            });

            await Task.WhenAll([.. held.Select((transfer) =>
            {
                return connection.Settle(transfer, isTaken ? new Accepted() : new Released());
            }), connection.Close()]);

            foreach (var published in handed)
            {
                Assert.Equal(isTaken ? BrokerPublished.Taken : BrokerPublished.NoSubscriber, await published.WaitAsync(Patience, Cancelled));
            }

            foreach (var failure in await Task.WhenAll(writing).WaitAsync(Patience, Cancelled))
            {
                Assert.StartsWith("the link of ada ", failure.Message, StringComparison.Ordinal);
            }
        }
    }

    [Fact]
    public async Task Tells_each_publication_its_outcome_or_the_end_of_the_session_that_held_it_others_written_as_that_session_ends_and_keeps_its_link_spec_15_33()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var ended = new HashSet<ushort>();
        var transfers = 0;

        // * one transfer in ten ends the session it came on, and nothing more is answered there until a
        // BEGIN opens its channel anew
        _script.Holding = (frame) =>
        {
            if (frame.Performative is Begin)
            {
                ended.Remove(frame.Channel);
            }

            if (frame.Performative is not AmqpTransfer || ended.Contains(frame.Channel))
            {
                return ended.Contains(frame.Channel);
            }

            transfers += 1;

            if (transfers % 10 != 0)
            {
                return false;
            }

            ended.Add(frame.Channel);
            _ = connection.End(frame.Channel, new Error(new Symbol("amqp:resource-deleted")));

            return true;
        };

        var told = await Task.WhenAll(Enumerable.Range(0, 12).Select((_) =>
        {
            return Task.Run(async () =>
            {
                List<string> said = [];

                for (var each = 0; each < 400; each++)
                {
                    try
                    {
                        said.Add((await adapter.Publish(ToName).WaitAsync(Patience, Cancelled)).ToString());
                    }
                    catch (BrokerDeniedException reason)
                    {
                        said.Add(reason.Message);
                    }
                }

                return said;
            });
        }));

        Assert.Equal(
            [nameof(BrokerPublished.Taken), "the broker of ada ended the session that sends to names: amqp:resource-deleted"],
            told.SelectMany((said) =>
            {
                return said;
            }).Distinct().Order(StringComparer.Ordinal));
        Assert.Equal((true, 0), (adapter.IsLinked, downs.Count));
    }

    [Fact]
    public async Task Attaches_again_each_name_whose_session_its_broker_ends_as_a_message_of_it_is_settled_and_keeps_its_link_spec_15_33()
    {
        string[] names = ["n0", "n1", "n2", "n3", "n4", "n5"];

        for (var attempt = 0; attempt < 48; attempt++)
        {
            await using var script = AmqpScript.Start();
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);

            // * settled from a thread of its own, its credit written behind its outcome
            adapter.Message += (message) =>
            {
                _ = Task.Run(message.Settle);
            };

            var connection = await LinkUp((adapter, script));

            foreach (var name in names)
            {
                await adapter.Subscribe(["bead", "s", name]).WaitAsync(Patience, Cancelled);
            }

            List<ScriptedLink> AttachedTo()
            {
                return [.. connection.Links.Where((each) =>
                {
                    return each.Address?.StartsWith("/queues/bead.s.n", StringComparison.Ordinal) == true;
                })];
            }

            var held = AttachedTo();
            var ending = held.Select((each) =>
            {
                return each.Channel;
            }).ToHashSet();

            // * each of those sessions ended once, at the first outcome read on it
            script.Holding = (frame) =>
            {
                if (frame.Performative is Dispose && ending.Remove(frame.Channel))
                {
                    _ = connection.End(frame.Channel, new Error(new Symbol("amqp:resource-deleted")));
                }

                return false;
            };

            await Task.WhenAll(held.Select((each) =>
            {
                return connection.Deliver((each, new Message { BodySection = new Data { Binary = [1] } }));
            }));
            await Until(() =>
            {
                return !downs.IsEmpty || AttachedTo().Count((each) =>
                {
                    return each.Credit > 0 && !held.Contains(each);
                }) == names.Length;
            });

            Assert.Equal((names.Length * 2, true, 0), (AttachedTo().Count, adapter.IsLinked, downs.Count));
        }
    }

    [Theory]
    [InlineData("ATTACH")]
    [InlineData("DETACH")]
    public async Task Holds_a_name_begun_as_its_broker_ends_the_session_another_name_s_ATTACH_or_DETACH_is_being_written_on_and_keeps_its_link_spec_15_33_15_34(string written)
    {
        string[] ended = ["bead", "s", "ended"];
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        bool IsWritten(object? performative)
        {
            return written == "ATTACH" ? performative is Attach : performative is Detach;
        }

        if (written == "DETACH")
        {
            await adapter.Subscribe(ended).WaitAsync(Patience, Cancelled);
        }

        // * that session ended as that frame is read, as RabbitMQ refuses a read its permissions deny
        _script.Holding = (frame) =>
        {
            if (!IsWritten(frame.Performative) || frame.Performative is Attach && !IsAttachOf(frame, "/queues/bead.s.ended"))
            {
                return false;
            }

            _ = connection.End(frame.Channel, new Error(new Symbol("amqp:unauthorized-access")));

            return true;
        };

        using var behind = new NextBehind((adapter, connection), IsWritten);

        if (written == "ATTACH")
        {
            Assert.Equal("the broker of ada refused the subscription to bead.s.ended: amqp:unauthorized-access", (await FailureOf(() =>
            {
                return adapter.Subscribe(ended);
            })).Message);
        }
        else
        {
            await adapter.Unsubscribe(ended).WaitAsync(Patience, Cancelled);
        }

        Assert.NotNull(behind.Next);
        await behind.Next.WaitAsync(Patience, Cancelled);
        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(ToName).WaitAsync(Patience, Cancelled));
        Assert.Equal((true, 0, 1), (adapter.IsLinked, downs.Count, connection.Links.Count((link) =>
        {
            return link.Address == NameQueue;
        })));
    }

    [Fact]
    public async Task Holds_a_name_begun_as_another_is_let_go_behind_its_session_s_end_read_and_not_answered_yet_and_keeps_its_link_spec_15_33_15_34()
    {
        string[] ended = ["bead", "s", "ended"];
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(ended).WaitAsync(Patience, Cancelled);

        var channel = connection.LinkOf("/queues/bead.s.ended").Channel;
        var library = LibrarysOf(adapter);
        Task? letGo = null;
        using var behind = new NextBehind((adapter, connection), (performative) =>
        {
            return performative is Detach;
        });

        // * its reader held as its adapter heard that END and before its library answers it, until that name's
        // DETACH goes, if it does
        typeof(AmqpConnection).GetField("handler", Hidden)!.SetValue(library, new HeardBehind(library.Handler, (protocolEvent) =>
        {
            if (protocolEvent.Id != EventId.SessionRemoteClose || letGo is not null)
            {
                return;
            }

            letGo = Task.Run(() =>
            {
                return adapter.Unsubscribe(ended);
            }, Cancelled);
            SpinWait.SpinUntil(() =>
            {
                return behind.IsWritten;
            }, NextBehind.Unmet);
        }));
        await connection.End(channel);
        await Until(() =>
        {
            return letGo is not null;
        });
        await letGo!.WaitAsync(Patience, Cancelled);
        await (behind.Next ?? adapter.Subscribe(Name)).WaitAsync(Patience, Cancelled);
        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(ToName).WaitAsync(Patience, Cancelled));
        Assert.Equal((true, 0, 1), (adapter.IsLinked, downs.Count, connection.Links.Count((link) =>
        {
            return link.Address == NameQueue;
        })));
    }

    [Fact]
    public async Task Holds_a_name_begun_as_its_broker_ends_the_session_another_name_s_first_credit_is_being_written_on_and_keeps_its_link_spec_15_33_15_34()
    {
        const string Ended = "/queues/bead.s.ended";
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var isEnded = false;

        // ! its inbox's own credit read first, or the session ended below is its inbox's
        await Until(() =>
        {
            return connection.LinkOf(InboxQueue).Credit > 0;
        });

        // * that session ended as its first credit is read, once: its name is attached again
        _script.Holding = (frame) =>
        {
            if (isEnded || frame.Performative is not Flow)
            {
                return false;
            }

            isEnded = true;
            _ = connection.End(frame.Channel);

            return true;
        };

        using var behind = new NextBehind((adapter, connection), (performative) =>
        {
            return performative is Flow;
        });

        await adapter.Subscribe(["bead", "s", "ended"]).WaitAsync(Patience, Cancelled);
        Assert.NotNull(behind.Next);
        await behind.Next.WaitAsync(Patience, Cancelled);
        await Until(() =>
        {
            return connection.LinkOf(Ended).Credit > 0;
        });
        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(ToName).WaitAsync(Patience, Cancelled));
        Assert.Equal((true, 0, 2, 1), (adapter.IsLinked, downs.Count, AttachedOn(Ended), AttachedOn(NameQueue)));

        int AttachedOn(string address)
        {
            return connection.Links.Count((link) =>
            {
                return link.Address == address;
            });
        }
    }

    [Fact]
    public async Task Settles_each_publication_behind_one_given_up_as_another_is_handed_over_and_their_sender_s_credit_comes_spec_15_24()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var givenUp = new CancellationTokenSource();
        using var handing = new ManualResetEventSlim();
        using var isHanded = new ManualResetEventSlim();
        var kept = new BrokerPublication { Topic = Name, Payload = new byte[] { 2 } };

        _script.SenderCredit = 0;

        var connection = await LinkUp((adapter, _script));
        var library = LibrarysOf(adapter);

        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpTransfer;
        };

        // * off this test's context, so that each goes on in the thread that settles it
        var (leaving, staying) = await Task.Run(() =>
        {
            return (adapter.Publish(ToName with { CancellationToken = givenUp.Token }), adapter.Publish(kept));
        }, Cancelled);

        // * another caller's thread held as it hands its publication to its library, on that session
        typeof(AmqpConnection).GetField("handler", Hidden)!.SetValue(library, new HeardBehind(library.Handler, (protocolEvent) =>
        {
            if (protocolEvent.Id == EventId.SendDelivery)
            {
                handing.Set();
                isHanded.Wait(Patience, Cancelled);
            }
        })
        { Also = EventId.SendDelivery });

        var beside = Task.Run(() =>
        {
            return adapter.Publish(ToName);
        }, Cancelled);
        var giving = new Thread(givenUp.Cancel);

        handing.Wait(Patience, Cancelled);
        giving.Start();
        SpinWait.SpinUntil(() =>
        {
            return (giving.ThreadState & (System.Threading.ThreadState.WaitSleepJoin | System.Threading.ThreadState.Stopped)) != 0;
        }, Patience);

        // * the credit of all three, read before that caller's thread goes on
        await connection.Credit((connection.Links.Last((link) =>
        {
            return link.Name.StartsWith("opens-", StringComparison.Ordinal);
        }), 4));
        await connection.Next((frame) =>
        {
            return frame.Performative is AmqpTransfer && frame.Payload is [.., 2];
        });
        isHanded.Set();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return leaving.WaitAsync(Patience, Cancelled);
        });
        _script.Holding = (_) =>
        {
            return false;
        };

        foreach (var transfer in connection.Transfers.Where((each) =>
        {
            return !each.IsRequest;
        }))
        {
            await connection.Settle(transfer, new Accepted());
        }

        Assert.Equal([BrokerPublished.Taken, BrokerPublished.Taken], await Task.WhenAll(staying, beside).WaitAsync(Patience, Cancelled));

        // * nothing said of a delivery but by its receiver: RabbitMQ ends a session on a sender's DISPOSITION
        Assert.DoesNotContain(connection.Of<global::Amqp.Framing.Dispose>(), (disposition) =>
        {
            return !disposition.Role;
        });
    }

    [Fact]
    public async Task Settles_each_publication_behind_one_given_up_as_its_library_sends_them_on_their_sender_s_credit_spec_15_24()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var givenUp = new CancellationTokenSource();
        SenderLink? sender = null;
        var handed = 0;

        _script.SenderCredit = 0;

        var connection = await LinkUp((adapter, _script));
        var library = LibrarysOf(adapter);

        typeof(AmqpConnection).GetField("handler", Hidden)!.SetValue(library, new HeardBehind(library.Handler, (protocolEvent) =>
        {
            if (protocolEvent.Id == EventId.SendDelivery)
            {
                sender = (SenderLink)protocolEvent.Link;
                Interlocked.Increment(ref handed);
            }
        })
        { Also = EventId.SendDelivery });

        // * off this test's context, so that each goes on in the thread that settles it
        var (leaving, staying) = await Task.Run(() =>
        {
            return (adapter.Publish(ToName with { CancellationToken = givenUp.Token }), Task.WhenAll(adapter.Publish(ToName), adapter.Publish(ToName)));
        }, Cancelled);
        var giving = new Thread(givenUp.Cancel);

        await Until(() =>
        {
            return Volatile.Read(ref handed) == 3;
        });

        // * its library's thread as it reads that credit, the publication given up meanwhile
        await Task.Run(() =>
        {
            lock (typeof(Link).GetProperty("ThisLock", Hidden)!.GetValue(sender)!)
            {
                giving.Start();
                SpinWait.SpinUntil(() =>
                {
                    return (giving.ThreadState & (System.Threading.ThreadState.WaitSleepJoin | System.Threading.ThreadState.Stopped)) != 0;
                }, Patience);
                typeof(SenderLink).GetMethod("OnFlow", Hidden)!.Invoke(sender, [new global::Amqp.Framing.Flow { DeliveryCount = 0, LinkCredit = 4 }]);
            }
        }, Cancelled);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return leaving.WaitAsync(Patience, Cancelled);
        });
        Assert.Equal([BrokerPublished.Taken, BrokerPublished.Taken], await staying.WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task Settles_each_publication_behind_those_given_up_as_their_broker_ends_their_session_spec_15_24()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var isHanded = new SemaphoreSlim(0);
        using var isEnded = new SemaphoreSlim(0);
        var held = 0;

        _script.SenderCredit = 0;

        var connection = await LinkUp((adapter, _script));
        var library = LibrarysOf(adapter);

        // * its end read, those are given up while its library goes on to release what that session held: a little
        // later each time, since no test can hold it there
        typeof(AmqpConnection).GetField("handler", Hidden)!.SetValue(library, new HeardBehind(library.Handler, (protocolEvent) =>
        {
            if (protocolEvent.Id == EventId.SendDelivery)
            {
                isHanded.Release();
            }
            else if (protocolEvent.Id == EventId.SessionRemoteClose)
            {
                isEnded.Release();
                Thread.SpinWait(held);
            }
        })
        { Also = EventId.SendDelivery });

        for (var round = 0; round < 100; round++)
        {
            using var givenUp = new CancellationTokenSource();
            var staying = new List<Task>();
            var leaving = new List<Task>();

            held = round % 50 * 40;

            for (var each = 0; each < 20; each++)
            {
                leaving.Add(adapter.Publish(ToName with { CancellationToken = givenUp.Token }));
                Assert.True(await isHanded.WaitAsync(Patience, Cancelled));
                staying.Add(adapter.Publish(ToName));
                Assert.True(await isHanded.WaitAsync(Patience, Cancelled));
            }

            var giving = Task.Factory.StartNew(() =>
            {
                isEnded.Wait(Patience, Cancelled);
                givenUp.Cancel();
            }, Cancelled, TaskCreationOptions.LongRunning, TaskScheduler.Default);

            await connection.End(connection.Links.Last((link) =>
            {
                return link.Name.StartsWith("opens-", StringComparison.Ordinal);
            }).Channel);

            foreach (var publication in staying)
            {
                await Assert.ThrowsAsync<BrokerDeniedException>(() =>
                {
                    return publication.WaitAsync(Patience, Cancelled);
                });
            }

            foreach (var publication in leaving)
            {
                await Assert.ThrowsAnyAsync<Exception>(() =>
                {
                    return publication.WaitAsync(Patience, Cancelled);
                });
            }

            await giving;
        }
    }

    [Fact]
    public async Task Tells_its_link_lost_on_no_thread_of_the_pool_so_that_a_busy_one_holds_no_stop_ahead_of_it_spec_15_24()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));
        var isOfThePool = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

        adapter.Down += (_) =>
        {
            isOfThePool.TrySetResult(Thread.CurrentThread.IsThreadPoolThread);
        };
        connection.Cut();
        Assert.False(await isOfThePool.Task.WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task Tells_its_link_lost_to_a_listener_that_waits_for_a_thread_publishing_beside_the_one_whose_write_failed_spec_15_24()
    {
        const System.Threading.ThreadState Waiting = System.Threading.ThreadState.WaitSleepJoin | System.Threading.ThreadState.Stopped;
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var reading = new ManualResetEventSlim();
        var connection = await LinkUp((adapter, _script));
        var told = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var beside = new Thread(() =>
        {
            LateFailures.Observe(adapter.Publish(ToName));
        });
        var isFound = 0;

        adapter.Down += (_) =>
        {
            told.TrySetResult(beside.Join(Patience));
        };
        await HeldReader((adapter, connection), reading);

        // * the thread whose write failed held there until another publishes on that session
        using var traced = new Traced((format, args) =>
        {
            if (format.StartsWith("I/O", StringComparison.Ordinal) && Interlocked.Exchange(ref isFound, 1) == 0)
            {
                beside.Start();
                SpinWait.SpinUntil(() =>
                {
                    return (beside.ThreadState & Waiting) != 0;
                }, Patience);
            }
        });

        await WriteCut((adapter, connection), () =>
        {
            return Volatile.Read(ref isFound) == 1;
        });
        Assert.True(await told.Task.WaitAsync(Patience * 2, Cancelled), "the thread its listener waited for never came back from its publication");
        reading.Set();
    }

    [Fact]
    public async Task Fails_as_lost_its_down_told_first_a_publication_written_on_a_transport_its_library_closed_and_has_not_marked_ended_yet_spec_15_21_15_24()
    {
        // ! its loss waits for the listener that holds its reader, this bound at most: well within Patience
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(1) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var reading = new ManualResetEventSlim();
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var failed = new TaskCompletionSource<(Exception Reason, int Downs)>(TaskCreationOptions.RunContinuationsAsynchronously);
        var isFound = 0;

        await HeldReader((adapter, connection), reading);

        // * its library told of that end, held before it marks its connection, as the other sender's session is written on
        using var traced = new Traced((format, args) =>
        {
            if (format.StartsWith("I/O", StringComparison.Ordinal) && Interlocked.Exchange(ref isFound, 1) == 0)
            {
                _ = Task.Run(async () =>
                {
                    var reason = await FailureOf(() =>
                    {
                        return adapter.Publish(ToPeer);
                    });

                    failed.TrySetResult((reason, downs.Count));
                }, Cancelled);
                failed.Task.Wait(Patience, Cancelled);
            }
        });

        await WriteCut((adapter, connection), () =>
        {
            return Volatile.Read(ref isFound) == 1;
        });

        var (reason, heard) = await failed.Task.WaitAsync(Patience, Cancelled);

        Assert.StartsWith("the link of ada was lost", Assert.IsType<IOException>(reason).Message, StringComparison.Ordinal);
        Assert.Equal(1, heard);
        reading.Set();
    }

    [Theory]
    [InlineData("a name")]
    [InlineData("an inbox")]
    [InlineData("a sender")]
    public async Task Names_its_brokers_refusal_read_with_its_connection_s_end_before_its_library_gave_the_session_back_spec_15_21_15_24(string refused)
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = refused == "an inbox" ? await Started((adapter, _script)) : await LinkUp((adapter, _script));

        // * an inbox's session comes behind its management's
        var refusing = refused == "an inbox" ? 2 : 1;
        var read = 0;
        var begun = 0;
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var ended = AmqpEndpoints.EndOf(LibrarysOf(adapter));

        if (refused == "a sender")
        {
            await Below((connection, adapter));
        }

        _script.Holding = (frame) =>
        {
            if (frame.Performative is not Begin || ++read < refusing)
            {
                return false;
            }

            _ = connection.Send(frame.Channel, new Begin { RemoteChannel = frame.Channel, NextOutgoingId = 0, IncomingWindow = 65_536, OutgoingWindow = 65_536, HandleMax = 255 });
            _ = connection.End(frame.Channel, new Error(new Symbol("amqp:unauthorized-access")));
            _ = connection.Close();

            return true;
        };

        // * the thread that begins it held behind its BEGIN until its connection's end was read
        using var traced = new Traced((format, args) =>
        {
            if (format.StartsWith("SEND (ch={0}) {1}", StringComparison.Ordinal) && args[1] is Begin && ++begun == refusing)
            {
                held.TrySetResult();
                ended.Wait(Patience, Cancelled);
            }
        });
        var reason = Assert.IsType<BrokerDeniedException>(await FailureOf(() =>
        {
            return refused switch { "a name" => adapter.Subscribe(Name), "an inbox" => adapter.Subscribe(Inbox), _ => adapter.Publish(ToPeer) };
        }));

        Assert.EndsWith(": amqp:unauthorized-access", reason.Message, StringComparison.Ordinal);
        await held.Task.WaitAsync(Patience, Cancelled);

        // ! awaited: its adapter hears that end first, and fails the call before this test hears it
        await ended.WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Lets_go_of_its_inbox_and_its_name_before_its_CLOSE_though_a_publication_is_handed_over_behind_its_stop_s_drain_spec_15_24_15_33()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return IsRequestOf(frame, "DELETE");
        };

        var link = HiddenLinkOf(adapter);
        var stopping = adapter.Stop();

        // * that deletion asked once its drain ended: a publication that found its link open just before its stop,
        // and that the drain did not count, goes here, as no caller can time it
        await connection.Next((frame) =>
        {
            return IsRequestOf(frame, "DELETE");
        });
        Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return (Task)typeof(AmqpBrokerAdapter).GetMethod("Publishing", Hidden)!.Invoke(adapter, [link, ToName])!;
        })).Message);
        Assert.False(stopping.IsCompleted);
        await connection.Answer(connection.Transfers.Last((transfer) =>
        {
            return transfer.IsRequest;
        }), ("200", new Map { ["message_count"] = 0UL }));
        await stopping.WaitAsync(Patience, Cancelled);
        await connection.Closed.WaitAsync(Patience, Cancelled);
        Assert.Equal([true, true], ((string[])[InboxQueue, NameQueue]).Select((address) =>
        {
            return connection.LinkOf(address).IsDetached;
        }));
    }

    [Fact]
    public async Task Begins_another_link_from_its_inboxs_refusal_its_own_let_go_of_as_it_is_told_spec_15_24()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);

        foreach (var method in (string[])["PUT", "POST"])
        {
            _script.Management = (request) =>
            {
                return request.Method == method ? ("400", "refused") : ("201", new Map());
            };
            await Started((adapter, _script));
            Assert.IsType<BrokerDeniedException>(await FailureOf(() =>
            {
                return adapter.Subscribe(Inbox);
            }));
            await Started((adapter, _script));
            await adapter.Stop();
        }
    }

    [Theory]
    [InlineData("inbox", false)]
    [InlineData("inbox", true)]
    [InlineData("inbox of no source", false)]
    [InlineData("inbox of no source", true)]
    [InlineData("draining", false)]
    [InlineData("draining", true)]
    public async Task Fails_by_its_links_end_never_as_refused_by_its_broker_an_inbox_whose_connection_ends_as_it_is_attached_and_a_publication_whose_connection_ends_as_its_stop_drains_spec_15_21_15_24(string way, bool isCut)
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        ScriptedConnection connection;
        Task<Exception> failing;
        Task stopping;

        if (way == "draining")
        {
            connection = await LinkUp((adapter, _script));
            _script.Holding = (frame) =>
            {
                return frame.Performative is AmqpTransfer;
            };

            var publishing = adapter.Publish(new BrokerPublication { Payload = (byte[])[1], Topic = Name });

            failing = FailureOf(() =>
            {
                return publishing;
            });
            await Until(() =>
            {
                return connection.Transfers.Any((transfer) =>
                {
                    return !transfer.IsRequest;
                });
            });
            stopping = adapter.Stop();
        }
        else
        {
            connection = await Started((adapter, _script));
            _script.Holding = (frame) =>
            {
                return IsAttachOf(frame, InboxQueue);
            };

            var subscribing = adapter.Subscribe(Inbox);

            failing = FailureOf(() =>
            {
                return subscribing;
            });

            var asked = await connection.Next((frame) =>
            {
                return IsAttachOf(frame, InboxQueue);
            });

            stopping = Task.CompletedTask;

            // * an ATTACH of no source, and no DETACH to say why: its connection's end says nothing of it
            if (way == "inbox of no source" && asked.Performative is Attach attach)
            {
                await connection.Send(asked.Channel, new Attach { LinkName = attach.LinkName, Handle = attach.Handle, Role = false, Target = attach.Target, InitialDeliveryCount = 0 });
            }
        }

        if (isCut)
        {
            connection.Cut();
        }
        else
        {
            connection.End();
        }

        var failure = Assert.IsType<IOException>(await failing);

        Assert.StartsWith("the link of ada ", failure.Message, StringComparison.Ordinal);
        await stopping.WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Refuses_its_start_when_a_sending_link_is_refused_and_a_publication_whose_fresh_sending_link_is_refused_sending_nothing_on_it_and_keeping_its_link_spec_15_33()
    {
        var refusal = new Error(new Symbol("amqp:not-allowed")) { Description = "sender denied" };
        Func<ScriptedFrame, bool> isSending = (frame) =>
        {
            return frame.Performative is Attach { Role: false } attach && (attach.Target as Target)?.Address is null;
        };

        _script.Holding = isSending;

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        var first = await _script.Connection();

        await first.AnswerAttach(await first.Next(isSending), refusal);
        var failure = await FailureOf(() =>
        {
            return starting;
        });

        // * neither a subscription nor a publication: its start's own words
        Assert.IsType<IOException>(failure);
        Assert.Contains("amqp:not-allowed, sender denied", failure.Message, StringComparison.Ordinal);
        await first.Closed.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
        Assert.False(adapter.IsLinked);
        _script.Holding = (_) =>
        {
            return false;
        };

        // * the inboxes' sending session ended: the next publication begins another, refused
        var connection = await LinkUp((adapter, _script));

        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Payload = (byte[])[1], Topic = Inbox }));
        var parcels = connection.Links.First((link) =>
        {
            return !link.IsReceiver && link.Name.StartsWith("parcels", StringComparison.Ordinal);
        });
        var ending = connection.Frames.Count;

        await connection.End(parcels.Channel);
        await connection.Next(
            (frame) =>
            {
                return frame.Performative is AmqpEnd && frame.Channel == parcels.Channel;
            },
            from: ending);
        _script.Holding = isSending;
        var sending = connection.Frames.Count;
        var publishing = adapter.Publish(new BrokerPublication { Payload = (byte[])[2], Topic = Inbox });

        await connection.AnswerAttach(await connection.Next(isSending, from: sending), refusal);
        var refused = await FailureOf(() =>
        {
            return publishing;
        });

        Assert.IsType<BrokerDeniedException>(refused);
        Assert.Contains("amqp:not-allowed, sender denied", refused.Message, StringComparison.Ordinal);
        Assert.Single(TransfersTo((connection, "/exchanges/bead/bead.i.ada")));
        Assert.Empty(downs);
        Assert.True(adapter.IsLinked);
        _script.Holding = (_) =>
        {
            return false;
        };
        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Payload = (byte[])[3], Topic = Inbox }));
        Assert.Equal(2, TransfersTo((connection, "/exchanges/bead/bead.i.ada")).Count);
    }

    [Fact]
    public async Task Refuses_a_publication_and_a_subscription_whose_signal_is_aborted_without_sending_either_or_losing_its_link()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var begun = connection.Frames.Count((frame) =>
        {
            return frame.Performative is Begin;
        });
        var declared = connection.Transfers.Count;

        using var gone = new CancellationTokenSource();

        await gone.CancelAsync();

        foreach (var topic in new[] { Inbox, Name })
        {
            Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
            {
                return adapter.Publish(new BrokerPublication { Payload = (byte[])[1], Topic = topic, CancellationToken = gone.Token });
            }));
            Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
            {
                return adapter.Subscribe(topic, new BrokerSubscription { CancellationToken = gone.Token });
            }));
        }

        Assert.Equal(begun, connection.Frames.Count((frame) =>
        {
            return frame.Performative is Begin;
        }));
        Assert.Equal(declared, connection.Transfers.Count);
        Assert.Empty(downs);
        Assert.True(adapter.IsLinked);
        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Payload = (byte[])[2], Topic = Inbox }));
    }

    [Fact]
    public async Task Fails_a_start_whose_sending_links_remain_unanswered_within_connectTimeout_and_starts_a_fresh_link_afterwards()
    {
        _script.Holding = (frame) =>
        {
            return frame.Performative is Attach attach && !attach.Role;
        };

        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(1) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        var connection = await _script.Connection();

        await connection.Next<Attach>();
        var failure = await FailureOf(() =>
        {
            return starting;
        });

        Assert.IsType<TimeoutException>(failure);
        Assert.Contains("within 1000 ms", failure.Message, StringComparison.Ordinal);
        await connection.Closed.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
        Assert.False(adapter.IsLinked);
        _script.Holding = (_) =>
        {
            return false;
        };

        var next = await LinkUp((adapter, _script));

        Assert.NotSame(connection, next);
        Assert.True(adapter.IsLinked);
    }

    [Fact]
    public async Task Fails_its_start_when_a_sending_session_ends_before_its_sender_attaches_and_opens_a_fresh_link_afterwards()
    {
        _script.Holding = (frame) =>
        {
            return frame.Performative is Attach { Role: false };
        };

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var starting = adapter.Start();
        var connection = await _script.Connection();
        var (sent, _) = await connection.Next<Attach>();

        await connection.End(sent.Channel, new Error(new Symbol("amqp:unauthorized-access")));

        var failure = await FailureOf(() =>
        {
            return starting;
        });

        Assert.Contains("amqp:unauthorized-access", failure.Message, StringComparison.Ordinal);
        await connection.Closed.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
        Assert.False(adapter.IsLinked);
        Assert.Empty(connection.Transfers);
        _script.Holding = (_) =>
        {
            return false;
        };

        var next = await LinkUp((adapter, _script));

        Assert.NotSame(connection, next);
        Assert.True(adapter.IsLinked);
    }

    [Fact]
    public async Task Ends_a_start_stopped_before_its_socket_opens_and_starts_a_fresh_link_afterwards()
    {
        // ! a start that nothing holds links before its stop is called, on a loaded machine
        _script.Holding = (frame) =>
        {
            return frame.Performative is Begin;
        };

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var starting = adapter.Start();

        await adapter.Stop();
        Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return starting;
        })).Message);
        Assert.Empty(downs);
        Assert.False(adapter.IsLinked);

        _script.Holding = (_) =>
        {
            return false;
        };
        await LinkUp((adapter, _script));

        Assert.True(adapter.IsLinked);
        await adapter.Stop();
    }

    [Fact]
    public async Task Fails_a_start_with_its_stop_when_stopped_as_its_sessions_begin()
    {
        _script.Holding = (frame) =>
        {
            return frame.Performative is Begin;
        };

        // * its sessions' end and its link's race to fail it
        for (var round = 0; round < 10; round += 1)
        {
            var adapter = AdapterOf();
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var starting = adapter.Start();
            var connection = await _script.Connection();

            await connection.Next((frame) =>
            {
                return frame.Performative is Begin;
            });
            await adapter.Stop();
            Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(await FailureOf(() =>
            {
                return starting;
            })).Message);
            Assert.Empty(downs);
            Assert.False(adapter.IsLinked);
        }
    }

    [Fact]
    public async Task Reports_no_payload_room_when_its_sender_s_bound_cannot_hold_a_message_and_refuses_even_an_empty_publication()
    {
        _script.MaxMessageSize = 1;

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var declared = connection.Transfers.Count;

        foreach (var topic in new[] { Inbox, Name })
        {
            Assert.Equal(0, adapter.MaximumPayloadBytes(topic));
            var failure = await FailureOf(() =>
            {
                return adapter.Publish(new BrokerPublication { Payload = ReadOnlyMemory<byte>.Empty, Topic = topic });
            });

            Assert.Contains("past its sender's max-message-size, 1 byte", failure.Message, StringComparison.Ordinal);
        }

        Assert.True(adapter.IsLinked);
        Assert.Empty(downs);
        Assert.Equal(declared, connection.Transfers.Count);
    }

    [Fact]
    public async Task Fails_an_inbox_declaration_left_unanswered_within_connectTimeout_and_closes_its_connection_without_telling_a_loss()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(1) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await Started((adapter, _script));

        _script.Holding = (frame) =>
        {
            return IsRequestOf(frame, "PUT");
        };

        var subscribing = adapter.Subscribe(Inbox);

        await connection.NextRequest();
        var failure = await FailureOf(() =>
        {
            return subscribing;
        });

        Assert.IsType<TimeoutException>(failure);
        Assert.Contains("within 1000 ms", failure.Message, StringComparison.Ordinal);
        await connection.Closed.WaitAsync(Patience, Cancelled);
        Assert.Equal("PUT", Assert.Single(connection.Transfers).Message.Properties.Subject);
        Assert.Empty(downs);
        Assert.False(adapter.IsLinked);
        Assert.Equal(0, adapter.Unsettled);
    }

    [Fact]
    public async Task Refuses_its_inbox_when_either_management_link_is_refused_and_closes_its_connection_without_telling_a_loss()
    {
        foreach (var isReceiver in new[] { false, true })
        {
            var adapter = AdapterOf();
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var connection = await Started((adapter, _script));

            _script.Holding = (frame) =>
            {
                return IsAttachOf(frame, AmqpManagement.Node) && ((Attach)frame.Performative!).Role == isReceiver;
            };

            var subscribing = adapter.Subscribe(Inbox);
            var attaching = await connection.Next((frame) =>
            {
                return IsAttachOf(frame, AmqpManagement.Node) && ((Attach)frame.Performative!).Role == isReceiver;
            });

            await connection.AnswerAttach(attaching, new Error(new Symbol("amqp:not-allowed")) { Description = "management denied" });
            var failure = await FailureOf(() =>
            {
                return subscribing;
            });

            Assert.IsType<BrokerDeniedException>(failure);
            Assert.Contains("amqp:not-allowed, management denied", failure.Message, StringComparison.Ordinal);
            await connection.Closed.WaitAsync(Patience, Cancelled);
            Assert.False(adapter.IsLinked);
            Assert.Empty(downs);
            Assert.DoesNotContain(connection.Transfers, (transfer) =>
            {
                return transfer.Message.Properties?.Subject == "PUT";
            });
        }
    }

    [Fact]
    public async Task Opens_a_fresh_connection_each_start_its_container_id_its_id_SASL_PLAIN_as_its_id_or_EXTERNAL_under_a_certificate_its_idle_time_out_its_own_and_leaves_no_library_to_reconnect_or_recover_it_spec_15_33()
    {
        var asked = 0;
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                IdleTimeout = TimeSpan.FromMilliseconds(1_500),
                Password = null,
                PasswordProvider = (_) =>
                {
                    return ValueTask.FromResult($"{Password}-{Interlocked.Increment(ref asked)}");
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var first = await LinkUp((adapter, _script));

        Assert.Equal(
            (Id, "PLAIN", $"\0{Id}\0{Password}-1", 1_500u, (string?)null),
            (first.Open.ContainerId, first.SaslInit!.Mechanism.ToString(), Encoding.UTF8.GetString(first.SaslInit.InitialResponse), first.Open.IdleTimeOut, first.Open.HostName));
        Assert.Equal(TransportTypes.Amqp, adapter.Type);

        // * one link at a time: a start while it is up is refused
        Assert.Equal($"the link of {Id} is up already", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return adapter.Start();
        })).Message);

        // * lost, nothing of the library's connects it again
        first.Cut();
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        Assert.Single(downs);
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return _script.Connection(TimeSpan.FromMilliseconds(500));
        });

        // a fresh connection each start, its password asked anew
        var second = await LinkUp((adapter, _script));

        Assert.Equal($"\0{Id}\0{Password}-2", Encoding.UTF8.GetString(second.SaslInit!.InitialResponse));
        await adapter.Stop();

        // its virtual host its OPEN's hostname
        var hosted = AdapterOf((options) =>
        {
            return options with { VirtualHost = "bead" };
        });
        await using var hostedEnd = AdapterEnd.Of(hosted);

        Assert.Equal("vhost:bead", (await Started((hosted, _script))).Open.HostName);
        await hosted.Stop();

        // under a client certificate its broker maps to its id, over TLS: SASL EXTERNAL
        await using (var secured = AmqpScript.Start(Certificate.Value))
        {
            var certified = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions
            {
                Id = Id,
                Tls = CertifiedOf(true),
                Uri = secured.Uri,
            });
            await using var certifiedEnd = AdapterEnd.Of(certified);
            var external = await Started((certified, secured));

            Assert.Equal(("EXTERNAL", Id, true, true), (external.SaslInit!.Mechanism.ToString(), external.Open.ContainerId, external.ClientCertificate is not null, certified.IsSecure));
            await certified.Stop();
        }

        // a certificate in the clear is refused as it is built, and so are authorities alone: its URL
        // and its TLS are one record (spec 15.39)
        foreach (var tls in new[] { CertifiedOf(false), new TlsOptions { Authorities = SelfSigned.Value.Pem } })
        {
            Assert.StartsWith("an adapter's tls is carried over amqps", Assert.Throws<ArgumentException>(() =>
            {
                return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Tls = tls, Uri = _script.Uri });
            }).Message, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task Declares_its_inbox_exclusive_classic_and_not_durable_through_management_on_its_own_connection_binds_it_to_its_root_s_exchange_and_is_up_once_its_receiver_attached_spec_15_33()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await Started((adapter, _script));

        // * its inbox's receiver held: its link is not up before its ATTACH is answered
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, InboxQueue);
        };

        var subscribing = adapter.Subscribe(Inbox);
        var (declared, _) = await connection.NextRequest(0);
        var (bound, _) = await connection.NextRequest(1);
        var attaching = await connection.Next((frame) =>
        {
            return IsAttachOf(frame, InboxQueue);
        });

        Assert.Equal(("PUT", "/queues/bead.i.ada", "POST", "/bindings"), (declared.Method, declared.Path, bound.Method, bound.Path));

        var queue = (Map)declared.Body!;
        var binding = (Map)bound.Body!;

        Assert.Equal(
            ((object)false, (object)true, (object)false, (object)"classic"),
            (queue["durable"], queue["exclusive"], queue["auto_delete"], ((Map)queue["arguments"])["x-queue-type"]));
        Assert.Equal(
            ((object)"bead", (object)"bead.i.ada", (object)"bead.i.ada", 0),
            (binding["source"], binding["destination_queue"], binding["binding_key"], ((Map)binding["arguments"]).Count));
        await Task.Delay(100, Cancelled);
        Assert.False(adapter.IsLinked);
        Assert.False(subscribing.IsCompleted);

        // its management's session ended before its inbox's begins, on the same connection
        var frames = connection.Frames.ToList();
        var management = connection.LinkOf(AmqpManagement.Node).Channel;
        var managementEnd = frames.FindIndex((frame) =>
        {
            return frame.Performative is AmqpEnd && frame.Channel == management;
        });

        Assert.InRange(managementEnd, 0, frames.IndexOf(attaching) - 1);

        await connection.AnswerAttach(attaching);
        await subscribing.WaitAsync(Patience, Cancelled);
        Assert.True(adapter.IsLinked);
        await adapter.Stop();
    }

    [Theory]
    [InlineData(Scripted)]
    [InlineData(Fixture, Skip = AmqpFixture.Reason, SkipUnless = nameof(IsBroker))]
    public async Task Fails_its_start_on_a_declaration_answered_other_than_200_or_201_naming_it_and_while_another_connection_of_its_id_holds_the_inbox_its_participant_linking_once_it_is_let_go_spec_15_33(string against)
    {
        if (against == Fixture)
        {
            await HeldWhileSilent();

            return;
        }

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);

        _script.Management = (request) =>
        {
            return request.Method == "PUT"
                ? ("400", "cannot obtain exclusive access to locked queue 'bead.i.ada' in vhost '/'")
                : ("204", null);
        };

        // * its management's session left unended by its broker: its refusal waits for no END
        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpEnd;
        };

        var connection = await Started((adapter, _script));
        var refused = await FailureOf(() =>
        {
            return adapter.Subscribe(Inbox);
        });

        _script.Holding = (_) =>
        {
            return false;
        };
        Assert.IsType<BrokerDeniedException>(refused);
        Assert.Contains("400, cannot obtain exclusive access to locked queue", refused.Message, StringComparison.Ordinal);

        // its connection closed, its inbox ending with it, and no loss told: it was never up
        await connection.Next<AmqpClose>();
        Assert.Equal((false, 0), (adapter.IsLinked, downs.Count));

        // * once its inbox is let go, its next start links
        _script.Management = (request) =>
        {
            return request.Method == "PUT" ? ("201", new Map()) : ("204", null);
        };
        await LinkUp((adapter, _script));
        Assert.True(adapter.IsLinked);
        await adapter.Stop();

        // * and on its binding answered other than 204, naming it
        _script.Management = (request) =>
        {
            return request.Method == "PUT" ? ("201", new Map()) : ("403", "access refused");
        };

        var bound = await Started((adapter, _script));
        var unbound = await FailureOf(() =>
        {
            return adapter.Subscribe(Inbox);
        });

        Assert.IsType<BrokerDeniedException>(unbound);
        Assert.Contains("refused to bind the queue bead.i.ada of ada: 403, access refused", unbound.Message, StringComparison.Ordinal);
        await bound.Next<AmqpClose>();
        Assert.Equal((false, 0), (adapter.IsLinked, downs.Count));
    }

    // against the broker: a participant's connection gone silent holds its inbox, so its next link
    // is refused 400 until its broker reaps the dead connection, after three of its heartbeat and
    // its close, about 40 s at the fixture's 10; its reconnection links once it is let go
    private static async Task HeldWhileSilent()
    {
        await using var relay = LinkRelay.To(AmqpFixture.Url);
        var adapter = BrokerAdapterOf((Id, relay), (options) =>
        {
            return options with { IdleTimeout = TimeSpan.FromSeconds(1) };
        });
        await using var participant = new BrokerParticipant(adapter);

        await participant.Start().WaitAsync(Patience, Cancelled);
        Assert.True(adapter.IsLinked);
        relay.Silence();
        await Until(
            () =>
            {
                return !adapter.IsLinked;
            },
            TimeSpan.FromSeconds(10));
        Assert.False(adapter.IsLinked);

        // * meanwhile, another link of its id is refused: the dead connection holds the inbox
        await using (var otherEnd = AdapterEnd.Of(BrokerAdapterOf((Id, null))))
        {
            var other = otherEnd.Adapter;
            await other.Start().WaitAsync(Patience, Cancelled);
            Assert.Contains("400", (await FailureOf(() =>
            {
                return other.Subscribe(Inbox);
            })).Message, StringComparison.Ordinal);
        }

        var watch = Stopwatch.StartNew();

        await Until(
            () =>
            {
                return adapter.IsLinked;
            },
            TimeSpan.FromSeconds(120));
        Assert.True(adapter.IsLinked, $"its participant had not linked again after {watch.Elapsed.TotalSeconds} s");
        await participant.Stop();
    }

    [Theory]
    [InlineData(Scripted)]
    [InlineData(Fixture, Skip = AmqpFixture.Reason, SkipUnless = nameof(IsBroker))]
    public async Task Fails_its_start_and_closes_its_connection_when_its_management_s_link_is_detached_its_session_ended_or_its_connection_lost_between_its_inbox_s_declaration_and_its_binding_and_leaves_no_queue_of_its_id_behind_spec_15_33(string against)
    {
        if (against == Fixture)
        {
            await using var relay = LinkRelay.To(AmqpFixture.Url);
            var linked = BrokerAdapterOf((Id, relay));
            await using var linkedEnd = AdapterEnd.Of(linked);

            // * cut as its declaration was answered, before its binding goes
            linked.InboxDeclared = async (token) =>
            {
                relay.Cut();
                await Task.Delay(100, token);
            };
            await linked.Start().WaitAsync(Patience, Cancelled);
            Assert.IsType<IOException>(await FailureOf(() =>
            {
                return linked.Subscribe(Inbox);
            }));
            await AmqpFixture.Gone((["bead.i.ada"], Patience));
            Assert.Equal("404", await AmqpFixture.QueueStatusOf("bead.i.ada"));

            return;
        }

        var ends = new (string Name, Func<ScriptedConnection, Task> End, bool IsClosed)[]
        {
            ("its management's link detached", (connection) =>
            {
                return connection.Detach(connection.Links.First((link) =>
                {
                    return link.Address == AmqpManagement.Node && !link.IsReceiver;
                }), new Error(new Symbol("amqp:internal-error")));
            }, true),
            ("its management's session ended", (connection) =>
            {
                return connection.End(connection.LinkOf(AmqpManagement.Node).Channel, new Error(new Symbol("amqp:internal-error")));
            }, true),
            ("its connection lost", (connection) =>
            {
                connection.Cut();

                return Task.CompletedTask;
            }, false),
        };

        // * its binding's request held: what ends comes between it and its declaration's answer
        _script.Holding = (frame) =>
        {
            return IsRequestOf(frame, "POST");
        };

        foreach (var (name, end, isClosed) in ends)
        {
            var adapter = AdapterOf();
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var connection = await Started((adapter, _script));
            var subscribing = adapter.Subscribe(Inbox);

            await connection.NextRequest(1);
            await end(connection);
            Assert.True(await FailureOf(() =>
            {
                return subscribing;
            }) is IOException, name);

            if (isClosed)
            {
                await connection.Next<AmqpClose>();
            }

            Assert.False(adapter.IsLinked);

            // * its stop settles once what its link's end tells was told
            await adapter.Stop().WaitAsync(Patience, Cancelled);
            Assert.Empty(downs);
        }
    }

    [Fact]
    public async Task Tells_its_link_lost_once_on_the_end_of_its_connection_or_of_its_inbox_s_session_or_receiver_closes_its_connection_and_lets_nothing_of_a_lost_link_reach_the_next_spec_15_33()
    {
        // ! a publication in flight as its connection is cut, which its library fails before it
        // tells the connection's end: its down told first, so that its participant reads the failure
        // as its link's loss, never as a refusal (spec 15.21)
        await using (var cutEnd = AdapterEnd.Of(AdapterOf()))
        {
            var cut = cutEnd.Adapter;
            var (_, lost) = HeardOf(cut);
            var linked = await LinkUp((cut, _script));

            _script.Holding = (frame) =>
            {
                return frame.Performative is AmqpTransfer && frame.Payload.Length > 0;
            };

            var inFlight = cut.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 9 } });

            // the downs told as it failed, read where a participant reads them
            // ! awaited, never read from a field: a continuation that cannot run inline is queued,
            // and then races the test's own await
            var toldAsItFailed = inFlight.ContinueWith(
                (_) =>
                {
                    return lost.Count;
                },
                CancellationToken.None,
                TaskContinuationOptions.ExecuteSynchronously,
                TaskScheduler.Default);
            await Until(() =>
            {
                return TransfersTo((linked, "/exchanges/bead/bead.i.ada")).Count == 1;
            });
            linked.Cut();
            Assert.StartsWith("the link of ada was lost", Assert.IsType<IOException>(await FailureOf(() =>
            {
                return inFlight;
            })).Message, StringComparison.Ordinal);
            Assert.Equal((1, 1), (await toldAsItFailed, lost.Count));
            _script.Holding = (_) =>
            {
                return false;
            };
        }

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var ends = new (string Name, Func<ScriptedConnection, Task> End, bool IsClosed)[]
        {
            ("its connection ended", (connection) =>
            {
                return connection.Close(new Error(new Symbol("amqp:connection:forced")));
            }, false),
            ("its connection cut", (connection) =>
            {
                connection.Cut();

                return Task.CompletedTask;
            }, false),
            ("its inbox's session ended", (connection) =>
            {
                return connection.End(connection.LinkOf(InboxQueue).Channel, new Error(new Symbol("amqp:internal-error")));
            }, true),
            ("its inbox's receiver detached", (connection) =>
            {
                return connection.Detach(connection.LinkOf(InboxQueue), new Error(new Symbol("amqp:resource-deleted")));
            }, true),
        };

        foreach (var (name, end, isClosed) in ends)
        {
            var told = downs.Count;
            var connection = await LinkUp((adapter, _script));

            // a message handed on and not settled as its link is lost
            await connection.Deliver((connection.LinkOf(InboxQueue), ParcelOf([1, 2, 3])));
            await Until(() =>
            {
                return !messages.IsEmpty;
            });
            Assert.Equal(1, adapter.Unsettled);
            await end(connection);
            await Until(() =>
            {
                return downs.Count > told;
            });
            Assert.True(downs.Count == told + 1 && !adapter.IsLinked, name);

            // * what is asked of a link that is down is refused at once
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
            {
                return adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 1 } });
            });
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
            {
                return adapter.Subscribe(Name);
            });
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
            {
                return adapter.Unsubscribe(Name);
            });

            if (isClosed)
            {
                await connection.Next<AmqpClose>();
            }

            // ! nothing of the lost link reaches the next: its message settled after it is never settled
            var next = await LinkUp((adapter, _script));
            Assert.True(messages.TryDequeue(out var former));
            former.Settle();
            await Task.Delay(100, Cancelled);
            Assert.Empty(next.Of<global::Amqp.Framing.Dispose>());
            Assert.Empty(connection.Of<global::Amqp.Framing.Dispose>());
            Assert.Equal(0, adapter.Unsettled);
            await adapter.Stop();
            Assert.True(downs.Count == told + 1, name);
        }

        // a listener let go hears no loss after, nor a message
        var unheard = AdapterOf();
        await using var unheardEnd = AdapterEnd.Of(unheard);
        var later = new ConcurrentQueue<BrokerDown>();
        var heard = new ConcurrentQueue<BrokerMessage>();
        void Lost(BrokerDown down)
        {
            later.Enqueue(down);
        }

        void Heard(BrokerMessage message)
        {
            heard.Enqueue(message);
        }

        unheard.Down += Lost;
        unheard.Down -= Lost;
        unheard.Message += Heard;
        unheard.Message -= Heard;

        var fourth = await LinkUp((unheard, _script));

        await fourth.Deliver((fourth.LinkOf(InboxQueue), ParcelOf([4])));
        fourth.Cut();
        await Until(() =>
        {
            return !unheard.IsLinked;
        });
        await Task.Delay(100, Cancelled);
        Assert.Equal((0, 0), (later.Count, heard.Count));
    }

    [Fact]
    public async Task Attaches_a_held_name_s_receiver_again_once_on_a_fresh_session_when_its_broker_ends_it_telling_no_loss_and_tells_its_link_lost_when_that_is_refused_or_the_name_is_lost_again_never_attaching_a_name_it_lets_go_spec_15_33()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        var first = connection.LinkOf(NameQueue);
        var begun = connection.Of<Begin>().Count;
        var mark = connection.Mark;

        // its broker ends it: attached again once, on a fresh session, no loss told
        await connection.Detach(first, new Error(new Symbol("amqp:internal-error")));
        await connection.Next(
            (frame) =>
            {
                return frame.Performative is AmqpEnd && frame.Channel == first.Channel;
            },
            from: mark);

        var again = await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);

        Assert.Equal(begun + 1, connection.Of<Begin>().Count);
        await Task.Delay(100, Cancelled);
        Assert.Equal((true, 0), (adapter.IsLinked, downs.Count));

        // lost again on the same link: its link lost
        await connection.End(again.Channel, new Error(new Symbol("amqp:unauthorized-access")));
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        Assert.Single(downs);

        // refused as it attaches again: its link lost
        var refusing = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        };
        mark = refusing.Mark;
        await refusing.Detach(refusing.LinkOf(NameQueue), new Error(new Symbol("amqp:internal-error")));

        var refused = await refusing.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);

        await refusing.AnswerAttach(refused, new Error(new Symbol("amqp:not-found")));
        await Until(() =>
        {
            return downs.Count > 1;
        });
        Assert.Equal(2, downs.Count);

        // a name it lets go is never attached again, though its broker ends it as it goes
        _script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach;
        };

        var letting = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        mark = letting.Mark;

        var unsubscribing = adapter.Unsubscribe(Name);
        var detaching = await letting.Next(
            (frame) =>
            {
                return frame.Performative is global::Amqp.Framing.Detach;
            },
            from: mark);

        await letting.Detach(letting.LinkOf(NameQueue), new Error(new Symbol("amqp:resource-deleted")));
        await unsubscribing.WaitAsync(Patience, Cancelled);
        await Task.Delay(200, Cancelled);
        Assert.Single(letting.Of<Attach>(), (attach) =>
        {
            return (attach.Source as Source)?.Address == NameQueue;
        });
        Assert.Equal((true, 2), (adapter.IsLinked, downs.Count));
        Assert.True(((global::Amqp.Framing.Detach)detaching.Performative!).Closed);

        // * let go while its receiver is attached again: let go at once, its session ended before
        // that ATTACH is answered, and given no credit when that answer comes late (AMQP 1.0 §2.5.5)
        _script.Holding = (_) =>
        {
            return false;
        };
        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        ushort? ending = null;

        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue) || (frame.Performative is AmqpEnd && frame.Channel == ending);
        };
        mark = letting.Mark;
        await letting.Detach(letting.LinkOf(NameQueue), new Error(new Symbol("amqp:resource-deleted")));

        var reattaching = await letting.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);

        ending = reattaching.Channel;
        await adapter.Unsubscribe(Name).WaitAsync(Patience, Cancelled);
        await letting.Next(
            (frame) =>
            {
                return frame.Performative is AmqpEnd && frame.Channel == reattaching.Channel;
            },
            from: mark);
        await letting.AnswerAttach(reattaching);
        await Task.Delay(100, Cancelled);

        // ! the library's guarantee, not the adapter's: AMQPNetLite refuses all but an END once its
        // session sent its END, and the script cuts on any frame past it (AMQP 1.0 §2.5.5)
        Assert.DoesNotContain(letting.Frames.Skip(mark), (frame) =>
        {
            return frame.Channel == reattaching.Channel && frame.Performative is Flow { HasHandle: true };
        });
        await letting.AnswerEnd(reattaching.Channel);
        await Task.Delay(100, Cancelled);
        Assert.Equal((true, 2), (adapter.IsLinked, downs.Count));
        await adapter.Stop();

        // * subscribed again as it attaches again: held at once, its one receiver credited once its
        // ATTACH is answered
        _script.Holding = (_) =>
        {
            return false;
        };

        var subscribing = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        };
        mark = subscribing.Mark;
        await subscribing.Detach(subscribing.LinkOf(NameQueue), new Error(new Symbol("amqp:resource-deleted")));

        var attaching = await subscribing.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        await subscribing.AnswerAttach(attaching);
        await subscribing.Next(
            (frame) =>
            {
                return frame.Channel == attaching.Channel && frame.Performative is Flow { HasHandle: true };
            },
            from: mark);
        await Task.Delay(100, Cancelled);
        Assert.Single(subscribing.Frames.Skip(mark), (frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        });
        Assert.Equal((true, 2), (adapter.IsLinked, downs.Count));
        await adapter.Stop();
    }

    [Fact]
    public async Task Holds_one_receiver_of_a_name_subscribed_again_after_an_unsubscription_met_it_as_it_attached_again_the_one_let_go_given_no_credit_whether_its_ATTACH_is_answered_before_that_subscription_after_it_or_never_spec_15_33()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);

        foreach (var answered in new[] { Before, After, Never })
        {
            var connection = await LinkUp((adapter, _script));
            ushort? ending = null;

            _script.Holding = (_) =>
            {
                return false;
            };
            await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
            _script.Holding = (frame) =>
            {
                return IsAttachOf(frame, NameQueue) || (frame.Performative is AmqpEnd && frame.Channel == ending);
            };

            // its broker ends the name's receiver: attached again, its ATTACH held
            var mark = connection.Mark;

            await connection.Detach(connection.LinkOf(NameQueue), new Error(new Symbol("amqp:resource-deleted")));

            var reattaching = await connection.Next(
                (frame) =>
                {
                    return IsAttachOf(frame, NameQueue);
                },
                from: mark);

            ending = reattaching.Channel;

            // * let go as it attaches again: its session ended at once, before its ATTACH is answered
            await adapter.Unsubscribe(Name).WaitAsync(Patience, Cancelled);
            await connection.Next(
                (frame) =>
                {
                    return frame.Performative is AmqpEnd && frame.Channel == reattaching.Channel;
                },
                from: mark);

            if (answered == Before)
            {
                await connection.AnswerAttach(reattaching);
                await Task.Delay(100, Cancelled);
            }

            // * then subscribed anew: a receiver of its own, on a session of its own, credited
            var subscribing = adapter.Subscribe(Name);
            var fresh = await connection.Next(
                (frame) =>
                {
                    return IsAttachOf(frame, NameQueue) && frame.Channel != reattaching.Channel;
                },
                from: mark);

            await connection.AnswerAttach(fresh);
            await subscribing.WaitAsync(Patience, Cancelled);

            if (answered == After)
            {
                await connection.AnswerAttach(reattaching);
            }

            await Task.Delay(100, Cancelled);
            Assert.Contains(connection.Frames.Skip(mark), (frame) =>
            {
                return frame.Channel == fresh.Channel && frame.Performative is Flow { HasHandle: true };
            });

            // ! the library's guarantee, not the adapter's: AMQPNetLite refuses all but an END once its
            // session sent its END, and the script cuts on any frame past it (AMQP 1.0 §2.5.5)
            Assert.DoesNotContain(connection.Frames.Skip(mark), (frame) =>
            {
                return frame.Channel == reattaching.Channel && frame.Performative is Flow { HasHandle: true };
            });
            await connection.AnswerEnd(reattaching.Channel);

            // * its next let-go detaches that one, and leaves no receiver of the name behind
            _script.Holding = (_) =>
            {
                return false;
            };

            var leaving = connection.Mark;

            await adapter.Unsubscribe(Name).WaitAsync(Patience, Cancelled);
            Assert.Contains(connection.Frames.Skip(leaving), (frame) =>
            {
                return frame.Channel == fresh.Channel && frame.Performative is global::Amqp.Framing.Detach;
            });
            Assert.DoesNotContain(connection.Frames.Skip(leaving), (frame) =>
            {
                return frame.Channel == reattaching.Channel;
            });
            Assert.Equal((true, 0), (adapter.IsLinked, downs.Count));
            await adapter.Stop();
        }
    }

    [Fact]
    public async Task Holds_a_name_its_broker_ended_as_it_first_attached_by_its_reattachment_alone_so_that_an_unsubscription_as_it_attaches_again_ends_that_session_and_a_later_subscription_attaches_anew_spec_15_33()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var reached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var credited = 0;
        ushort? ending = null;

        // * met once its first receiver's credit went and before its subscription settles, as no
        // broker can be made to time
        adapter.NameCredited = async (token) =>
        {
            if (Interlocked.Increment(ref credited) == 1)
            {
                reached.TrySetResult();
                await released.Task.WaitAsync(token);
            }
        };

        // * its broker ends its first receiver as soon as it attached: subscribed, and attached again
        var mark = connection.Mark;
        var subscribing = adapter.Subscribe(Name);

        await reached.Task.WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue) || (frame.Performative is AmqpEnd && frame.Channel == ending);
        };

        var first = connection.LinkOf(NameQueue);
        var answered = connection.Mark;

        await connection.Detach(first, new Error(new Symbol("amqp:resource-deleted")));

        var reattaching = await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: answered);

        released.TrySetResult();
        await subscribing.WaitAsync(Patience, Cancelled);
        ending = reattaching.Channel;

        // * let go as it attaches again: that session ended at once, before its ATTACH is answered
        await adapter.Unsubscribe(Name).WaitAsync(Patience, Cancelled);
        await connection.Next(
            (frame) =>
            {
                return frame.Performative is AmqpEnd && frame.Channel == reattaching.Channel;
            },
            from: answered);
        await connection.AnswerAttach(reattaching);
        await Task.Delay(100, Cancelled);

        // ! the library's guarantee, not the adapter's: AMQPNetLite refuses all but an END once its
        // session sent its END, and the script cuts on any frame past it (AMQP 1.0 §2.5.5)
        Assert.DoesNotContain(connection.Frames.Skip(answered), (frame) =>
        {
            return frame.Channel == reattaching.Channel && frame.Performative is Flow { HasHandle: true };
        });
        await connection.AnswerEnd(reattaching.Channel);

        // * subscribed later: attached anew, and credited
        _script.Holding = (_) =>
        {
            return false;
        };

        var anew = connection.Mark;

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        var attached = await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: anew);

        await connection.Next(
            (frame) =>
            {
                return frame.Channel == attached.Channel && frame.Performative is Flow { HasHandle: true };
            },
            from: anew);
        Assert.Equal((true, 0), (adapter.IsLinked, downs.Count));
        await adapter.Stop();
    }

    [Fact]
    public async Task Lets_a_name_attached_again_go_once_what_it_handed_on_was_settled_its_DETACH_after_its_DISPOSITION_held_from_before_its_credit_went_spec_15_33_15_34()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var reached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        // * met once its credit went and before its reattach settles, as no broker can be made to time
        adapter.NameCredited = async (token) =>
        {
            reached.TrySetResult();
            await released.Task.WaitAsync(token);
        };

        var mark = connection.Mark;

        await connection.Detach(connection.LinkOf(NameQueue), new Error(new Symbol("amqp:resource-deleted")));
        await reached.Task.WaitAsync(Patience, Cancelled);

        var again = connection.LinkOf(NameQueue);

        await connection.Deliver((again, ParcelOf([1])));
        await Until(() =>
        {
            return !messages.IsEmpty;
        });

        // * let go before what it handed on is settled: no DETACH until its DISPOSITION went
        var unsubscribing = adapter.Unsubscribe(Name);

        released.TrySetResult();
        await Task.Delay(100, Cancelled);
        Assert.False(unsubscribing.IsCompleted);
        Assert.DoesNotContain(connection.Frames.Skip(mark), (frame) =>
        {
            return frame.Channel == again.Channel && frame.Performative is global::Amqp.Framing.Detach or AmqpEnd;
        });
        messages.Single().Settle();
        await unsubscribing.WaitAsync(Patience, Cancelled);

        var kinds = connection.Frames.Skip(mark).Where((frame) =>
        {
            return frame.Channel == again.Channel && frame.Performative is global::Amqp.Framing.Dispose or global::Amqp.Framing.Detach;
        }).Select((frame) =>
        {
            return frame.Performative!.GetType().Name;
        });

        Assert.Equal(["Dispose", "Detach"], kinds);
        Assert.Equal((true, 0), (adapter.IsLinked, downs.Count));
        await adapter.Stop();
    }

    [Fact]
    public async Task Stops_while_a_name_attaches_again_by_ending_that_session_at_once_its_receiver_given_no_credit_and_attaches_no_name_its_broker_ends_during_its_stop_spec_15_33()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        ushort? ending = null;

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        // its broker ends the name's receiver: attached again, its ATTACH held, and the deletion of
        // its inbox that its stop asks held too
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue) || (frame.Performative is AmqpEnd && frame.Channel == ending) || frame.Performative is AmqpTransfer;
        };

        var mark = connection.Mark;
        var asked = connection.Transfers.Count((transfer) =>
        {
            return transfer.IsRequest;
        });

        await connection.Detach(connection.LinkOf(NameQueue), new Error(new Symbol("amqp:resource-deleted")));

        var reattaching = await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);

        ending = reattaching.Channel;

        var stopping = adapter.Stop();
        var (_, deleting) = await connection.NextRequest(asked);

        // * its ATTACH answered as its stop deletes its inbox: its session ended, never credited
        await connection.AnswerAttach(reattaching);
        await Task.Delay(100, Cancelled);
        Assert.DoesNotContain(connection.Frames.Skip(mark), (frame) =>
        {
            return frame.Channel == reattaching.Channel && frame.Performative is Flow { HasHandle: true };
        });
        Assert.Contains(connection.Frames.Skip(mark), (frame) =>
        {
            return frame.Performative is AmqpEnd && frame.Channel == reattaching.Channel;
        });
        _script.Holding = (_) =>
        {
            return false;
        };
        await connection.Answer(deleting, ("200", new Map { ["message_count"] = 0UL }));
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Equal((false, 0), (adapter.IsLinked, downs.Count));

        // * a name its broker ends as its stop sends what it was handed is never attached again
        var next = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpTransfer;
        };
        asked = next.Transfers.Count;

        var publishing = adapter.Publish(new BrokerPublication { Payload = (byte[])[1], Topic = Inbox });

        await Until(() =>
        {
            return next.Transfers.Count > asked;
        });

        var stoppingNext = adapter.Stop();

        mark = next.Mark;
        await next.Detach(next.LinkOf(NameQueue), new Error(new Symbol("amqp:resource-deleted")));
        await Task.Delay(100, Cancelled);
        Assert.DoesNotContain(next.Frames.Skip(mark), (frame) =>
        {
            return frame.Performative is Begin || IsAttachOf(frame, NameQueue);
        });
        _script.Holding = (_) =>
        {
            return false;
        };
        await next.Settle(next.Transfers[asked], new Accepted());
        await stoppingNext.WaitAsync(Patience, Cancelled);
        Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));
        Assert.Equal((false, 0), (adapter.IsLinked, downs.Count));
    }

    [Fact]
    public async Task Attaches_a_name_again_within_one_connectTimeout_past_which_its_link_is_lost_spec_15_33_15_37()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(400) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);

        // * its ATTACH answered within it: held and credited, its link kept
        var within = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        };

        var mark = within.Mark;

        await within.Detach(within.LinkOf(NameQueue), new Error(new Symbol("amqp:resource-deleted")));

        var answering = await within.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);

        await Task.Delay(200, Cancelled);
        await within.AnswerAttach(answering);
        await within.Next(
            (frame) =>
            {
                return frame.Channel == answering.Channel && frame.Performative is Flow { HasHandle: true };
            },
            from: mark);
        await Task.Delay(400, Cancelled);
        Assert.Equal((true, 0), (adapter.IsLinked, downs.Count));
        _script.Holding = (_) =>
        {
            return false;
        };
        await adapter.Stop();

        // * not answered within it: its link lost
        var past = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        };
        mark = past.Mark;
        await past.Detach(past.LinkOf(NameQueue), new Error(new Symbol("amqp:resource-deleted")));
        await past.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);
        await Task.Delay(200, Cancelled);
        Assert.Equal((true, 0), (adapter.IsLinked, downs.Count));
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        Assert.Equal((false, 1), (adapter.IsLinked, downs.Count));
        _script.Holding = (_) =>
        {
            return false;
        };
    }

    [Fact(Skip = AmqpFixture.Reason, SkipUnless = nameof(IsBroker))]
    public async Task Refuses_each_publication_a_sending_session_held_as_it_ends_keeps_its_link_and_begins_another_for_the_next_spec_15_33()
    {
        await AmqpFixture.Purge("bead.s.interop");
        // * its broker a round trip of 300 ms away, so that both publications go before the END that
        // the first brings: one asked after that END goes on the next session
        await using var relay = LinkRelay.To(AmqpFixture.Url, TimeSpan.FromMilliseconds(150));
        var linked = BrokerAdapterOf((Id, relay));
        await using var linkedEnd = AdapterEnd.Of(linked);
        var (_, lost) = HeardOf(linked);

        await linked.Start().WaitAsync(RelayedPatience, Cancelled);
        await linked.Subscribe(Inbox).WaitAsync(Patience, Cancelled);

        // * a name its permissions deny ends the session of every OPEN in flight beside it
        var denied = linked.Publish(new BrokerPublication { Topic = ["bead", "s", "forbidden"], Payload = new byte[] { 1 } });
        var beside = linked.Publish(new BrokerPublication { Topic = Name, Payload = new byte[] { 2 } });

        Assert.Contains("unauthorized-access", (await FailureOf(() =>
        {
            return denied;
        })).Message, StringComparison.Ordinal);
        Assert.IsType<BrokerDeniedException>(await FailureOf(() =>
        {
            return beside;
        }));
        Assert.Equal(BrokerPublished.Taken, await linked.Publish(new BrokerPublication { Topic = Name, Payload = new byte[] { 3 } }).WaitAsync(Patience, Cancelled));
        Assert.Equal((true, 0), (linked.IsLinked, lost.Count));
        await linked.Stop();
        await AmqpFixture.Purge("bead.s.interop");
    }

    [Fact]
    public async Task Reports_its_sending_session_ended_by_its_broker_as_the_refusal_of_each_publication_it_held_naming_its_condition()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        // * its parcels' transfers held: the session ends with both in flight
        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpTransfer && frame.Payload.Length > 0;
        };

        var held = new[] { (byte)1, (byte)2 }.Select((payload) =>
        {
            return adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { payload } });
        }).ToList();

        await Until(() =>
        {
            return TransfersTo((connection, "/exchanges/bead/bead.i.ada")).Count == 2;
        });

        var parcels = connection.Links.First((link) =>
        {
            return !link.IsReceiver && link.Name.StartsWith("parcels", StringComparison.Ordinal);
        });
        var begun = connection.Of<Begin>().Count;

        await connection.End(parcels.Channel, new Error(new Symbol("amqp:unauthorized-access")) { Description = "write access to topic bead.i.ada denied" });

        foreach (var publishing in held)
        {
            var refused = await FailureOf(() =>
            {
                return publishing;
            });

            Assert.IsType<BrokerDeniedException>(refused);
            Assert.Contains("the broker of ada ended the session that sends to inboxes: amqp:unauthorized-access", refused.Message, StringComparison.Ordinal);
        }

        Assert.Equal((true, 0), (adapter.IsLinked, downs.Count));

        // * the next publication on a session and a sender of its own
        _script.Holding = (_) =>
        {
            return false;
        };

        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 3 } }).WaitAsync(Patience, Cancelled));
        Assert.Equal(begun + 1, connection.Of<Begin>().Count);
        Assert.Equal(2, connection.Links.Count((link) =>
        {
            return !link.IsReceiver && link.Name.StartsWith("parcels", StringComparison.Ordinal);
        }));

        // and one to a name, on its own sending session, which the inboxes' end left alone
        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Topic = Name, Payload = new byte[] { 4 } }).WaitAsync(Patience, Cancelled));
        Assert.Single(connection.Links, (link) =>
        {
            return !link.IsReceiver && link.Name.StartsWith("opens", StringComparison.Ordinal);
        });
        await adapter.Stop();
    }

    [Fact]
    public async Task Refuses_as_it_is_asked_a_message_or_a_receiver_to_a_topic_that_is_not_of_tokens_and_sends_or_attaches_neither()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);

        // the receivers it attached, its management's reply link aside
        List<string?> ReceiversOf(ScriptedConnection connection)
        {
            return [.. connection.Links.Where((link) =>
            {
                return link.IsReceiver && link.Address != "/management";
            }).Select((link) =>
            {
                return link.Address;
            })];
        }

        // * refused first, its link not up: no word of its topic
        Assert.Equal("a publication to a topic that is not of tokens", Assert.IsType<ArgumentException>(await FailureOf(() =>
        {
            return adapter.Publish(new BrokerPublication { Topic = ["bead", "i", "a/b"], Payload = new byte[] { 0 } });
        })).Message);

        var connection = await Started((adapter, _script));

        // * each refused as it is asked: the first message its broker reads is the one after them
        string[][] refused = [["bead", "i", "a/b"], ["bead", "s", "a.b"], ["bead", "i", ""]];

        foreach (var topic in refused)
        {
            var publishing = adapter.Publish(new BrokerPublication { Topic = topic, Payload = new byte[] { 1 } });

            Assert.True(publishing.IsFaulted);
            Assert.Equal("a publication to a topic that is not of tokens", Assert.IsType<ArgumentException>(await FailureOf(() =>
            {
                return publishing;
            })).Message);
        }

        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 2 } }).WaitAsync(Patience, Cancelled));
        Assert.Equal(["/exchanges/bead/bead.i.ada"], connection.Transfers.Select((transfer) =>
        {
            return transfer.Message.Properties?.To;
        }).Where((to) =>
        {
            return to?.StartsWith("/exchanges/", StringComparison.Ordinal) == true;
        }));

        // and the first receiver it attaches is the one after the refused, an inbox's and a name's
        Assert.Equal("a subscription to a topic that is not of tokens", Assert.IsType<ArgumentException>(await FailureOf(() =>
        {
            return adapter.Subscribe(["bead", "i", "a/b"]);
        })).Message);
        Assert.Equal("a subscription to a topic that is not of tokens", Assert.IsType<ArgumentException>(await FailureOf(() =>
        {
            return adapter.Subscribe(["bead", "s", "#"]);
        })).Message);
        await adapter.Subscribe(Inbox).WaitAsync(Patience, Cancelled);
        Assert.Equal([InboxQueue], ReceiversOf(connection));
        await adapter.Stop();
    }

    [Fact]
    public async Task Subscribes_a_name_on_a_session_of_its_own_unsettled_first_no_max_message_size_held_once_its_ATTACH_named_its_source_spec_15_34()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));

        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        };

        var subscribing = adapter.Subscribe(Name);
        var attaching = await connection.Next((frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        });
        var attach = (Attach)attaching.Performative!;
        // ! the links still attached: a channel its management's session ended on is its to begin again
        var others = connection.Links.Where((link) =>
        {
            return link.Address != NameQueue && !link.IsDetached;
        }).Select((link) =>
        {
            return link.Channel;
        });

        Assert.Equal(
            (true, SenderSettleMode.Unsettled, ReceiverSettleMode.First, false),
            (attach.Role, attach.SndSettleMode, attach.RcvSettleMode, attach.HasField(10)));
        Assert.DoesNotContain(attaching.Channel, others);

        // ! nor does its inbox's receiver name one
        Assert.False(connection.LinkOf(InboxQueue).Attach.HasField(10));
        await Task.Delay(100, Cancelled);
        Assert.False(subscribing.IsCompleted);
        await connection.AnswerAttach(attaching);
        await subscribing.WaitAsync(Patience, Cancelled);

        // * a name held, subscribed again, is held at once, no second ATTACH
        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        Assert.Single(connection.Links, (link) =>
        {
            return link.Address == NameQueue;
        });
        await adapter.Stop();

        // at most once, settled
        _script.Holding = (_) =>
        {
            return false;
        };

        var quick = AdapterOf((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce };
        });
        await using var quickEnd = AdapterEnd.Of(quick);
        var quickConnection = await LinkUp((quick, _script));

        await quick.Subscribe(Name).WaitAsync(Patience, Cancelled);
        Assert.Equal(SenderSettleMode.Settled, quickConnection.LinkOf(NameQueue).Attach.SndSettleMode);
        await quick.Stop();
    }

    [Theory]
    [InlineData(Scripted)]
    [InlineData(Fixture, Skip = AmqpFixture.Reason, SkipUnless = nameof(IsBroker))]
    public async Task Refuses_a_name_whose_ATTACH_names_no_source_and_is_detached_whose_session_its_broker_ends_or_past_its_broker_s_channel_max_naming_it_and_keeps_every_other_spec_15_34(string against)
    {
        if (against == Fixture)
        {
            var linked = BrokerAdapterOf((Id, null));
            await using var linkedEnd = AdapterEnd.Of(linked);
            var (_, lost) = HeardOf(linked);

            await linked.Start().WaitAsync(Patience, Cancelled);
            await linked.Subscribe(Inbox).WaitAsync(Patience, Cancelled);
            await linked.Subscribe(Name).WaitAsync(Patience, Cancelled);
            Assert.Contains("amqp:not-found", (await FailureOf(() =>
            {
                return linked.Subscribe(["bead", "s", "nobody"]);
            })).Message, StringComparison.Ordinal);
            Assert.Contains("amqp:unauthorized-access", (await FailureOf(() =>
            {
                return linked.Subscribe(["bead", "s", "interop-ts"]);
            })).Message, StringComparison.Ordinal);

            // every other kept: its link, and its name, which an OPEN still reaches
            await AmqpFixture.Purge("bead.s.interop");

            var (reached, _) = HeardOf(linked);

            Assert.Equal(BrokerPublished.Taken, await linked.Publish(new BrokerPublication { Topic = Name, Payload = new byte[] { 7 } }).WaitAsync(Patience, Cancelled));
            await Until(() =>
            {
                return !reached.IsEmpty;
            });
            Assert.Equal((true, 0, 1), (linked.IsLinked, lost.Count, reached.Count));
            reached.First().Settle();
            await linked.Stop();

            return;
        }

        _script.ChannelMax = 6;

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        // * no source, and a DETACH naming why
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, "/queues/bead.s.absent");
        };

        var absent = adapter.Subscribe(["bead", "s", "absent"]);

        await connection.AnswerAttach(await connection.Next((frame) =>
        {
            return IsAttachOf(frame, "/queues/bead.s.absent");
        }), new Error(new Symbol("amqp:not-found")) { Description = "no queue 'bead.s.absent' in vhost '/'" });
        Assert.Equal("the broker of ada refused the subscription to bead.s.absent: amqp:not-found, no queue 'bead.s.absent' in vhost '/'", (await FailureOf(() =>
        {
            return absent;
        })).Message);

        // its session ended by its broker, as RabbitMQ refuses a read its permissions deny
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, "/queues/bead.s.denied");
        };

        var denied = adapter.Subscribe(["bead", "s", "denied"]);
        var attaching = await connection.Next((frame) =>
        {
            return IsAttachOf(frame, "/queues/bead.s.denied");
        });

        await connection.End(attaching.Channel, new Error(new Symbol("amqp:unauthorized-access")));
        Assert.Equal("the broker of ada refused the subscription to bead.s.denied: amqp:unauthorized-access", (await FailureOf(() =>
        {
            return denied;
        })).Message);

        // past what its broker's channel-max of 6 leaves beside its inbox's, its senders' and its
        // management's sessions: three names, the fourth refused before it begins one
        _script.Holding = (_) =>
        {
            return false;
        };
        await adapter.Subscribe(["bead", "s", "second"]).WaitAsync(Patience, Cancelled);
        await adapter.Subscribe(["bead", "s", "third"]).WaitAsync(Patience, Cancelled);

        var begun = connection.Of<Begin>().Count;

        Assert.Contains("channel-max, 6", (await FailureOf(() =>
        {
            return adapter.Subscribe(["bead", "s", "fourth"]);
        })).Message, StringComparison.Ordinal);
        Assert.Equal(begun, connection.Of<Begin>().Count);

        // and every other kept: its link, and its names, a message still handed on on each
        var (messages, _) = HeardOf(adapter);

        await connection.Deliver((connection.LinkOf(NameQueue), ParcelOf([1])));
        await connection.Deliver((connection.LinkOf("/queues/bead.s.third"), ParcelOf([3])));
        await Until(() =>
        {
            return messages.Count == 2;
        });
        Assert.Equal((true, 0, 2), (adapter.IsLinked, downs.Count, messages.Count));
        await adapter.Stop();

        // * a channel-max of 5, two names failed past their bound, neither their ATTACH nor their END
        // answered: their sessions hold their channels until their broker's END, and a third name
        // waits for one, failed at its own bound with no session begun, its link kept (AMQP 1.0
        // §2.7.1)
        _script.ChannelMax = 5;

        var bounded = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(1) };
        });
        await using var boundedEnd = AdapterEnd.Of(bounded);
        var (_, boundedDowns) = HeardOf(bounded);
        var bounding = await LinkUp((bounded, _script));

        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, "/queues/bead.s.first") || IsAttachOf(frame, "/queues/bead.s.second") || frame.Performative is AmqpEnd;
        };

        foreach (var withheld in new[] { "first", "second" })
        {
            Assert.IsType<TimeoutException>(await FailureOf(() =>
            {
                return bounded.Subscribe(["bead", "s", withheld]).WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
            }));
        }

        var begins = bounding.Of<Begin>().Count;
        var past = await FailureOf(() =>
        {
            return bounded.Subscribe(["bead", "s", "third"]).WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
        });

        Assert.IsType<TimeoutException>(past);
        Assert.Equal("the subscription of ada to bead.s.third was not held within 1000 ms, its connectTimeout, no session of its link freed a channel under its broker's channel-max, 5", past.Message);

        // ! no BEGIN for it: one would have come before the TRANSFER of a publication made after it (AMQP 1.0 §2.4)
        Assert.Equal(BrokerPublished.Taken, await bounded.Publish(new BrokerPublication { Topic = PeerInbox, Payload = new byte[] { 1 } }).WaitAsync(Patience, Cancelled));
        Assert.Equal((begins, true, 0), (bounding.Of<Begin>().Count, bounded.IsLinked, boundedDowns.Count));
        _script.Holding = (_) =>
        {
            return false;
        };
    }

    // spec 15.34
    [Fact]
    public async Task Waits_for_the_channel_an_ended_session_holds_begins_each_name_s_session_as_its_broker_s_END_comes_in_the_order_asked_and_fails_one_past_its_connectTimeout_naming_channel_max_its_link_kept_spec_15_34()
    {
        await Task.WhenAll(InTurn(), PastItsBound());

        static async Task InTurn()
        {
            await using var narrow = await NarrowLink.Of((5, Long), "one", "two");

            narrow.IsWithholding = true;
            await narrow.Adapter.Unsubscribe(NameOf("one")).WaitAsync(Patience, Cancelled);
            await narrow.Adapter.Unsubscribe(NameOf("two")).WaitAsync(Patience, Cancelled);
            await narrow.Withheld(2);

            var begins = narrow.Begins;
            var three = narrow.Adapter.Subscribe(NameOf("three"));
            var four = narrow.Adapter.Subscribe(NameOf("four"));

            // * past what the names held and asked leave, one is refused at once, beginning none
            Assert.Equal("its broker's channel-max, 5, leaves the link of ada no session for its name bead.s.five: it serves 0 names", (await FailureOf(() =>
            {
                return narrow.Adapter.Subscribe(NameOf("five"));
            })).Message);
            await Task.Delay(Silence, Cancelled);
            Assert.Equal((begins, false, false), (narrow.Begins, three.IsCompleted, four.IsCompleted));

            await narrow.Answered();
            await three.WaitAsync(Patience, Cancelled);
            Assert.Equal((begins + 1, false), (narrow.Begins, four.IsCompleted));
            await narrow.Answered();
            await four.WaitAsync(Patience, Cancelled);
            Assert.Equal((begins + 2, true, 0), (narrow.Begins, narrow.Adapter.IsLinked, narrow.Downs.Count));
            narrow.AssertWithinChannelMax();
        }

        static async Task PastItsBound()
        {
            await using var narrow = await NarrowLink.Of((5, TimeSpan.FromSeconds(1)), "one", "two");

            narrow.IsWithholding = true;
            await narrow.Adapter.Unsubscribe(NameOf("one")).WaitAsync(Patience, Cancelled);
            await narrow.Adapter.Unsubscribe(NameOf("two")).WaitAsync(Patience, Cancelled);
            await narrow.Withheld(2);

            var begins = narrow.Begins;
            var failed = await FailureOf(() =>
            {
                return narrow.Adapter.Subscribe(NameOf("three"));
            });

            Assert.IsType<TimeoutException>(failed);
            Assert.Equal("the subscription of ada to bead.s.three was not held within 1000 ms, its connectTimeout, no session of its link freed a channel under its broker's channel-max, 5", failed.Message);
            await Task.Delay(Silence, Cancelled);
            Assert.Equal((begins, true, 0), (narrow.Begins, narrow.Adapter.IsLinked, narrow.Downs.Count));
        }
    }

    // spec 15.34
    [Fact]
    public async Task Lets_go_at_once_of_a_name_whose_session_waits_for_a_channel_beginning_none_spec_15_34()
    {
        await Task.WhenAll(Asked(), AttachedAgain(), AtItsStop());

        static async Task Asked()
        {
            await using var narrow = await NarrowLink.Of((5, Long), "one", "two");

            narrow.IsWithholding = true;
            await narrow.Adapter.Unsubscribe(NameOf("one")).WaitAsync(Patience, Cancelled);
            await narrow.Withheld(1);

            var begins = narrow.Begins;
            var three = narrow.Adapter.Subscribe(NameOf("three"));

            await narrow.Adapter.Unsubscribe(NameOf("three")).WaitAsync(AtOnce, Cancelled);
            Assert.Equal("the name bead.s.three was let go as it attached", (await FailureOf(() =>
            {
                return three;
            })).Message);
            await narrow.Answered();
            await Task.Delay(Silence, Cancelled);
            Assert.Equal((begins, true, 0), (narrow.Begins, narrow.Adapter.IsLinked, narrow.Downs.Count));
        }

        static async Task AttachedAgain()
        {
            await using var narrow = await NarrowLink.Of((5, Long), "one", "two");

            narrow.IsWithholding = true;
            await narrow.Adapter.Unsubscribe(NameOf("one")).WaitAsync(Patience, Cancelled);
            await narrow.Connection.Detach(narrow.Connection.LinkOf("/queues/bead.s.two"), new Error(new Symbol("amqp:resource-deleted")));
            await narrow.Withheld(2);

            var begins = narrow.Begins;

            await narrow.Adapter.Unsubscribe(NameOf("two")).WaitAsync(AtOnce, Cancelled);
            await narrow.Answered();
            await narrow.Answered();
            await Task.Delay(Silence, Cancelled);
            Assert.Equal((begins, true, 0), (narrow.Begins, narrow.Adapter.IsLinked, narrow.Downs.Count));
        }

        static async Task AtItsStop()
        {
            await using var narrow = await NarrowLink.Of((5, Long), "one", "two");

            // * a publication its sender has no credit for keeps its stop's drain open
            narrow.Script.SenderCredit = 0;

            var detached = narrow.Sender("parcels");

            await narrow.Connection.Detach(detached);
            await narrow.Ended(detached);

            var from = narrow.Connection.Mark;
            var published = narrow.Adapter.Publish(ToPeer);

            await narrow.Connection.Next(
                (frame) =>
                {
                    return frame.Performative is Attach;
                },
                from: from);
            narrow.IsWithholding = true;
            await narrow.Adapter.Unsubscribe(NameOf("one")).WaitAsync(Patience, Cancelled);
            await narrow.Withheld(1);

            var begins = narrow.Begins;
            var three = narrow.Adapter.Subscribe(NameOf("three"));
            var stopping = narrow.Adapter.Stop();

            await narrow.Answered();
            narrow.IsWithholding = false;
            await Task.Delay(Silence, Cancelled);
            Assert.Equal((begins, false, false, false), (narrow.Begins, published.IsCompleted, three.IsCompleted, stopping.IsCompleted));

            // * its drain ended, the name that waited fails with the stop
            await narrow.Connection.Credit((narrow.Sender("parcels"), 1));
            Assert.Equal(BrokerPublished.Taken, await published.WaitAsync(Patience, Cancelled));
            Assert.Equal("the link of ada stopped", (await FailureOf(() =>
            {
                return three;
            })).Message);
            await stopping.WaitAsync(Patience, Cancelled);
            Assert.Empty(narrow.Downs);
        }
    }

    // spec 15.33, 15.34
    [Fact]
    public async Task Attaches_a_lost_name_again_before_a_sending_session_and_a_new_name_that_wait_for_a_channel_none_past_its_broker_s_channel_max_spec_15_33_15_34()
    {
        await Task.WhenAll(
            BeforeASendingSession(),
            BeforeANewName(),
            InTheirOrder(),
            PastItsBound(),
            WithItsLinkLost((connection) =>
            {
                connection.Cut();

                return Task.CompletedTask;
            }),
            WithItsLinkLost((connection) =>
            {
                return connection.Close(new Error(new Symbol("amqp:connection:forced")));
            }));

        static async Task BeforeASendingSession()
        {
            await using var narrow = await NarrowLink.Of((5, Long), "one", "two");

            narrow.IsWithholding = true;
            await narrow.Connection.Detach(narrow.Sender("parcels"));
            await narrow.Withheld(1);

            var published = narrow.Adapter.Publish(ToPeer);

            await narrow.LostName(("two", 2));
            await Task.Delay(Silence, Cancelled);
            Assert.Equal((false, true, 0), (published.IsCompleted, narrow.Adapter.IsLinked, narrow.Downs.Count));

            // * its own session's END last, and its publication goes
            await narrow.Answered();
            Assert.Equal(BrokerPublished.Taken, await published.WaitAsync(Patience, Cancelled));
            narrow.AssertWithinChannelMax();
        }

        static async Task BeforeANewName()
        {
            await using var narrow = await NarrowLink.Of((5, TimeSpan.FromSeconds(1)), "one", "two");

            narrow.IsWithholding = true;
            await narrow.Adapter.Unsubscribe(NameOf("one")).WaitAsync(Patience, Cancelled);
            await narrow.Withheld(1);

            var three = narrow.Adapter.Subscribe(NameOf("three"));

            await narrow.LostName(("two", 2));
            Assert.Contains("its connectTimeout, no session of its link freed a channel under its broker's channel-max, 5", (await FailureOf(() =>
            {
                return three;
            })).Message, StringComparison.Ordinal);
            await Task.Delay(Silence, Cancelled);
            Assert.Equal((true, 0), (narrow.Adapter.IsLinked, narrow.Downs.Count));
            narrow.AssertWithinChannelMax();
        }

        static async Task InTheirOrder()
        {
            await using var narrow = await NarrowLink.Of((5, Long), "one", "two");

            narrow.IsWithholding = true;
            await narrow.Adapter.Unsubscribe(NameOf("one")).WaitAsync(Patience, Cancelled);
            await narrow.Connection.Detach(narrow.Sender("parcels"));
            await narrow.Withheld(2);

            // * the name asked first, and served after the sending session all the same
            var three = narrow.Adapter.Subscribe(NameOf("three"));
            var published = narrow.Adapter.Publish(ToPeer);

            await narrow.Answered();
            Assert.Equal(BrokerPublished.Taken, await published.WaitAsync(Patience, Cancelled));
            Assert.False(three.IsCompleted);
            await narrow.Answered();
            await three.WaitAsync(Patience, Cancelled);
            narrow.AssertWithinChannelMax();
        }

        // the lost name given no channel within its bound: its link lost, saying so
        static async Task PastItsBound()
        {
            await using var narrow = await NarrowLink.Of((5, TimeSpan.FromSeconds(1)), "one", "two");

            // * a publication without an outcome, which fails in the loss's words
            narrow.Script.Holding = (frame) =>
            {
                return frame.Performative is AmqpEnd or AmqpTransfer;
            };

            var published = narrow.Adapter.Publish(ToPeer);

            await narrow.Connection.Detach(narrow.Connection.LinkOf("/queues/bead.s.two"));
            Assert.Equal("the link of ada could not attach its name bead.s.two again within 1000 ms, its connectTimeout, no session of its link freed a channel under its broker's channel-max, 5", (await FailureOf(() =>
            {
                return published;
            })).Message);
            Assert.Single(narrow.Downs);
        }

        // each of the three waiting as the link is lost, the session that holds the lowest channel
        // among the ended ones: its down told once, and each wait failed in the loss's words
        static async Task WithItsLinkLost(Func<ScriptedConnection, Task> lose)
        {
            await using var narrow = await NarrowLink.Of((5, Long), "one", "two");

            narrow.IsWithholding = true;
            await narrow.Connection.Detach(narrow.Sender("parcels"));
            await narrow.Adapter.Unsubscribe(NameOf("one")).WaitAsync(Patience, Cancelled);
            await narrow.Connection.Detach(narrow.Connection.LinkOf("/queues/bead.s.two"));
            await narrow.Withheld(3);

            var begins = narrow.Begins;
            var waiting = new[] { narrow.Adapter.Subscribe(NameOf("three")), narrow.Adapter.Publish(ToPeer) };

            await lose(narrow.Connection);

            var failures = new List<string>();

            foreach (var each in waiting)
            {
                failures.Add((await FailureOf(() =>
                {
                    return each;
                })).Message);
                Assert.Single(narrow.Downs);
            }

            Assert.All(failures, (failure) =>
            {
                Assert.StartsWith("the link of ada was lost: ", failure, StringComparison.Ordinal);
            });
            await Task.Delay(Silence, Cancelled);
            Assert.Equal((begins, false, 1), (narrow.Begins, narrow.Adapter.IsLinked, narrow.Downs.Count));
        }
    }

    // spec 15.33, 15.34
    [Fact]
    public async Task Begins_its_next_sending_session_once_a_channel_is_free_its_publications_waiting_in_it_and_loses_its_link_where_its_sender_is_not_attached_within_its_connectTimeout_spec_15_33_15_34()
    {
        await Task.WhenAll(
            OnceFree(),
            PastItsBound("END"),
            PastItsBound("BEGIN"),
            PastItsBound("ATTACH"),
            AtItsStop(),
            GivenUpAtItsStop(),
            OutOfItsGate());

        static async Task OnceFree()
        {
            await using var narrow = await NarrowLink.Of((4, Long), "one");

            narrow.IsWithholding = true;
            await narrow.Connection.Detach(narrow.Sender("parcels"));
            await narrow.Withheld(1);

            var begins = narrow.Begins;
            var watch = Stopwatch.StartNew();
            var published = narrow.Adapter.Publish(ToPeer);

            await Task.Delay(Silence, Cancelled);
            Assert.Equal((begins, false, true), (narrow.Begins, published.IsCompleted, narrow.Adapter.IsLinked));
            await narrow.Answered();
            Assert.Equal(BrokerPublished.Taken, await published.WaitAsync(Patience, Cancelled));

            // * past the bound it had, its sender attached within it
            await Task.Delay(Long + TimeSpan.FromSeconds(1) - watch.Elapsed, Cancelled);
            Assert.Equal((true, 0), (narrow.Adapter.IsLinked, narrow.Downs.Count));
            narrow.AssertWithinChannelMax();
        }

        // each sender's session past its bound, its broker's END, its BEGIN or its ATTACH withheld
        static async Task PastItsBound(string withheld)
        {
            foreach (var (sender, publication) in new[] { ("inboxes", ToPeer), ("names", ToName) })
            {
                await using var narrow = await NarrowLink.Of((4, TimeSpan.FromSeconds(1)), "one");
                var link = narrow.Sender(sender == "inboxes" ? "parcels" : "opens");

                if (withheld == "END")
                {
                    narrow.IsWithholding = true;
                    await narrow.Connection.Detach(link);
                    await narrow.Withheld(1);
                }
                else
                {
                    await narrow.Connection.End(link.Channel);
                    await narrow.Ended(link);
                    narrow.Script.Holding = (frame) =>
                    {
                        return withheld == "BEGIN" ? frame.Performative is Begin : frame.Performative is Attach { Role: false };
                    };
                }

                var why = withheld == "END" ? ", no session of its link freed a channel under its broker's channel-max, 4" : "";

                Assert.Equal($"the link of ada was lost: its sender to {sender} was not attached within 1000 ms, its connectTimeout{why}", (await FailureOf(() =>
                {
                    return narrow.Adapter.Publish(publication);
                })).Message);
                Assert.Equal((false, 1), (narrow.Adapter.IsLinked, narrow.Downs.Count));
            }
        }

        static async Task AtItsStop()
        {
            await using var narrow = await NarrowLink.Of((4, TimeSpan.FromSeconds(6)), "one");

            narrow.IsWithholding = true;
            await narrow.Connection.Detach(narrow.Sender("parcels"));
            await narrow.Withheld(1);

            var published = narrow.Adapter.Publish(ToPeer);

            await Task.Delay(TimeSpan.FromSeconds(4), Cancelled);

            var stopping = narrow.Adapter.Stop();

            // * 3 seconds past its session's bound, and short of the stop's own
            await Task.Delay(TimeSpan.FromSeconds(5), Cancelled);
            Assert.Equal((false, false), (published.IsCompleted, stopping.IsCompleted));
            Assert.Equal("the link of ada stopped", (await FailureOf(() =>
            {
                return published;
            })).Message);
            await stopping.WaitAsync(Patience, Cancelled);
            Assert.Empty(narrow.Downs);
        }

        // ! a session no publication waits for any more, begun as the stop asks its inbox's deletion,
        // would take the channel kept for that request
        static async Task GivenUpAtItsStop()
        {
            await using var narrow = await NarrowLink.Of((4, Long), "one");
            using var given = new CancellationTokenSource();

            narrow.IsWithholding = true;
            await narrow.Connection.Detach(narrow.Sender("parcels"));
            await narrow.Withheld(1);

            var published = narrow.Adapter.Publish(ToPeer with { CancellationToken = given.Token });

            await given.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return published;
            });
            narrow.Script.Holding = (frame) =>
            {
                return IsRequestOf(frame, "DELETE");
            };

            var stopping = narrow.Adapter.Stop();

            await narrow.Connection.Next((frame) =>
            {
                return IsRequestOf(frame, "DELETE");
            });

            var begins = narrow.Begins;

            await narrow.Answered();
            await Task.Delay(Silence, Cancelled);
            Assert.Equal((begins, false), (narrow.Begins, stopping.IsCompleted));
            await narrow.Connection.Answer(narrow.Connection.Transfers.Last((transfer) =>
            {
                return transfer.IsRequest;
            }), ("200", new Map { ["message_count"] = 0UL }));
            await stopping.WaitAsync(Patience, Cancelled);
        }

        // ! begun out of the adapter's gate: its library ends a connection's sessions under the lock it
        // begins one under, and each end takes that gate
        static async Task OutOfItsGate()
        {
            var clock = new AskingClock();
            await using var script = AmqpScript.Start();
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, Platform = clock });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var connection = await LinkUp((adapter, script));
            var ended = connection.Links.First((link) =>
            {
                return link.Name.StartsWith("parcels", StringComparison.Ordinal);
            }).Channel;

            await connection.End(ended);
            await connection.Next((frame) =>
            {
                return frame.Performative is AmqpEnd && frame.Channel == ended;
            });
            clock.Asks = () =>
            {
                return adapter.IsLinked;
            };
            Assert.Equal(BrokerPublished.Taken, await adapter.Publish(ToPeer).WaitAsync(Patience, Cancelled));
            clock.Asks = null;
            Assert.True(clock.IsAnswered);
        }
    }

    // spec 15.33, 15.34
    [Fact]
    public async Task Links_under_a_channel_max_of_3_one_session_of_its_management_at_a_time_and_fails_its_start_under_one_of_2_naming_it_spec_15_33_15_34()
    {
        await using (var narrow = await NarrowLink.Of((3, Long)))
        {
            // * its inbox's, its two senders' and one of its management's, its stop's one more
            Assert.Equal(4, narrow.Begins);
            await narrow.Adapter.Stop().WaitAsync(Patience, Cancelled);
            Assert.Equal(5, narrow.Begins);
            Assert.Contains(narrow.Connection.Frames, (frame) =>
            {
                return IsRequestOf(frame, "DELETE");
            });
            narrow.AssertWithinChannelMax();
        }

        // * under two, no link, and no session begun
        _script.ChannelMax = 2;

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var starting = adapter.Start();
        var connection = await _script.Connection();

        Assert.Equal("its broker's channel-max, 2, leaves the link of ada 3 sessions, and it takes 4", (await FailureOf(() =>
        {
            return starting;
        })).Message);
        await connection.Closed.WaitAsync(Patience, Cancelled);
        Assert.Empty(connection.Of<Begin>());

        // * its management's END withheld as it links: no session begins beside it past its bound, and
        // its start fails
        _script.ChannelMax = 3;
        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpEnd;
        };

        var bounded = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(1) };
        });
        await using var boundedEnd = AdapterEnd.Of(bounded);
        var bounding = await Started((bounded, _script));

        Assert.IsType<TimeoutException>(await FailureOf(() =>
        {
            return bounded.Subscribe(Inbox);
        }));
        Assert.Equal((3, false), (bounding.Of<Begin>().Count, bounded.IsLinked));
    }

    // spec 15.33
    [Fact]
    public async Task Ends_the_session_of_a_sender_its_broker_detached_its_channel_free_for_the_next_spec_15_33()
    {
        await using var narrow = await NarrowLink.Of((9, Long), "one");

        for (var count = 1; count <= 12; count += 1)
        {
            var detached = narrow.Sender("parcels");
            var from = narrow.Connection.Mark;

            await narrow.Connection.Detach(detached, new Error(new Symbol("amqp:not-found")));
            await narrow.Connection.Next(
                (frame) =>
                {
                    return frame.Performative is AmqpEnd && frame.Channel == detached.Channel;
                },
                from: from);
            Assert.Equal(BrokerPublished.Taken, await narrow.Adapter.Publish(ToPeer).WaitAsync(Patience, Cancelled));
        }

        Assert.Equal((true, 0), (narrow.Adapter.IsLinked, narrow.Downs.Count));
        narrow.AssertWithinChannelMax();
    }

    // what shows that nothing happens: past the 2 seconds of spec 15.12 and every platform's check
    private static readonly TimeSpan Silence = TimeSpan.FromSeconds(3);

    // a connect timeout no silence reaches, and what settles short of it
    private static readonly TimeSpan Long = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan AtOnce = TimeSpan.FromSeconds(2);

    private static readonly BrokerPublication ToPeer = new() { Topic = PeerInbox, Payload = new byte[] { 1 } };
    private static readonly BrokerPublication ToName = new() { Topic = Name, Payload = new byte[] { 1 } };

    private static string[] NameOf(string name)
    {
        return ["bead", "s", name];
    }

    // a clock that asks something of another thread as its next timer is made, once `Asks` is given
    private sealed class AskingClock : TimeProvider
    {
        public Func<bool>? Asks { get; set; }

        public bool IsAnswered { get; private set; }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            if (Asks is { } asks)
            {
                IsAnswered = Task.Run(asks).Wait(AtOnce);
            }

            return base.CreateTimer(callback, state, dueTime, period);
        }
    }

    // a link of its own under a channel-max its test names, serving names, the ENDs it sends withheld
    // once told, until the test answers each in the order they came
    private sealed class NarrowLink : IAsyncDisposable
    {
        private readonly ConcurrentQueue<ushort> _withheld = new();
        private volatile bool _isWithholding;

        private NarrowLink((ushort ChannelMax, TimeSpan ConnectTimeout) bounds)
        {
            Script = AmqpScript.Start();
            Script.ChannelMax = bounds.ChannelMax;
            Script.Holding = (frame) =>
            {
                if (!_isWithholding || frame.Performative is not AmqpEnd)
                {
                    return false;
                }

                _withheld.Enqueue(frame.Channel);

                return true;
            };
            Adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = Script.Uri, ConnectTimeout = bounds.ConnectTimeout });
            (_, Downs) = HeardOf(Adapter);
        }

        public AmqpScript Script { get; }

        public AmqpBrokerAdapter Adapter { get; }

        public ScriptedConnection Connection { get; private set; } = null!;

        public ConcurrentQueue<BrokerDown> Downs { get; }

        public bool IsWithholding
        {
            get
            {
                return _isWithholding;
            }

            set
            {
                _isWithholding = value;
            }
        }

        public int Begins
        {
            get
            {
                return Connection.Of<Begin>().Count;
            }
        }

        public static async Task<NarrowLink> Of((ushort ChannelMax, TimeSpan ConnectTimeout) bounds, params string[] names)
        {
            var narrow = new NarrowLink(bounds);

            narrow.Connection = await LinkUp((narrow.Adapter, narrow.Script));

            foreach (var name in names)
            {
                await narrow.Adapter.Subscribe(NameOf(name)).WaitAsync(Patience, Cancelled);
            }

            return narrow;
        }

        // its sender of a kind, the last attached: `parcels`, to inboxes, or `opens`, to names
        public ScriptedLink Sender(string kind)
        {
            return Connection.Links.Last((link) =>
            {
                return link.Name.StartsWith(kind, StringComparison.Ordinal);
            });
        }

        // until it withholds `count` ENDs
        public async Task Withheld(int count)
        {
            await AmqpBrokerAdapterTests.Until(() =>
            {
                return _withheld.Count == count;
            });
            Assert.Equal(count, _withheld.Count);
        }

        // answers the END withheld first
        public async Task Answered()
        {
            Assert.True(_withheld.TryDequeue(out var channel));
            await Connection.AnswerEnd(channel);
        }

        // a held name's receiver detached, its session's END, the `Count`th withheld, answered at once,
        // until that name is attached again
        public async Task LostName((string Name, int Count) lost)
        {
            var address = $"/queues/bead.s.{lost.Name}";
            var from = Connection.Mark;
            var channel = Connection.LinkOf(address).Channel;

            await Connection.Detach(Connection.LinkOf(address), new Error(new Symbol("amqp:resource-deleted")));
            await Withheld(lost.Count);
            await Connection.AnswerEnd(channel);
            await Connection.Next(
                (frame) =>
                {
                    return IsAttachOf(frame, address);
                },
                from: from);
        }

        // until the adapter's END came for a link's session, whose channel no other took before
        public Task<ScriptedFrame> Ended(ScriptedLink link)
        {
            return Connection.Next((frame) =>
            {
                return frame.Performative is AmqpEnd && frame.Channel == link.Channel;
            });
        }

        public void AssertWithinChannelMax()
        {
            Assert.All(Connection.Frames, (frame) =>
            {
                Assert.InRange(frame.Channel, 0, Script.ChannelMax);
            });
        }

        public async ValueTask DisposeAsync()
        {
            _isWithholding = false;
            await Script.DisposeAsync();
            await Adapter.Stop();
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
        var first = await _script.Connection();

        await starting.WaitAsync(Patience, Cancelled);
        first.Cut();
        await heard.Task.WaitAsync(Patience, Cancelled);
        await participant.Stop().WaitAsync(Patience, Cancelled);
        await participant.Start().WaitAsync(Patience, Cancelled);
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
        var first = await _script.Connection();

        await starting.WaitAsync(Patience, Cancelled);
        first.Cut();
        await _script.Connection();
        await Until(() =>
        {
            return participant.IsLinked;
        });
        Assert.Equal((true, true), (participant.IsLinked, adapter.IsLinked));
    }

    /// <summary>Refuses what is asked of a link AMQP.Net Lite knows closed once that link's down is told, never before.</summary>
    [Fact]
    public async Task Refuses_what_is_asked_of_an_AMQP_link_its_library_knows_closed_once_its_down_is_told_spec_15_21_15_24()
    {
        // * the time between that library's close and its down told is a turn: asked of from three
        // threads as each of these links ends
        for (var trial = 0; trial < 60; trial++)
        {
            var adapter = AdapterOf();
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var connection = await LinkUp((adapter, _script));
            using var given = new CancellationTokenSource();

            await given.CancelAsync();

            // whether a subscription was refused with no down told yet
            bool IsRefusedEarly()
            {
                var clock = Stopwatch.StartNew();

                while (clock.Elapsed < Patience)
                {
                    var asked = adapter.Subscribe(Name, new BrokerSubscription { CancellationToken = given.Token });

                    if (asked.Exception?.InnerException is InvalidOperationException)
                    {
                        return downs.IsEmpty;
                    }
                }

                return false;
            }

            var asking = Enumerable.Range(0, 3).Select((_) =>
            {
                return Task.Factory.StartNew(IsRefusedEarly, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
            }).ToList();

            await Task.Delay(10, Cancelled);

            if (trial % 2 == 0)
            {
                connection.Cut();
            }
            else
            {
                await connection.Close();
            }

            var early = await Task.WhenAll(asking);

            Assert.DoesNotContain(true, early);
        }
    }

    [Fact]
    public async Task Tells_its_link_lost_before_it_fails_a_name_s_subscription_whose_ATTACH_is_pending_its_connection_cut_or_closed_by_its_broker_spec_15_21_15_24_15_33()
    {
        static Task Cut(ScriptedConnection connection)
        {
            connection.Cut();

            return Task.CompletedTask;
        }

        // * the cut and a CLOSE naming an error; then the cut, a CLOSE of amqp:connection:forced and
        // one naming no error with the name's session on a channel below its inbox's, which its
        // library ends first
        var legs = new (string Name, bool IsBelow, Func<ScriptedConnection, Task> End)[]
        {
            ("cut", false, Cut),
            ("closed, amqp:internal-error", false, (connection) =>
            {
                return connection.Close(new Error(new Symbol("amqp:internal-error")));
            }),
            ("cut, below its inbox", true, Cut),
            ("closed, amqp:connection:forced, below its inbox", true, (connection) =>
            {
                return connection.Close(new Error(new Symbol("amqp:connection:forced")));
            }),
            ("closed with no error, below its inbox", true, (connection) =>
            {
                return connection.Close();
            }),
        };

        foreach (var (name, isBelow, end) in legs)
        {
            // the adapter alone: its down told before the subscription fails, in the loss's words
            {
                var adapter = AdapterOf();
                await using var adapterEnd = AdapterEnd.Of(adapter);
                var (_, downs) = HeardOf(adapter);
                var connection = await LinkUp((adapter, _script));

                if (isBelow)
                {
                    await Below((connection, adapter));
                }

                _script.Holding = (frame) =>
                {
                    return IsAttachOf(frame, NameQueue);
                };

                var subscribing = adapter.Subscribe(Name);

                // ! awaited, never read from a field: a continuation that cannot run inline is queued,
                // and then races the test's own await
                var toldAsItFailed = subscribing.ContinueWith(
                    (_) =>
                    {
                        return downs.Count;
                    },
                    CancellationToken.None,
                    TaskContinuationOptions.ExecuteSynchronously,
                    TaskScheduler.Default);
                var attaching = await connection.Next((frame) =>
                {
                    return IsAttachOf(frame, NameQueue);
                });

                // ! asked of the legs below alone: its inbox takes its management's channel where the
                // library freed it by then, and a name's session is below or above it by that race
                Assert.True(!isBelow || attaching.Channel < connection.LinkOf(InboxQueue).Channel, name);
                _script.Holding = (_) =>
                {
                    return false;
                };
                await end(connection);

                var failure = await FailureOf(() =>
                {
                    return subscribing;
                });

                Assert.IsType<IOException>(failure);
                Assert.StartsWith("the link of ada was lost: ", failure.Message, StringComparison.Ordinal);
                Assert.Equal((name, 1, 1), (name, await toldAsItFailed, downs.Count));
            }

            // * a participant over it: its server's start settles started, nothing is reported, and
            // its next link serves the name
            {
                var adapter = AdapterOf();
                await using var participant = new BrokerParticipant(adapter, new BrokerParticipantOptions
                {
                    Heartbeat = Timeout.InfiniteTimeSpan,
                    Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.Zero) },
                });
                await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
                var reported = new ConcurrentQueue<string>();

                participant.Error += (reason) =>
                {
                    reported.Enqueue(reason.Message);
                };
                server.Error += (reason, _) =>
                {
                    reported.Enqueue(reason.Message);
                };

                var starting = participant.Start();
                var connection = await _script.Connection();

                await starting.WaitAsync(Patience, Cancelled);

                if (isBelow)
                {
                    await Below((connection, adapter));
                }

                _script.Holding = (frame) =>
                {
                    return IsAttachOf(frame, NameQueue);
                };

                var serving = server.Start();
                var attaching = await connection.Next((frame) =>
                {
                    return IsAttachOf(frame, NameQueue);
                });

                Assert.True(!isBelow || attaching.Channel < connection.LinkOf(InboxQueue).Channel, name);
                _script.Holding = (_) =>
                {
                    return false;
                };
                await end(connection);
                await serving.WaitAsync(Patience, Cancelled);

                var next = await _script.Connection();

                await next.Next((frame) =>
                {
                    return IsAttachOf(frame, NameQueue);
                });
                await Until(() =>
                {
                    return participant.Names.Contains("interop");
                });
                Assert.Equal((name, true), (name, participant.Names.Contains("interop")));
                Assert.Empty(reported);
            }
        }
    }

    [Fact]
    public async Task Fails_a_name_s_subscription_not_held_within_connectTimeout_ends_its_session_and_keeps_its_link_gives_no_credit_to_an_ATTACH_answered_after_that_END_and_lets_that_name_go_at_once_spec_15_34()
    {
        const string PastBound = "the subscription of ada to {0} was not held within 1000 ms, its connectTimeout";
        static AmqpBrokerAdapterOptions OneSecond(AmqpBrokerAdapterOptions options)
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(1) };
        }

        // * its ATTACH withheld: past its bound, its session's END, then the late ATTACH, given no
        // credit, and that END answered; its let-go settles at once, and its link takes another name
        {
            var adapter = AdapterOf(OneSecond);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var connection = await LinkUp((adapter, _script));

            _script.Holding = (frame) =>
            {
                return IsAttachOf(frame, NameQueue) || frame.Performative is AmqpEnd;
            };

            var asked = connection.Mark;
            var subscribing = adapter.Subscribe(Name);
            var attaching = await connection.Next((frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            });
            var failure = await FailureOf(() =>
            {
                return subscribing.WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
            });

            Assert.IsType<TimeoutException>(failure);
            Assert.Equal(string.Format(CultureInfo.InvariantCulture, PastBound, "bead.s.interop"), failure.Message);
            await connection.Next(
                (frame) =>
                {
                    return frame.Performative is AmqpEnd && frame.Channel == attaching.Channel;
                },
                from: asked);
            await adapter.Unsubscribe(Name).WaitAsync(Patience, Cancelled);

            var late = connection.Mark;

            await connection.AnswerAttach(attaching);
            await connection.AnswerEnd(attaching.Channel);
            _script.Holding = (_) =>
            {
                return false;
            };
            await adapter.Subscribe(["bead", "s", "second"]).WaitAsync(Patience, Cancelled);

            // ! no FLOW for the late ATTACH: one would have come before the next ATTACH (AMQP 1.0 §2.4)
            var handle = ((Attach)attaching.Performative!).Handle;
            var before = connection.Frames.Skip(late).TakeWhile((frame) =>
            {
                return !IsAttachOf(frame, "/queues/bead.s.second");
            }).ToList();

            Assert.True(IsAttachOf(connection.Frames[late + before.Count], "/queues/bead.s.second"));
            Assert.DoesNotContain(before, (frame) =>
            {
                return frame.Performative is Flow { HasHandle: true } flow && frame.Channel == attaching.Channel && flow.Handle == handle;
            });
            Assert.Equal((true, 0), (adapter.IsLinked, downs.Count));
            await adapter.Stop();
        }

        // * its BEGIN withheld: past its bound, no ATTACH, and its END once its BEGIN came
        {
            var adapter = AdapterOf(OneSecond);
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var connection = await LinkUp((adapter, _script));

            _script.Holding = (frame) =>
            {
                return frame.Performative is Begin;
            };

            var asked = connection.Mark;
            var subscribing = adapter.Subscribe(Name);
            var beginning = await connection.Next(
                (frame) =>
                {
                    return frame.Performative is Begin;
                },
                from: asked);
            var failure = await FailureOf(() =>
            {
                return subscribing.WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
            });

            Assert.IsType<TimeoutException>(failure);
            Assert.Equal(string.Format(CultureInfo.InvariantCulture, PastBound, "bead.s.interop"), failure.Message);

            var begun = connection.Mark;

            _script.Holding = (_) =>
            {
                return false;
            };
            Assert.Single(connection.Frames.Skip(asked), (frame) =>
            {
                return frame.Channel == beginning.Channel;
            });
            await connection.Send(beginning.Channel, new Begin { RemoteChannel = beginning.Channel, NextOutgoingId = 0, IncomingWindow = 65_536, OutgoingWindow = 65_536, HandleMax = 255 });
            await connection.Next(
                (frame) =>
                {
                    return frame.Performative is AmqpEnd && frame.Channel == beginning.Channel;
                },
                from: begun);
            await adapter.Subscribe(["bead", "s", "second"]).WaitAsync(Patience, Cancelled);
            Assert.Equal((true, 0), (adapter.IsLinked, downs.Count));
            await adapter.Stop();
        }

        // * a participant's name whose ATTACH is withheld as it links anew: reported in the timeout's
        // words, then up with its other name
        {
            await using var participant = new BrokerParticipant(AdapterOf(OneSecond), new BrokerParticipantOptions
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
            var first = await _script.Connection();

            await starting.WaitAsync(Patience, Cancelled);
            _script.Holding = (frame) =>
            {
                return IsAttachOf(frame, "/queues/bead.s.beta");
            };
            first.Cut();
            await _script.Connection();
            await Until(
                () =>
                {
                    return states.Count == 3;
                },
                TimeSpan.FromSeconds(10));
            Assert.Equal(["up", "down", "up"], states);
            Assert.Equal([$"the name beta is not served: {string.Format(CultureInfo.InvariantCulture, PastBound, "bead.s.beta")}"], reported);
            Assert.Equal(["alpha"], participant.Names);
            _script.Holding = (_) =>
            {
                return false;
            };
        }
    }

    [Fact]
    public async Task Replenishes_credit_for_an_AMQP_transfer_that_arrives_settled()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce, LinkCredit = 1 };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, _) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var inbox = connection.LinkOf(InboxQueue);

        await connection.Deliver((inbox, ParcelOf([42])), isSettled: true);
        await Until(() =>
        {
            return !messages.IsEmpty;
        });

        var message = Assert.Single(messages);
        Assert.Equal(new byte[] { 42 }, message.Payload.ToArray());
        Assert.Equal(0, adapter.Unsettled);
        message.Settle();
        await Until(() =>
        {
            return inbox.Credit == 1;
        });
        Assert.Equal(0, adapter.Unsettled);
    }

    [Fact]
    public async Task Deletes_its_inbox_by_name_when_it_has_no_local_receiving_link()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await Started((adapter, _script));

        await adapter.Unsubscribe(Inbox).WaitAsync(Patience, Cancelled);
        Assert.Contains(connection.Frames, (frame) =>
        {
            return IsRequestOf(frame, "DELETE");
        });

        await adapter.Subscribe(Inbox).WaitAsync(Patience, Cancelled);
        Assert.True(adapter.IsLinked);
    }

    [Fact]
    public async Task Grants_its_inbox_s_receiver_linkCredit_as_it_attaches_and_one_more_as_each_message_is_settled_never_as_it_arrives_spec_15_34()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { LinkCredit = 3 };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, _) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var inbox = connection.LinkOf(InboxQueue);

        List<Flow> FlowsOf()
        {
            return [.. connection.Frames.Where((frame) =>
            {
                return frame.Channel == inbox.Channel && frame.Performative is Flow { HasHandle: true } flow && flow.Handle == inbox.Handle;
            }).Select((frame) =>
            {
                return (Flow)frame.Performative!;
            })];
        }

        await Until(() =>
        {
            return FlowsOf().Count > 0;
        });
        Assert.Equal(3u, Assert.Single(FlowsOf()).LinkCredit);

        for (var each = 0; each < 3; each += 1)
        {
            await connection.Deliver((inbox, ParcelOf([(byte)each])));
        }

        await Until(() =>
        {
            return messages.Count == 3;
        });
        await Task.Delay(100, Cancelled);

        // * none granted as they arrive
        Assert.Single(FlowsOf());

        Assert.True(messages.TryDequeue(out var first));
        first.Settle();
        await Until(() =>
        {
            return FlowsOf().Count > 1;
        });
        Assert.Equal((3u, 1u), (FlowsOf()[1].DeliveryCount, FlowsOf()[1].LinkCredit));
        await adapter.Stop();
    }

    // spec 15.37.2
    [Fact]
    public async Task Grants_a_name_s_receiver_a_credit_of_1_so_that_of_the_OPENs_its_broker_holds_for_a_member_with_room_for_one_it_hands_on_one_the_others_left_in_the_name_s_queue_none_refused_spec_15_34()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        await using var participant = new BrokerParticipant(adapter);
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"], IsInGroup = true, MaximumConnections = 1 });
        var starting = server.Start();
        var connection = await _script.Connection();

        await starting.WaitAsync(Patience, Cancelled);

        var inbox = connection.LinkOf(InboxQueue);
        var name = connection.LinkOf(NameQueue);

        await Until(() =>
        {
            return inbox.Credit > 0 && name.Credit > 0;
        });
        Assert.Equal((1_000L, 1L), (inbox.Credit, name.Credit));

        // * three OPENs waiting in the name's queue, the first handed on alone
        var waiting = new Queue<byte>([1, 2, 3]);

        await connection.Deliver((name, OpenOf(waiting.Dequeue())));

        // * the first taken, half-open, which leaves the name held; its third leg fills the server
        await Until(() =>
        {
            return TransfersTo((connection, "/exchanges/bead/bead.i.peer")).Count == 1;
        });

        var accept = BrokerParcels.Read(((Data)TransfersTo((connection, "/exchanges/bead/bead.i.peer"))[0].Message.BodySection).Binary).Parcel!;

        await connection.Deliver((inbox, ParcelOf(BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Ping, Opener = 0xA0UL << 56 | 1, Acceptor = accept.Acceptor, Sequence = 2 }))));

        // the name let go, no credit given for another, and the others left in its queue
        await connection.Next((frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach detach && frame.Channel == name.Channel && detach.Handle == name.Handle;
        });

        while (waiting.Count > 0 && name.Credit > 0 && !name.IsDetached)
        {
            await connection.Deliver((name, OpenOf(waiting.Dequeue())));
        }

        await Task.Delay(100, Cancelled);
        Assert.Equal([BrokerParcelKinds.Accept, BrokerParcelKinds.Pong], KindsTo((connection, "/exchanges/bead/bead.i.peer")));
        Assert.Equal(2, waiting.Count);
        await server.Stop();
    }

    [Fact]
    public async Task Lets_a_name_go_once_its_DETACH_came_and_its_inbox_once_management_deleted_it_telling_no_loss_spec_15_34()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        // * its DETACH held: it lets the name go once its broker answered
        _script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach;
        };

        var name = connection.LinkOf(NameQueue);

        await connection.Deliver((name, ParcelOf([1])));
        await Until(() =>
        {
            return messages.Count == 1;
        });

        // ! its DETACH waits for what it handed on to be settled, and none is credited once it is let go
        var unsubscribing = adapter.Unsubscribe(Name);

        await Task.Delay(100, Cancelled);
        Assert.Equal((false, false), (connection.Frames.Any((frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach detach && detach.Handle == name.Handle && frame.Channel == name.Channel;
        }), unsubscribing.IsCompleted));
        Assert.True(messages.TryDequeue(out var handedOn));
        handedOn.Settle();

        var detaching = await connection.Next<global::Amqp.Framing.Detach>();

        Assert.Equal(name.Handle, detaching.Performative.Handle);
        await Task.Delay(100, Cancelled);
        Assert.Equal((false, 0L), (unsubscribing.IsCompleted, name.Credit));
        await connection.Send(detaching.Frame.Channel, new global::Amqp.Framing.Detach { Handle = name.Handle, Closed = true });
        await unsubscribing.WaitAsync(Patience, Cancelled);
        await connection.Next((frame) =>
        {
            return frame.Performative is AmqpEnd && frame.Channel == name.Channel;
        });

        // * subscribed again and let go holding nothing, its DETACH at once: what its broker hands on
        // before it answered that DETACH is not handed on, and the name is let go once it did
        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        var again = connection.LinkOf(NameQueue);

        await Until(() =>
        {
            return again.Credit > 0;
        });

        var unsubscribingAgain = adapter.Unsubscribe(Name);
        var detachingAgain = await connection.Next<global::Amqp.Framing.Detach>(1);

        Assert.Equal(again.Handle, detachingAgain.Performative.Handle);
        await connection.Deliver((again, ParcelOf([2])));
        await Task.Delay(100, Cancelled);
        Assert.Equal((false, 0), (unsubscribingAgain.IsCompleted, messages.Count));
        await connection.Send(detachingAgain.Frame.Channel, new global::Amqp.Framing.Detach { Handle = again.Handle, Closed = true });
        await unsubscribingAgain.WaitAsync(Patience, Cancelled);

        // its inbox once its broker's management deleted it, its receiver detached by its broker with it
        _script.Holding = (frame) =>
        {
            return IsRequestOf(frame, "DELETE");
        };

        var inbox = connection.LinkOf(InboxQueue);
        var leaving = adapter.Unsubscribe(Inbox);
        var (deleted, transfer) = await connection.NextRequest(2);

        Assert.Equal(("DELETE", "/queues/bead.i.ada"), (deleted.Method, deleted.Path));
        await Task.Delay(100, Cancelled);
        Assert.False(leaving.IsCompleted);
        await connection.Detach(inbox, new Error(new Symbol("amqp:resource-deleted")));
        await connection.Answer(transfer, ("200", new Map { ["message_count"] = 0UL }));
        await leaving.WaitAsync(Patience, Cancelled);
        await Task.Delay(100, Cancelled);
        Assert.Empty(downs);

        // a name it does not hold let go at once
        await adapter.Unsubscribe(["bead", "s", "other"]).WaitAsync(Patience, Cancelled);
        await adapter.Stop();

        // * an inbox whose deletion is answered other than 200 is refused, naming it, and still held:
        // its end then its link lost
        _script.Holding = (_) =>
        {
            return false;
        };
        _script.Management = (request) =>
        {
            return request.Method switch
            {
                "PUT" => ("201", new Map()),
                "POST" => ("204", null),
                _ => ("500", null),
            };
        };

        var kept = await LinkUp((adapter, _script));

        Assert.Equal("its broker refused to delete the inbox bead.i.ada of ada: 500", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return adapter.Unsubscribe(Inbox);
        })).Message);
        await kept.Detach(kept.LinkOf(InboxQueue), new Error(new Symbol("amqp:resource-deleted")));
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        Assert.Equal((1, false), (downs.Count, adapter.IsLinked));
    }

    [Fact]
    public async Task Lets_a_name_go_within_one_connectTimeout_what_it_handed_on_settled_and_its_DETACH_answered_and_tells_its_link_lost_past_it_spec_15_34_15_37()
    {
        const string LostWithin = "the link of ada was lost: it let the name bead.s.interop go within no 300 ms, its connectTimeout";

        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(300) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var told = new ConcurrentQueue<string>();

        adapter.Down += (_) =>
        {
            told.Enqueue("down");
        };

        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        // * what it handed on not settled within it: no DETACH goes, and its link is lost, its
        // let-go failed before its link is told lost, so that a stop that let it go reads that bound
        // passed (spec 15.21)
        var name = connection.LinkOf(NameQueue);

        await connection.Deliver((name, ParcelOf([1])));
        await Until(() =>
        {
            return !messages.IsEmpty;
        });

        var leaving = adapter.Unsubscribe(Name);

        _ = leaving.ContinueWith(
            (_) =>
            {
                told.Enqueue("failed");
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
        Assert.Equal(LostWithin, (await Assert.ThrowsAsync<IOException>(() =>
        {
            return leaving;
        })).Message);
        await connection.Closed.WaitAsync(Patience, Cancelled);

        // * its connection ends before its down is told
        await Until(() =>
        {
            return told.Count == 2;
        });
        Assert.Equal((1, false, 0), (downs.Count, adapter.IsLinked, adapter.Unsettled));
        Assert.Equal(["failed", "down"], told);
        Assert.DoesNotContain(connection.Frames, (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach detach && frame.Channel == name.Channel && detach.Handle == name.Handle;
        });
        Assert.True(messages.TryDequeue(out var late));
        late.Settle();
        Assert.Empty(connection.Of<global::Amqp.Framing.Dispose>());

        // * its DETACH not answered within it: its link lost the same
        _script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach;
        };

        var unanswered = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        Assert.Equal(LostWithin, (await Assert.ThrowsAsync<IOException>(() =>
        {
            return adapter.Unsubscribe(Name);
        })).Message);
        Assert.Contains(unanswered.Frames, (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach;
        });
        await unanswered.Closed.WaitAsync(Patience, Cancelled);
        await Until(() =>
        {
            return downs.Count == 2;
        });
        Assert.Equal((2, false), (downs.Count, adapter.IsLinked));

        // * its link lost as it lets a name go: its let-go fails, naming that loss
        _script.Holding = (_) =>
        {
            return false;
        };

        var cut = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        await cut.Deliver((cut.LinkOf(NameQueue), ParcelOf([2])));
        await Until(() =>
        {
            return messages.Count == 2;
        });

        var cutting = adapter.Unsubscribe(Name);

        cut.Cut();
        Assert.StartsWith("the link of ada ", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return cutting;
        })).Message, StringComparison.Ordinal);
        Assert.Equal((3, false), (downs.Count, adapter.IsLinked));
    }

    [Fact]
    public async Task Lets_a_name_go_at_its_AMQP_stop_once_a_message_not_settled_yet_is_settled_and_its_DETACH_answered_while_its_stop_waits_for_another_name_s_DETACH_spec_15_34()
    {
        string[] other = ["bead", "s", "other"];
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(2) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        await adapter.Subscribe(other).WaitAsync(Patience, Cancelled);

        var name = connection.LinkOf(NameQueue);

        _script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach detach
                && !(frame.Channel == name.Channel && detach.Handle == name.Handle);
        };
        await connection.Deliver((name, ParcelOf([1])));
        await Until(() =>
        {
            return !messages.IsEmpty;
        });

        var leaving = adapter.Unsubscribe(Name);
        var stopping = adapter.Stop();

        await Task.Delay(TimeSpan.FromMilliseconds(100), Cancelled);
        Assert.False(leaving.IsCompleted);
        Assert.True(messages.TryDequeue(out var held));
        held.Settle();
        await leaving.WaitAsync(Patience, Cancelled);
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Fails_as_stopped_ahead_of_its_stop_an_unsubscription_whose_DETACH_its_broker_answers_in_no_time_as_its_AMQP_link_stops_spec_15_34()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(1) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        var name = connection.LinkOf(NameQueue);

        _script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach detach
                && frame.Channel == name.Channel && detach.Handle == name.Handle;
        };

        var leaving = adapter.Unsubscribe(Name);

        await adapter.Stop().WaitAsync(Patience, Cancelled);
        Assert.True(leaving.IsCompleted);

        var failure = await Assert.ThrowsAsync<IOException>(() =>
        {
            return leaving;
        });

        Assert.Contains($"the link of {adapter.Id} stopped", failure.Message, StringComparison.Ordinal);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Lets_go_at_its_AMQP_stop_a_name_met_as_it_attached_its_ATTACH_and_its_DETACH_answered_while_its_stop_waits_for_another_name_s_DETACH_spec_15_34()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(NameOf("other")).WaitAsync(Patience, Cancelled);

        var other = connection.LinkOf("/queues/bead.s.other");

        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue) || IsDetachOf(frame, other);
        };

        var subscribing = adapter.Subscribe(Name);
        var attaching = await connection.Next((frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        });
        var leaving = adapter.Unsubscribe(Name);
        var stopping = adapter.Stop();

        await connection.Next((frame) =>
        {
            return IsDetachOf(frame, other);
        });
        Assert.False(leaving.IsCompleted);
        await connection.AnswerAttach(attaching);
        await leaving.WaitAsync(Patience, Cancelled);
        Assert.False(stopping.IsCompleted);
        Assert.IsType<IOException>(await FailureOf(() =>
        {
            return subscribing;
        }));
        await connection.Detach(other);
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
    }

    [Theory]
    [InlineData("a publication's credit")]
    [InlineData("another name's DETACH")]
    public async Task Fails_with_its_AMQP_stop_a_name_whose_ATTACH_is_answered_meanwhile_its_receiver_given_no_credit_spec_15_33(string awaited)
    {
        var isSending = awaited == "a publication's credit";

        _script.SenderCredit = isSending ? 0U : 170;

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(NameOf("other")).WaitAsync(Patience, Cancelled);

        var other = connection.LinkOf("/queues/bead.s.other");

        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue) || (!isSending && IsDetachOf(frame, other));
        };

        var subscribing = adapter.Subscribe(Name);
        var attaching = await connection.Next((frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        });
        var publishing = isSending ? adapter.Publish(ToPeer) : null;
        var stopping = adapter.Stop();

        if (!isSending)
        {
            await connection.Next((frame) =>
            {
                return IsDetachOf(frame, other);
            });
        }

        await connection.AnswerAttach(attaching);

        var failure = Assert.IsType<IOException>(await FailureOf(() =>
        {
            return subscribing;
        }));

        Assert.Contains("the link of ada stopped", failure.Message, StringComparison.Ordinal);
        Assert.False(stopping.IsCompleted);

        if (publishing is not null)
        {
            await CreditParcels(connection);
            Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));
        }
        else
        {
            await connection.Detach(other);
        }

        await stopping.WaitAsync(Patience, Cancelled);

        // * its every frame read: no credit went
        await connection.Closed.WaitAsync(Patience, Cancelled);
        Assert.Equal(0, connection.LinkOf(NameQueue).Credit);
    }

    [Fact]
    public async Task Sends_at_its_AMQP_stop_what_waits_on_its_credit_though_a_let_go_passes_its_own_bound_meanwhile_and_fails_in_its_own_words_spec_15_33_15_34()
    {
        _script.SenderCredit = 0;

        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var bound = TimeSpan.FromSeconds(1);
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = bound, Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        var name = connection.LinkOf(NameQueue);

        _script.Holding = (frame) =>
        {
            return IsDetachOf(frame, name);
        };

        var leaving = adapter.Unsubscribe(Name);

        await connection.Next((frame) =>
        {
            return IsDetachOf(frame, name);
        });
        await clock.Advance(bound * 0.7);

        var publishing = adapter.Publish(ToPeer);
        var stopping = adapter.Stop();

        Assert.Contains(bound, await clock.UntilArmed(bound, Patience));
        await clock.Advance(bound * 0.3);
        Assert.Equal(
            "the link of ada stopped: it let the name bead.s.interop go within no 1000 ms, its connectTimeout",
            Assert.IsType<IOException>(await FailureOf(() =>
            {
                return leaving;
            })).Message);
        Assert.False(stopping.IsCompleted);
        await CreditParcels(connection);
        Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Begins_the_deletion_of_its_inbox_asked_again_once_the_END_of_its_management_s_last_session_came_under_a_channel_max_with_no_channel_beside_spec_15_34()
    {
        _script.ChannelMax = 4;

        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(5) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpEnd;
        };

        var first = adapter.Unsubscribe(Inbox);
        var (_, deleting) = await connection.NextRequest(2);

        await connection.Next((frame) =>
        {
            return frame.Performative is AmqpEnd && frame.Channel == deleting.Channel;
        });

        var asked = connection.Mark;
        var second = adapter.Unsubscribe(Inbox);

        // * no session begun for it, and no refusal of its library's, while that END is held
        await Task.Delay(100, Cancelled);
        Assert.False(second.IsCompleted);
        Assert.DoesNotContain(connection.Frames.Skip(asked), (frame) =>
        {
            return frame.Performative is Begin;
        });
        _script.Holding = (_) =>
        {
            return false;
        };
        await connection.AnswerEnd(deleting.Channel);
        await Task.WhenAll(first, second).WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Fails_at_its_own_bound_an_inbox_let_go_ahead_of_its_AMQP_stop_which_settles_within_its_own_spec_15_33_15_34()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var bound = TimeSpan.FromSeconds(1);
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = bound, Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));

        // * a broker that answers nothing more
        _script.Holding = (_) =>
        {
            return true;
        };

        // its management's session held too, so that its deletion waits from its first frame on
        var leaving = adapter.Unsubscribe(Inbox);

        Assert.Contains(bound, await clock.UntilArmed(bound, Patience));
        await clock.Advance(bound / 2);

        var stopping = adapter.Stop();

        Assert.Contains(bound, await clock.UntilArmed(bound, Patience));

        // * at its own bound, no END of its management's waited for past it
        await clock.Advance(bound / 2);
        Assert.Equal(
            "the broker of ada answered the deletion of bead.i.ada within no 1000 ms, its connectTimeout",
            Assert.IsType<TimeoutException>(await FailureOf(() =>
            {
                return leaving;
            })).Message);
        Assert.False(stopping.IsCompleted);
        await clock.Advance(bound / 2);
        await stopping.WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Counts_what_its_next_link_hands_on_though_the_caller_of_a_let_go_past_its_bound_stops_and_links_it_anew_as_that_fails_spec_15_24()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(300) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, _) = HeardOf(adapter);
        using var release = new ManualResetEventSlim();
        var failed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        await LinkUp((adapter, _script));
        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach;
        };

        // * what follows its let-go, run as that settles and holding its thread
        var following = adapter.Unsubscribe(Name).ContinueWith(
            (left) =>
            {
                LateFailures.Observe(left);
                failed.SetResult();
                release.Wait(Patience);
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        await failed.Task.WaitAsync(Patience, Cancelled);
        await adapter.Stop().WaitAsync(Patience, Cancelled);
        _script.Holding = (_) =>
        {
            return false;
        };

        var next = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        await next.Deliver((next.LinkOf(NameQueue), ParcelOf([1])));
        await Until(() =>
        {
            return !messages.IsEmpty;
        });
        Assert.Equal(1, adapter.Unsettled);
        release.Set();
        await following.WaitAsync(Patience, Cancelled);

        // * the former link's end, told behind that caller, counts nothing of this one
        await Task.Delay(100, Cancelled);
        Assert.Equal(1, adapter.Unsettled);
        Assert.True(messages.TryDequeue(out var held));
        held.Settle();
        Assert.Equal(0, adapter.Unsettled);
    }

    [Fact]
    public async Task Settles_its_AMQP_stop_though_the_caller_of_a_let_go_waits_for_that_stop_as_its_let_go_fails_spec_15_33()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(1) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));
        var stopping = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);

        await adapter.Subscribe(NameOf("other")).WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue) || frame.Performative is global::Amqp.Framing.Detach or AmqpEnd or AmqpClose;
        };
        LateFailures.Observe(adapter.Subscribe(Name));

        var attaching = await connection.Next((frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        });

        // ! each asked off the test's context, whose turns would keep that let-go off the stop's own thread: a
        // caller that holds the thread its let-go settles on
        var leaving = await Task.Run(() =>
        {
            return Task.FromResult(adapter.Unsubscribe(Name));
        }, Cancelled);
        var waited = leaving.ContinueWith(
            (left) =>
            {
                LateFailures.Observe(left);

                return Task.WaitAny([stopping.Task.Unwrap()], Patience) == 0;
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        await Task.Run(() =>
        {
            stopping.SetResult(adapter.Stop());
        }, Cancelled);

        // * its name attached well behind that stop's call, so that the stop's bound passes ahead of the let-go's
        await Task.Delay(200, Cancelled);
        await connection.AnswerAttach(attaching);
        Assert.True(await waited.WaitAsync(Patience * 2, Cancelled), "its stop never settled while its let-go's caller waited for it");
    }

    // what follows a call as it settles, on the thread it settles on: a wait for another, held there. Gives whether
    // that other settled meanwhile
    private static Task<bool> WaitedBy(Task call, Func<Task> awaited)
    {
        return call.ContinueWith(
            (done) =>
            {
                LateFailures.Observe(done);

                return Task.WaitAny([awaited()], Patience) == 0;
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
    }

    private static bool IsSenderAttach(ScriptedFrame frame)
    {
        return frame.Performative is Attach { Role: false };
    }

    [Theory]
    [InlineData("a publication's credit")]
    [InlineData("a publication's session")]
    [InlineData("a start")]
    public async Task Settles_its_AMQP_stop_though_the_caller_of_a_publication_or_a_start_it_fails_waits_for_it_spec_15_33(string call)
    {
        var isStarting = call == "a start";
        var isSession = call == "a publication's session";

        var asked = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        _script.SenderCredit = call == "a publication's credit" ? 0U : 170;

        // * a start whose provider never gives its password
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                ConnectTimeout = TimeSpan.FromSeconds(1),
                Password = isStarting ? null : options.Password,
                PasswordProvider = isStarting
                    ? (_) =>
                    {
                        asked.TrySetResult();

                        return new ValueTask<string>(new TaskCompletionSource<string>().Task);
                    }
                : null,
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var stopping = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);
        ScriptedConnection? connection = null;

        if (!isStarting)
        {
            connection = await LinkUp((adapter, _script));
        }

        if (isSession && connection is not null)
        {
            // * its session to inboxes ended by its broker: the publication's is another, never answered
            var parcels = connection.Links.First((link) =>
            {
                return link.Name.StartsWith("parcels", StringComparison.Ordinal);
            });

            await connection.End(parcels.Channel);
            await connection.Next((frame) =>
            {
                return frame.Performative is AmqpEnd && frame.Channel == parcels.Channel;
            });
        }

        _script.Holding = (frame) =>
        {
            return IsSenderAttach(frame) || frame.Performative is AmqpEnd or AmqpClose;
        };

        var mark = connection?.Mark ?? 0;

        // ! each asked off the test's context, whose turns would keep that call off the stop's own thread
        var waited = await Task.Run(() =>
        {
            return Task.FromResult(WaitedBy(isStarting ? adapter.Start() : adapter.Publish(ToPeer), () =>
            {
                return stopping.Task.Unwrap();
            }));
        }, Cancelled);

        if (isStarting)
        {
            await asked.Task.WaitAsync(Patience, Cancelled);
        }

        if (isSession && connection is not null)
        {
            await connection.Next(IsSenderAttach, from: mark);
        }

        await Task.Run(() =>
        {
            stopping.SetResult(adapter.Stop());
        }, Cancelled);
        Assert.True(await waited.WaitAsync(Patience * 2, Cancelled), "its stop never settled while its caller waited for it");
    }

    [Fact]
    public async Task Fails_each_publication_of_a_lost_AMQP_link_though_the_caller_of_one_waits_for_the_other_spec_15_24()
    {
        _script.SenderCredit = 0;

        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(500) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach or AmqpClose;
        };

        var publishing = await Task.Run(() =>
        {
            return Task.FromResult<Task[]>([adapter.Publish(ToPeer), adapter.Publish(ToPeer), adapter.Publish(ToPeer)]);
        }, Cancelled);
        var waited = publishing.Select((own) =>
        {
            return WaitedBy(own, () =>
            {
                return Task.WhenAll(publishing);
            });
        }).ToList();

        // * lost by a let-go past its bound
        LateFailures.Observe(adapter.Unsubscribe(Name));
        Assert.All(await Task.WhenAll(waited).WaitAsync(Patience * 4, Cancelled), Assert.True);
    }

    [Fact]
    public async Task Settles_its_AMQP_stop_behind_the_start_the_subscription_or_the_publication_it_fails_spec_15_33()
    {
        for (var run = 0; run < 24; run++)
        {
            await using var script = AmqpScript.Start();
            var call = (run % 3) switch
            {
                0 => "start",
                1 => "subscription",
                _ => "publication",
            };
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, ConnectTimeout = TimeSpan.FromMilliseconds(200) });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            List<Task> failing = [];

            script.SenderCredit = 0;

            if (call == "start")
            {
                script.Holding = IsSenderAttach;
                failing.Add(adapter.Start());
                await (await script.Connection()).Next(IsSenderAttach);
            }
            else
            {
                var connection = await LinkUp((adapter, script));

                script.Holding = (frame) =>
                {
                    return IsAttachOf(frame, NameQueue);
                };
                failing.Add(call == "publication" ? adapter.Publish(ToPeer) : adapter.Subscribe(Name));

                if (call == "subscription")
                {
                    await connection.Next((frame) =>
                    {
                        return IsAttachOf(frame, NameQueue);
                    });

                    // * and one that waits for it
                    failing.Add(adapter.Subscribe(Name));
                }
            }

            var isFailed = await Task.Run(async () =>
            {
                await adapter.Stop();

                return failing.TrueForAll((each) =>
                {
                    return each.IsCompleted;
                });
            }, Cancelled).WaitAsync(Patience, Cancelled);

            failing.ForEach(LateFailures.Observe);
            Assert.True(isFailed, $"its stop settled ahead of the {call} it fails");
        }
    }

    [Fact]
    public async Task Tells_its_AMQP_link_lost_though_the_caller_of_a_let_go_past_its_bound_waits_for_another_spec_15_34()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(500) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);

        await LinkUp((adapter, _script));
        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        await adapter.Subscribe(NameOf("other")).WaitAsync(Patience, Cancelled);
        _script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach;
        };

        var first = adapter.Unsubscribe(Name);

        // * the other's bound passes behind this one's
        await Task.Delay(100, Cancelled);

        var second = adapter.Unsubscribe(NameOf("other"));

        Assert.True(await WaitedBy(first, () =>
        {
            return second;
        }).WaitAsync(Patience * 2, Cancelled), "its link was never told lost while that caller waited for the other let-go");
        Assert.Contains("the link of ada was lost", (await FailureOf(() =>
        {
            return second;
        })).Message, StringComparison.Ordinal);
        Assert.Single(downs);
    }

    [Theory]
    [InlineData("a publication's credit")]
    [InlineData("another name's DETACH")]
    public async Task Holds_a_name_given_its_credit_ahead_of_its_AMQP_stop_and_detaches_it_spec_15_33(string awaited)
    {
        var isSending = awaited == "a publication's credit";

        _script.SenderCredit = isSending ? 0U : 170;

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var credited = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(NameOf("other")).WaitAsync(Patience, Cancelled);

        var other = connection.LinkOf("/queues/bead.s.other");

        adapter.NameCredited = async (_) =>
        {
            credited.TrySetResult();
            await release.Task;
        };
        _script.Holding = (frame) =>
        {
            return !isSending && IsDetachOf(frame, other);
        };

        // * its credit gone, and its subscription not settled yet as that stop is asked
        var subscribing = adapter.Subscribe(Name);

        await credited.Task.WaitAsync(Patience, Cancelled);

        var publishing = isSending ? adapter.Publish(ToPeer) : null;
        var stopping = adapter.Stop();

        if (!isSending)
        {
            await connection.Next((frame) =>
            {
                return IsDetachOf(frame, other);
            });
        }

        release.SetResult();
        await subscribing.WaitAsync(Patience, Cancelled);
        Assert.False(stopping.IsCompleted);

        if (publishing is not null)
        {
            await CreditParcels(connection);
            Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));
        }
        else
        {
            await connection.Detach(other);
        }

        await stopping.WaitAsync(Patience, Cancelled);
        await connection.Closed.WaitAsync(Patience, Cancelled);
        Assert.True(connection.LinkOf(NameQueue).IsDetached);
    }

    [Fact]
    public async Task Settles_its_AMQP_stop_within_its_own_bound_though_the_caller_of_a_let_go_it_fails_waits_for_it_spec_15_33()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var bound = TimeSpan.FromSeconds(1);
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = bound, Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));
        var stopping = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        var name = connection.LinkOf(NameQueue);

        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpClose || IsDetachOf(frame, name);
        };

        var waited = WaitedBy(adapter.Unsubscribe(Name), () =>
        {
            return stopping.Task.Unwrap();
        });

        await connection.Next((frame) =>
        {
            return IsDetachOf(frame, name);
        });
        stopping.SetResult(adapter.Stop());

        // * its CLOSE answered only once 0.6 of its bound passed
        await connection.Next((frame) =>
        {
            return frame.Performative is AmqpClose;
        });
        await clock.Advance(bound * 0.6);
        await connection.Close();

        // * a tenth of a second behind that let-go's failure, and no more
        Assert.Contains(bound * 0.1, await clock.UntilArmed(bound * 0.1, Patience));
        await clock.Advance(bound * 0.1);
        Assert.True(await waited.WaitAsync(Patience * 2, Cancelled), "its stop outlived its bound while its let-go's caller waited for it");
    }

    [Fact]
    public async Task Settles_its_AMQP_stop_behind_the_caller_of_a_let_go_that_failed_at_its_own_bound_spec_15_34()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var bound = TimeSpan.FromSeconds(1);
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = bound, Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var release = new ManualResetEventSlim();
        var failed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        var name = connection.LinkOf(NameQueue);

        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpClose || IsDetachOf(frame, name);
        };

        // * what follows its let-go, still running as that stop's CLOSE is answered
        var following = adapter.Unsubscribe(Name).ContinueWith(
            (left) =>
            {
                LateFailures.Observe(left);
                failed.SetResult();
                release.Wait(Patience * 2);
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        await connection.Next((frame) =>
        {
            return IsDetachOf(frame, name);
        });
        await clock.Advance(bound / 2);

        var stopping = adapter.Stop();

        await connection.Next((frame) =>
        {
            return frame.Performative is AmqpClose;
        });
        await clock.Advance(bound / 2);
        await failed.Task.WaitAsync(Patience, Cancelled);
        await connection.Close();

        try
        {
            Assert.Contains(bound / 10, await clock.UntilArmed(bound / 10, Patience));
            Assert.False(stopping.IsCompleted);
        }
        finally
        {
            release.Set();
        }

        await following.WaitAsync(Patience, Cancelled);
        await stopping.WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Lets_go_at_its_AMQP_stop_a_name_met_as_it_attached_once_its_subscription_passes_its_own_bound_spec_15_34()
    {
        _script.SenderCredit = 0;

        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var bound = TimeSpan.FromSeconds(1);
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = bound, Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        };

        var subscribing = adapter.Subscribe(Name);

        await connection.Next((frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        });

        var leaving = adapter.Unsubscribe(Name);

        await clock.Advance(bound / 2);

        var publishing = adapter.Publish(ToPeer);
        var stopping = adapter.Stop();

        Assert.Contains(bound, await clock.UntilArmed(bound, Patience));
        await clock.Advance(bound / 2);
        await leaving.WaitAsync(Patience, Cancelled);
        Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return subscribing;
        })).Message);
        Assert.False(stopping.IsCompleted);
        await CreditParcels(connection);
        Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));
        await stopping.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
    }

    [Fact]
    public async Task Settles_an_AMQP_stop_asked_as_its_link_is_lost_behind_the_let_go_that_loss_fails_spec_15_34()
    {
        for (var run = 0; run < 8; run++)
        {
            await using var script = AmqpScript.Start();
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri });
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var connection = await LinkUp((adapter, script));
            var stopped = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

            await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
            script.Holding = (frame) =>
            {
                return frame.Performative is global::Amqp.Framing.Detach;
            };

            var leaving = adapter.Unsubscribe(Name);

            await connection.Next((frame) =>
            {
                return frame.Performative is global::Amqp.Framing.Detach;
            });
            adapter.Down += (_) =>
            {
                LateFailures.Observe(Task.Run(async () =>
                {
                    await adapter.Stop();
                    stopped.SetResult(leaving.IsCompleted);
                }));
            };
            connection.Cut();
            Assert.True(await stopped.Task.WaitAsync(Patience, Cancelled), "its stop settled ahead of the let-go");
            LateFailures.Observe(leaving);
        }
    }

    [Fact]
    public async Task Asks_its_broker_each_of_the_deletions_of_its_inbox_asked_at_once_under_a_channel_max_with_no_channel_beside_spec_15_34()
    {
        var management = _script.Management;

        _script.ChannelMax = 4;
        _script.Management = (request) =>
        {
            return request.Method == "DELETE" ? ("409", "held") : management(request);
        };

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);

        await LinkUp((adapter, _script));
        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        for (var round = 0; round < 100; round++)
        {
            // * each refused by its broker, its inbox held still
            foreach (var failure in await Task.WhenAll(Enumerable.Range(0, 4).Select((_) =>
            {
                return FailureOf(() =>
                {
                    return adapter.Unsubscribe(Inbox);
                });
            })))
            {
                Assert.Contains("409, held", failure.Message, StringComparison.Ordinal);
            }
        }

        await adapter.Stop().WaitAsync(Patience, Cancelled);
    }

    [Fact]
    public async Task Begins_a_name_s_session_on_the_channel_another_gave_back_while_its_inbox_is_let_go_spec_15_34()
    {
        _script.ChannelMax = 4;

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));
        var (held, asked) = (Name, NameOf("other"));

        await adapter.Subscribe(held).WaitAsync(Patience, Cancelled);

        // * its management's session under way: every channel taken
        _script.Holding = (frame) =>
        {
            return IsRequestOf(frame, "DELETE");
        };

        var deleting = adapter.Unsubscribe(Inbox);
        var (_, deletion) = await connection.NextRequest(2);

        for (var run = 0; run < 200; run++)
        {
            var leaving = adapter.Unsubscribe(held);

            await adapter.Subscribe(asked).WaitAsync(Patience, Cancelled);
            await leaving.WaitAsync(Patience, Cancelled);
            (held, asked) = (asked, held);
        }

        await connection.Answer(deletion, ("200", null));
        await deleting.WaitAsync(Patience, Cancelled);
    }

    [Theory]
    [InlineData("granted")]
    [InlineData("refused")]
    public async Task Settles_its_AMQP_stop_at_once_though_the_caller_of_a_let_go_already_settled_waits_for_it_spec_15_33(string answer)
    {
        var isRefused = answer == "refused";

        // * on a clock that stands still, so that no bound can let it through
        var adapter = AdapterOf((options) =>
        {
            return options with { Platform = new SteppingClock(DateTimeOffset.UnixEpoch) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);

        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        var name = connection.LinkOf(NameQueue);
        var held = 0;

        // * that let-go's answer alone, never its stop's own
        _script.Holding = (frame) =>
        {
            return (IsDetachOf(frame, name) || IsRequestOf(frame, "DELETE")) && Interlocked.Increment(ref held) == 1;
        };

        // ! what follows that let-go registered before it settles, or it would run on this test's own thread
        var waited = WaitedBy(adapter.Unsubscribe(isRefused ? Inbox : Name), adapter.Stop);

        if (isRefused)
        {
            await connection.Answer((await connection.NextRequest(2)).Transfer, ("409", "held"));
        }
        else
        {
            await connection.Next((frame) =>
            {
                return IsDetachOf(frame, name);
            });
            await connection.Detach(name);
        }

        Assert.True(await waited.WaitAsync(Patience * 2, Cancelled), "its stop waited for the caller of a let-go settled before it");
    }

    [Fact]
    public async Task Settles_an_AMQP_stop_asked_again_as_one_fails_a_let_go_with_that_one_its_start_refused_meanwhile_spec_15_33()
    {
        // * on a clock that stands still: what follows that let-go alone holds the stop
        var adapter = AdapterOf((options) =>
        {
            return options with { Platform = new SteppingClock(DateTimeOffset.UnixEpoch) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var release = new ManualResetEventSlim();
        var failed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        var name = connection.LinkOf(NameQueue);

        // * its DETACH never answered, and its session ended by its stop alone
        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpClose || IsDetachOf(frame, name);
        };

        var following = adapter.Unsubscribe(Name).ContinueWith(
            (left) =>
            {
                LateFailures.Observe(left);
                failed.SetResult();
                release.Wait(Patience * 2);
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        await connection.Next((frame) =>
        {
            return IsDetachOf(frame, name);
        });

        var first = adapter.Stop();

        // * the broker ends the connection of its own, that DETACH unanswered
        connection.Cut();
        await failed.Task.WaitAsync(Patience, Cancelled);

        try
        {
            // * past the end of its link, which its let-go's failure is behind
            await Task.Delay(100, Cancelled);

            var second = adapter.Stop();

            Assert.IsType<InvalidOperationException>(await FailureOf(() =>
            {
                return adapter.Start();
            }));
            await Task.Delay(100, Cancelled);
            Assert.False(first.IsCompleted);
            Assert.False(second.IsCompleted);
            release.Set();
            await Task.WhenAll(first, second, following).WaitAsync(Patience, Cancelled);
        }
        finally
        {
            release.Set();
        }
    }

    [Fact]
    public async Task Fails_the_let_go_of_its_inbox_its_broker_never_answered_though_a_name_s_loses_its_AMQP_link_meanwhile_spec_15_34()
    {
        // * the two bounds pass together, on the real clock, and either ends first: six at once, eight times, play both
        for (var wave = 0; wave < 8; wave += 1)
        {
            var failures = await Task.WhenAll(Enumerable.Range(0, 6).Select(async (_) =>
            {
                await using var script = AmqpScript.Start();
                var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = script.Uri, ConnectTimeout = TimeSpan.FromMilliseconds(400) });
                await using var adapterEnd = AdapterEnd.Of(adapter);

                await LinkUp((adapter, script));
                await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
                script.Holding = (frame) =>
                {
                    return frame.Performative is global::Amqp.Framing.Detach || IsRequestOf(frame, "DELETE");
                };

                var inbox = adapter.Unsubscribe(Inbox);

                LateFailures.Observe(adapter.Unsubscribe(Name));

                return await FailureOf(() =>
                {
                    return inbox;
                });
            }));

            Assert.All(failures, (failure) =>
            {
                Assert.True(failure is TimeoutException or IOException, $"{failure}");
            });
        }
    }

    [Fact]
    public async Task Holds_a_name_whose_subscription_is_given_up_once_its_receiver_has_its_credit_and_detaches_it_as_it_is_let_go_spec_15_34()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, _) = HeardOf(adapter);
        using var giving = new CancellationTokenSource();
        var connection = await LinkUp((adapter, _script));

        adapter.NameCredited = (_) =>
        {
            return giving.CancelAsync();
        };
        await adapter.Subscribe(Name, new BrokerSubscription { CancellationToken = giving.Token }).WaitAsync(Patience, Cancelled);

        var name = connection.LinkOf(NameQueue);

        await connection.Deliver((name, ParcelOf([1])));
        await Until(() =>
        {
            return !messages.IsEmpty;
        });
        Assert.True(messages.TryDequeue(out var held));
        held.Settle();
        await adapter.Unsubscribe(Name).WaitAsync(Patience, Cancelled);
        Assert.True(name.IsDetached);
    }

    [Fact]
    public async Task Keeps_its_AMQP_link_as_its_broker_refuses_one_deletion_of_its_inbox_and_grants_the_other_spec_15_34()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        _script.Holding = (frame) =>
        {
            return IsRequestOf(frame, "DELETE");
        };

        var first = adapter.Unsubscribe(Inbox);
        var (_, refused) = await connection.NextRequest(2);
        var second = adapter.Unsubscribe(Inbox);

        await connection.Answer(refused, ("409", "held"));
        Assert.Contains("409, held", (await FailureOf(() =>
        {
            return first;
        })).Message, StringComparison.Ordinal);

        // * the receiver of a queue deleted is detached ahead of its deletion's answer, as RabbitMQ does
        var (_, granted) = await connection.NextRequest(3);

        await connection.Detach(connection.LinkOf(InboxQueue), new Error("amqp:resource-deleted"));
        await connection.Next((frame) =>
        {
            return frame.Performative is AmqpEnd && frame.Channel == connection.LinkOf(InboxQueue).Channel;
        });
        await connection.Answer(granted, ("200", null));
        await second.WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
        Assert.True(adapter.IsLinked);
    }

    [Theory]
    [InlineData("a context", "nothing")]
    [InlineData("a context", "a publication")]
    [InlineData("a context", "a publication on the next session")]
    [InlineData("a scheduler", "nothing")]
    [InlineData("a scheduler", "a publication")]
    [InlineData("a scheduler", "a publication on the next session")]
    public async Task Settles_its_AMQP_stop_though_what_it_and_a_publication_were_asked_under_runs_nothing_spec_15_33(string under, string beside)
    {
        _script.SenderCredit = 0;

        // * on a clock that stands still, so that no bound can let it through
        var adapter = AdapterOf((options) =>
        {
            return options with { Platform = new SteppingClock(DateTimeOffset.UnixEpoch) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var continuations = new HeldContinuations();
        using var release = new ManualResetEventSlim();
        var asked = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);
        var connection = await LinkUp((adapter, _script));
        var isPublishing = beside != "nothing";
        var parcels = connection.Links.First(IsParcels);

        static bool IsParcels(ScriptedLink link)
        {
            return link.Name.StartsWith("parcels", StringComparison.Ordinal);
        }

        if (beside == "a publication on the next session")
        {
            // * its broker ends the session its publications went on: the next one is begun for this one
            await connection.End(parcels.Channel);
            await connection.Next((frame) =>
            {
                return frame.Performative is AmqpEnd && frame.Channel == parcels.Channel;
            });
        }

        Task Ask()
        {
            return Task.WhenAll(isPublishing ? adapter.Publish(ToPeer) : Task.CompletedTask, adapter.Stop());
        }

        if (under == "a context")
        {
            asked.SetResult(continuations.Begin(Ask));
        }
        else
        {
            // * a scheduler that runs one task at a time, this one holding its turn
            LateFailures.Observe(Task.Factory.StartNew(
                () =>
                {
                    asked.SetResult(Ask());
                    release.Wait(Patience * 2);
                },
                CancellationToken.None,
                TaskCreationOptions.None,
                new ConcurrentExclusiveSchedulerPair().ExclusiveScheduler));
        }

        var settling = await asked.Task;

        try
        {
            if (isPublishing)
            {
                await Until(() =>
                {
                    return beside == "a publication" || connection.Links.Any((link) =>
                    {
                        return link != parcels && IsParcels(link);
                    });
                });
                await connection.Credit((connection.Links.Last(IsParcels), 1));
            }

            await settling.WaitAsync(Patience, Cancelled);
        }
        finally
        {
            release.Set();
            await continuations.Until(settling);
        }
    }

    [Fact]
    public async Task Writes_nothing_behind_its_CLOSE_though_the_deletion_of_its_inbox_at_its_AMQP_stop_is_never_answered_spec_15_33()
    {
        _script.SenderCredit = 0;

        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var bound = TimeSpan.FromSeconds(1);
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = bound, Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));
        var publishing = adapter.Publish(ToPeer);

        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpClose || IsRequestOf(frame, "DELETE");
        };

        var stopping = adapter.Stop();

        // * what it was handed takes half its bound, so that this one passes ahead of the deletion's own
        Assert.Contains(bound, await clock.UntilArmed(bound, Patience));
        await clock.Advance(bound / 2);
        await CreditParcels(connection);
        await publishing.WaitAsync(Patience, Cancelled);

        var (_, deletion) = await connection.NextRequest(2);

        await clock.Advance(bound / 2);
        await connection.Next((frame) =>
        {
            return frame.Performative is AmqpClose;
        });

        // * its CLOSE held: what it could still write would come within this wait
        await Task.Delay(100, Cancelled);
        Assert.IsType<AmqpClose>(connection.Frames[^1].Performative);
        Assert.Contains(connection.Frames, (frame) =>
        {
            return frame.Performative is AmqpEnd && frame.Channel == deletion.Channel;
        });
        await connection.Close();
        await stopping.WaitAsync(Patience, Cancelled);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Writes_nothing_behind_its_CLOSE_though_a_DETACH_its_AMQP_stop_left_unanswered_is_answered_there_spec_15_33(bool isAsked)
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, _) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        var name = connection.LinkOf(NameQueue);

        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpClose || IsDetachOf(frame, name);
        };

        // * a name whose DETACH its adapter asked, or one its broker detaches of its own, a message not settled yet
        if (!isAsked)
        {
            await connection.Deliver((name, ParcelOf([1])));
            await Until(() =>
            {
                return !messages.IsEmpty;
            });
        }

        var leaving = adapter.Unsubscribe(Name);
        var stopping = adapter.Stop();

        await connection.Next((frame) =>
        {
            return frame.Performative is AmqpClose;
        });
        await connection.Detach(name);
        await connection.Send(0, new AmqpClose());
        await stopping.WaitAsync(Patience, Cancelled);
        await connection.Closed.WaitAsync(Patience, Cancelled);
        Assert.True(leaving.IsCompleted);
        LateFailures.Observe(leaving);
        Assert.IsType<AmqpClose>(connection.Frames[^1].Performative);
    }

    [Fact]
    public async Task Tells_the_down_of_a_lost_AMQP_link_ahead_of_a_stop_asked_meanwhile_though_a_listener_outlasts_its_bound_spec_15_24_15_33()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var bound = TimeSpan.FromSeconds(1);
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = bound, Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        using var release = new ManualResetEventSlim();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);
        await adapter.Subscribe(NameOf("other")).WaitAsync(Patience, Cancelled);
        adapter.Message += (_) =>
        {
            entered.SetResult();
            release.Wait(Patience * 2);
        };
        _script.Holding = (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach;
        };

        // * lost by another name's let-go past its bound, its reader held in the listener
        LateFailures.Observe(adapter.Unsubscribe(NameOf("other")));
        await connection.Next((frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach;
        });
        await connection.Deliver((connection.LinkOf(NameQueue), ParcelOf([1])));
        await entered.Task.WaitAsync(Patience, Cancelled);
        await clock.Advance(bound);
        await Until(() =>
        {
            return !adapter.IsLinked;
        });

        // * the clock still: neither that listener's bound nor its stop's passes
        try
        {
            await adapter.Stop().WaitAsync(Patience, Cancelled);
            Assert.Single(downs);
        }
        finally
        {
            release.Set();
        }
    }

    [Fact]
    public async Task Waits_subscribing_a_name_under_way_for_its_ATTACH_to_name_its_source_and_fails_a_subscription_an_unsubscription_met_once_it_attached_given_no_credit_and_never_held_spec_15_34()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var held = new ConcurrentQueue<string>();

        int AttachesFrom(int mark)
        {
            return connection.Frames.Skip(mark).Count((frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            });
        }

        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        };

        // * subscribed twice under way: one ATTACH, and neither held before its broker answered it
        var mark = connection.Mark;
        var subscribing = Enumerable.Range(1, 2).Select(async (index) =>
        {
            await adapter.Subscribe(Name);
            held.Enqueue(string.Create(CultureInfo.InvariantCulture, $"subscribed {index}"));
        }).ToList();
        var attaching = await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);

        await Task.Delay(100, Cancelled);
        Assert.Equal((0, 1), (held.Count, AttachesFrom(mark)));
        await connection.AnswerAttach(attaching);
        await Task.WhenAll(subscribing).WaitAsync(Patience, Cancelled);
        Assert.Equal((2, 1), (held.Count, AttachesFrom(mark)));
        await adapter.Unsubscribe(Name).WaitAsync(Patience, Cancelled);

        // * an unsubscription meets one under way: it fails once attached, given no credit, so that
        // its broker sends it nothing before its DETACH, and is never held
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue) || frame.Performative is global::Amqp.Framing.Detach;
        };
        mark = connection.Mark;

        var subscribed = adapter.Subscribe(Name);
        var met = await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);
        var unsubscribing = adapter.Unsubscribe(Name);

        await Task.Delay(100, Cancelled);
        Assert.False(unsubscribing.IsCompleted);
        await connection.AnswerAttach(met);
        Assert.Contains("let go as it attached", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return subscribed.WaitAsync(Patience, Cancelled);
        })).Message, StringComparison.Ordinal);

        var metLink = connection.LinkOf(NameQueue);
        var detaching = await connection.Next(
            (frame) =>
            {
                return frame.Performative is global::Amqp.Framing.Detach detach && frame.Channel == metLink.Channel && detach.Handle == metLink.Handle;
            },
            from: mark);

        await Task.Delay(100, Cancelled);
        Assert.DoesNotContain(connection.Frames.Skip(mark), (frame) =>
        {
            return frame.Channel == metLink.Channel && frame.Performative is Flow { HasHandle: true };
        });
        Assert.Equal((false, 0, 0L), (unsubscribing.IsCompleted, messages.Count, metLink.Credit));
        await connection.Send(detaching.Channel, new global::Amqp.Framing.Detach { Handle = metLink.Handle, Closed = true });
        await unsubscribing.WaitAsync(Patience, Cancelled);
        Assert.Empty(messages);

        // * one asked once an unsubscription met the one under way subscribes anew, once that is let go
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        };
        mark = connection.Mark;

        var letGoFirst = adapter.Subscribe(Name);
        var first = await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);
        var leaving = adapter.Unsubscribe(Name);
        var subscribedAnew = adapter.Subscribe(Name);

        mark = connection.Mark;
        await connection.AnswerAttach(first);
        await Assert.ThrowsAsync<IOException>(() =>
        {
            return letGoFirst.WaitAsync(Patience, Cancelled);
        });
        await leaving.WaitAsync(Patience, Cancelled);
        await connection.AnswerAttach(await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark));
        await subscribedAnew.WaitAsync(Patience, Cancelled);
        Assert.False(connection.LinkOf(NameQueue).IsDetached);
        await adapter.Unsubscribe(Name).WaitAsync(Patience, Cancelled);

        // a subscription refused: one that met it fails with it, an unsubscription that met it holds
        // nothing to let go, and one asked after that subscribes anew, refused in its turn
        mark = connection.Mark;

        var refused = new[] { adapter.Subscribe(Name), adapter.Subscribe(Name) };
        var letGo = adapter.Unsubscribe(Name);
        var refusedAnew = adapter.Subscribe(Name);
        var refusing = await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);

        mark = connection.Mark;
        await connection.AnswerAttach(refusing, new Error(new Symbol("amqp:not-found")));
        await connection.AnswerAttach(await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark), new Error(new Symbol("amqp:not-found")));

        foreach (var outcome in refused.Append(refusedAnew))
        {
            Assert.Contains("amqp:not-found", (await FailureOf(() =>
            {
                return outcome;
            })).Message, StringComparison.Ordinal);
        }

        await letGo.WaitAsync(Patience, Cancelled);

        // * one given up, which another met: that other subscribes anew, and is held
        using var given = new CancellationTokenSource();

        mark = connection.Mark;

        var givenUp = adapter.Subscribe(Name, new BrokerSubscription { CancellationToken = given.Token });
        var second = adapter.Subscribe(Name);

        await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);
        mark = connection.Mark;
        await given.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return givenUp;
        });

        var anew = await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);

        await connection.AnswerAttach(anew);
        await second.WaitAsync(Patience, Cancelled);
        Assert.Equal((0, true), (downs.Count, adapter.IsLinked));
        _script.Holding = (_) =>
        {
            return false;
        };
        await adapter.Stop();
    }

    [Fact]
    public async Task Fails_the_let_go_of_a_name_whose_subscription_is_under_way_once_its_link_is_lost()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        // * its ATTACH withheld: the subscription under way as it is let go
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        };

        var mark = connection.Mark;
        var subscribing = adapter.Subscribe(Name);

        await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);

        var unsubscribing = adapter.Unsubscribe(Name);

        // * its link lost before that ATTACH is answered: the let-go fails with it, as the
        // subscription does, and its loss is told once
        connection.Cut();
        Assert.StartsWith("the link of ada ", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return unsubscribing.WaitAsync(Patience, Cancelled);
        })).Message, StringComparison.Ordinal);
        Assert.StartsWith("the link of ada ", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return subscribing.WaitAsync(Patience, Cancelled);
        })).Message, StringComparison.Ordinal);
        Assert.Equal((1, false), (downs.Count, adapter.IsLinked));
    }

    [Fact]
    public async Task Hands_on_and_credits_what_comes_to_its_inbox_while_its_deletion_is_under_way_and_keeps_its_inbox_where_its_deletion_is_refused_or_not_answered_within_connectTimeout_spec_15_34_15_37()
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(300), LinkCredit = 2 };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var inbox = connection.LinkOf(InboxQueue);

        _script.Holding = (frame) =>
        {
            return IsRequestOf(frame, "DELETE");
        };

        // * a parcel during its deletion: handed on, and its credit given back as it is settled
        var deleting = adapter.Unsubscribe(Inbox);
        var (_, transfer) = await connection.NextRequest(2);

        await connection.Deliver((inbox, ParcelOf([1])));
        await Until(() =>
        {
            return !messages.IsEmpty;
        });
        Assert.True(messages.TryDequeue(out var during));
        during.Settle();
        await Until(() =>
        {
            return inbox.Credit == 2;
        });
        Assert.Equal(2L, inbox.Credit);

        // its deletion refused: its inbox still held, handing on and crediting
        await connection.Answer(transfer, ("500", null));
        Assert.Equal("its broker refused to delete the inbox bead.i.ada of ada: 500", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return deleting;
        })).Message);
        await connection.Deliver((inbox, ParcelOf([2])));
        await Until(() =>
        {
            return !messages.IsEmpty;
        });
        Assert.Equal((0, true), (downs.Count, adapter.IsLinked));

        // * its deletion not answered within connectTimeout: refused, naming it, its inbox still held
        Assert.Equal("the broker of ada answered the deletion of bead.i.ada within no 300 ms, its connectTimeout", (await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return adapter.Unsubscribe(Inbox);
        })).Message);
        await connection.Deliver((inbox, ParcelOf([3])));
        await Until(() =>
        {
            return messages.Count == 2;
        });
        Assert.Equal((2, 0, true), (messages.Count, downs.Count, adapter.IsLinked));

        // its end then its link lost
        await connection.Detach(inbox, new Error(new Symbol("amqp:resource-deleted")));
        await Until(() =>
        {
            return !downs.IsEmpty;
        });
        Assert.Equal((1, false), (downs.Count, adapter.IsLinked));
    }

    [Fact]
    public async Task Publishes_each_parcel_as_one_message_of_format_0_to_the_anonymous_terminus_unsettled_its_to_the_topic_s_exchange_address_a_life_its_header_s_ttl_in_milliseconds_rounded_up_where_one_is_asked_and_nothing_else_spec_15_35()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));
        byte[] payload = [0xB0, 0x0B];

        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Topic = PeerInbox, Payload = payload, ExpiresAfter = TimeSpan.FromMilliseconds(1_500.2) }).WaitAsync(Patience, Cancelled));
        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Topic = Name, Payload = payload }).WaitAsync(Patience, Cancelled));

        var withLife = Assert.Single(TransfersTo((connection, "/exchanges/bead/bead.i.peer")));
        var withoutLife = Assert.Single(TransfersTo((connection, "/exchanges/bead/bead.s.interop")));

        // * the profile's bytes, to the byte: a header of its ttl alone, properties of its to alone, one Data section
        using var expected = AmqpMessages.MessageOf(("/exchanges/bead/bead.i.peer", payload), 1_501);
        using var expectedWithout = AmqpMessages.MessageOf(("/exchanges/bead/bead.s.interop", payload), null);
        var bytes = expected.Encode();
        var bytesWithout = expectedWithout.Encode();

        Assert.Equal(Convert.ToHexString(bytes.Buffer, bytes.Offset, bytes.Length), Convert.ToHexString(withLife.Bytes));
        Assert.Equal(Convert.ToHexString(bytesWithout.Buffer, bytesWithout.Offset, bytesWithout.Length), Convert.ToHexString(withoutLife.Bytes));
        Assert.Equal((0u, false, 1_501u, 0u, false), (withLife.MessageFormat, withLife.IsSettled, withLife.Message.Header.Ttl, withoutLife.MessageFormat, withoutLife.IsSettled));
        Assert.Null(withoutLife.Message.Header);

        // each to the anonymous terminus, an inbox's and a name's on senders of their own
        var senders = connection.Links.Where((link) =>
        {
            return !link.IsReceiver && link.Address != AmqpManagement.Node;
        }).ToList();

        Assert.Equal(2, senders.Count);
        Assert.All(senders, (sender) =>
        {
            Assert.Null(((Target)sender.Attach.Target).Address);
        });
        Assert.NotEqual(withLife.Channel, withoutLife.Channel);
        await adapter.Stop();

        // at most once, each settled as it goes, with no outcome to read
        var quick = AdapterOf((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce };
        });
        await using var quickEnd = AdapterEnd.Of(quick);
        var quickConnection = await LinkUp((quick, _script));

        Assert.Equal(BrokerPublished.Taken, await quick.Publish(new BrokerPublication { Topic = PeerInbox, Payload = payload }).WaitAsync(Patience, Cancelled));
        await Until(() =>
        {
            return TransfersTo((quickConnection, "/exchanges/bead/bead.i.peer")).Count > 0;
        });
        Assert.True(TransfersTo((quickConnection, "/exchanges/bead/bead.i.peer"))[0].IsSettled);
        await quick.Stop();
    }

    [Fact]
    public async Task Holds_its_publications_to_its_sender_s_credit_the_next_going_as_credit_comes_in_their_order_and_delays_no_receiver_for_them_spec_15_35()
    {
        _script.SenderCredit = 1;

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, _) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var published = Enumerable.Range(1, 3).Select((each) =>
        {
            return adapter.Publish(new BrokerPublication { Topic = PeerInbox, Payload = new byte[] { (byte)each } });
        }).ToList();

        await Until(() =>
        {
            return TransfersTo((connection, "/exchanges/bead/bead.i.peer")).Count > 0;
        });
        await Task.Delay(200, Cancelled);
        Assert.Single(TransfersTo((connection, "/exchanges/bead/bead.i.peer")));

        // * a receiver is delayed by none of them
        await connection.Deliver((connection.LinkOf(InboxQueue), ParcelOf([9])));
        await Until(() =>
        {
            return !messages.IsEmpty;
        });
        Assert.Single(messages);

        var parcels = connection.Links.First((link) =>
        {
            return link.Name.StartsWith("parcels", StringComparison.Ordinal);
        });

        await connection.Credit((parcels, 2));
        await Task.WhenAll(published).WaitAsync(Patience, Cancelled);
        Assert.Equal(
            ["01", "02", "03"],
            TransfersTo((connection, "/exchanges/bead/bead.i.peer")).Select((transfer) =>
            {
                return Convert.ToHexString((byte[])transfer.Message.Body);
            }));
        await adapter.Stop();
    }

    [Fact]
    public async Task Reads_accepted_as_taken_released_as_no_subscriber_and_rejected_or_any_other_outcome_as_refused_spec_15_35()
    {
        _script.Outcome = (transfer) =>
        {
            return ((byte[])transfer.Message.Body)[0] switch
            {
                1 => new Accepted(),
                2 => new Released(),
                3 => new Rejected { Error = new Error(new Symbol("amqp:precondition-failed")) },
                _ => new Modified { DeliveryFailed = true },
            };
        };

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);

        await LinkUp((adapter, _script));

        Task<BrokerPublished> PublishOf(byte outcome)
        {
            return adapter.Publish(new BrokerPublication { Topic = PeerInbox, Payload = new byte[] { outcome } });
        }

        Assert.Equal(BrokerPublished.Taken, await PublishOf(1).WaitAsync(Patience, Cancelled));
        Assert.Equal(BrokerPublished.NoSubscriber, await PublishOf(2).WaitAsync(Patience, Cancelled));

        var rejected = await FailureOf(() =>
        {
            return PublishOf(3);
        });
        var modified = await FailureOf(() =>
        {
            return PublishOf(4);
        });

        Assert.Equal((true, true), (rejected is IOException, modified is IOException));
        Assert.Contains("the broker of ada refused a publication, rejected: amqp:precondition-failed", rejected.Message, StringComparison.Ordinal);
        Assert.Equal("the broker of ada refused a publication, modified", modified.Message);
        Assert.Equal((true, 0), (adapter.IsLinked, downs.Count));
        await adapter.Stop();
    }

    [Fact]
    public async Task Refuses_a_publication_past_its_sender_s_max_message_size_before_it_goes_spec_15_35()
    {
        _script.MaxMessageSize = 100;

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));
        var largest = adapter.MaximumPayloadBytes(PeerInbox);

        Assert.Equal(AmqpMessages.LargestPayload(("/exchanges/bead/bead.i.peer", 100)), largest);
        Assert.StartsWith("a message of 101 bytes, past its sender's max-message-size", (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return adapter.Publish(new BrokerPublication { Topic = PeerInbox, Payload = new byte[largest + 1], ExpiresAfter = TimeSpan.FromSeconds(1) });
        })).Message, StringComparison.Ordinal);
        Assert.Empty(TransfersTo((connection, "/exchanges/bead/bead.i.peer")));
        Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Topic = PeerInbox, Payload = new byte[largest], ExpiresAfter = TimeSpan.FromSeconds(1) }).WaitAsync(Patience, Cancelled));
        Assert.Single(TransfersTo((connection, "/exchanges/bead/bead.i.peer")));
        await adapter.Stop();
    }

    [Fact]
    public async Task Checks_a_replacement_sender_s_smaller_bound_before_queued_publications_go_and_keeps_its_other_sender_and_link()
    {
        foreach (var topic in new[] { Inbox, Name })
        {
            _script.MaxMessageSize = 4_096;

            var adapter = AdapterOf();
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var connection = await LinkUp((adapter, _script));
            var room = adapter.MaximumPayloadBytes(topic);
            var other = topic == Inbox ? Name : Inbox;
            var otherRoom = adapter.MaximumPayloadBytes(other);

            await adapter.Publish(new BrokerPublication { Payload = (byte[])[1], Topic = topic }).WaitAsync(Patience, Cancelled);
            var transfer = Assert.Single(TransfersTo((connection, AmqpMessages.AddressOf(topic))));
            var ending = connection.Frames.Count;

            Func<ScriptedFrame, bool> isSending = (frame) =>
            {
                return frame.Performative is Attach { Role: false } attach && (attach.Target as Target)?.Address is null;
            };

            // ! held and counted before the END: only the next publication begins the replacement
            // sender, and its ATTACH must be the one held, however soon after the END it comes
            _script.Holding = isSending;
            var sending = connection.Frames.Count;

            await connection.End(transfer.Channel);
            await connection.Next(
                (frame) =>
                {
                    return frame.Performative is AmqpEnd && frame.Channel == transfer.Channel;
                },
                from: ending);

            var oversized = adapter.Publish(new BrokerPublication { ExpiresAfter = TimeSpan.FromSeconds(1), Payload = new byte[room], Topic = topic });
            var fitting = adapter.Publish(new BrokerPublication { Payload = (byte[])[2], Topic = topic });
            var attaching = await connection.Next(isSending, from: sending);

            Assert.Single(TransfersTo((connection, AmqpMessages.AddressOf(topic))));
            Assert.Equal(room, adapter.MaximumPayloadBytes(topic));
            _script.MaxMessageSize = 1_024;
            _script.Holding = (_) =>
            {
                return false;
            };
            await connection.AnswerAttach(attaching);
            var refused = await FailureOf(() =>
            {
                return oversized;
            });

            Assert.IsType<ArgumentException>(refused);
            Assert.Contains("past its sender's max-message-size, 1024 bytes", refused.Message, StringComparison.Ordinal);
            Assert.Equal(BrokerPublished.Taken, await fitting.WaitAsync(Patience, Cancelled));
            Assert.Equal(otherRoom, adapter.MaximumPayloadBytes(other));
            Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Payload = (byte[])[3], Topic = other }).WaitAsync(Patience, Cancelled));
            Assert.Equal(
                ["01", "02", "03"],
                connection.Transfers.Where((each) =>
                {
                    return each.Message.Properties?.To?.StartsWith("/exchanges/bead/", StringComparison.Ordinal) == true;
                }).Select((each) =>
                {
                    return Convert.ToHexString((byte[])each.Message.Body);
                }));
            Assert.True(adapter.IsLinked);
            Assert.Empty(downs);
            await adapter.Stop();
        }
    }

    [Fact]
    public async Task Cancels_a_publication_awaiting_its_replacement_sender_and_sends_only_its_successor_when_the_late_ATTACH_comes()
    {
        foreach (var topic in new[] { Inbox, Name })
        {
            var adapter = AdapterOf();
            await using var adapterEnd = AdapterEnd.Of(adapter);
            var (_, downs) = HeardOf(adapter);
            var connection = await LinkUp((adapter, _script));

            await adapter.Publish(new BrokerPublication { Payload = (byte[])[1], Topic = topic }).WaitAsync(Patience, Cancelled);
            var transfer = Assert.Single(TransfersTo((connection, AmqpMessages.AddressOf(topic))));
            var ending = connection.Frames.Count;

            await connection.End(transfer.Channel);
            await connection.Next(
                (frame) =>
                {
                    return frame.Performative is AmqpEnd && frame.Channel == transfer.Channel;
                },
                from: ending);

            Func<ScriptedFrame, bool> isSending = (frame) =>
            {
                return frame.Performative is Attach { Role: false } attach && (attach.Target as Target)?.Address is null;
            };

            _script.Holding = isSending;
            using var given = new CancellationTokenSource();
            var sending = connection.Frames.Count;
            var publishing = adapter.Publish(new BrokerPublication { Payload = (byte[])[2], Topic = topic, CancellationToken = given.Token });
            var attaching = await connection.Next(isSending, from: sending);

            await given.CancelAsync();
            Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
            {
                return publishing;
            }));
            Assert.Single(TransfersTo((connection, AmqpMessages.AddressOf(topic))));

            var successor = adapter.Publish(new BrokerPublication { Payload = (byte[])[3], Topic = topic });

            _script.Holding = (_) =>
            {
                return false;
            };
            await connection.AnswerAttach(attaching);
            Assert.Equal(BrokerPublished.Taken, await successor.WaitAsync(Patience, Cancelled));
            Assert.Equal(
                ["01", "03"],
                TransfersTo((connection, AmqpMessages.AddressOf(topic))).Select((each) =>
                {
                    return Convert.ToHexString((byte[])each.Message.Body);
                }));
            Assert.True(adapter.IsLinked);
            Assert.Empty(downs);
            await adapter.Stop();
        }
    }

    [Fact]
    public async Task Hands_each_message_on_before_its_accepted_which_goes_once_it_is_settled_on_the_receiver_it_came_on_and_once_never_released_or_modified_spec_15_36()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, _) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var inbox = connection.LinkOf(InboxQueue);
        var id = await connection.Deliver((inbox, ParcelOf([1, 2, 3])));

        await Until(() =>
        {
            return !messages.IsEmpty;
        });
        Assert.True(messages.TryDequeue(out var message));
        Assert.Equal(Inbox, message.Topic);
        Assert.Equal(("010203", 1), (Convert.ToHexString(message.Payload.Span), adapter.Unsettled));
        await Task.Delay(100, Cancelled);
        Assert.Empty(connection.Of<global::Amqp.Framing.Dispose>());

        // * settled: accepted, settled, on its receiver's session; a second settle sends nothing
        message.Settle();

        var (settledFrame, settled) = await connection.Next<global::Amqp.Framing.Dispose>();

        Assert.Equal((inbox.Channel, true, id, id, true, true), (settledFrame.Channel, settled.Role, settled.First, settled.Last, settled.Settled, settled.State is Accepted));
        message.Settle();
        await Task.Delay(100, Cancelled);
        Assert.Single(connection.Of<global::Amqp.Framing.Dispose>());
        Assert.Equal(0, adapter.Unsettled);

        // ! a name's message settled once its receiver was attached again is settled on neither, and
        // counted no more
        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        var name = connection.LinkOf(NameQueue);

        await connection.Deliver((name, ParcelOf([4])));
        await Until(() =>
        {
            return !messages.IsEmpty;
        });
        var mark = connection.Mark;

        await connection.Detach(name, new Error(new Symbol("amqp:internal-error")));
        await connection.Next(
            (frame) =>
            {
                return IsAttachOf(frame, NameQueue);
            },
            from: mark);
        Assert.Equal(0, adapter.Unsettled);
        Assert.True(messages.TryDequeue(out var former));
        former.Settle();
        await Task.Delay(100, Cancelled);
        Assert.Single(connection.Of<global::Amqp.Framing.Dispose>());
        Assert.All(connection.Of<global::Amqp.Framing.Dispose>(), (each) =>
        {
            Assert.IsType<Accepted>(each.State);
        });
        await adapter.Stop();

        // * at most once: a message its broker settled is handed on, no accepted to go, and one more
        // credit granted as it is settled
        var quick = AdapterOf((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce, LinkCredit = 1 };
        });
        await using var quickEnd = AdapterEnd.Of(quick);
        var (quickly, _) = HeardOf(quick);
        var quickConnection = await LinkUp((quick, _script));
        var quickInbox = quickConnection.LinkOf(InboxQueue);

        int FlowsOf()
        {
            return quickConnection.Frames.Count((frame) =>
            {
                return frame.Channel == quickInbox.Channel && frame.Performative is Flow { HasHandle: true } flow && flow.Handle == quickInbox.Handle;
            });
        }

        await quickConnection.Deliver((quickInbox, ParcelOf([9])), true);
        await Until(() =>
        {
            return !quickly.IsEmpty;
        });
        Assert.Equal(0, quick.Unsettled);

        var flows = FlowsOf();

        Assert.True(quickly.TryDequeue(out var settledAlready));
        settledAlready.Settle();
        await Until(() =>
        {
            return FlowsOf() > flows;
        });
        Assert.DoesNotContain(quickConnection.Frames, (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Dispose && frame.Channel == quickInbox.Channel;
        });
        await quick.Stop();
    }

    [Theory]
    [InlineData(Scripted)]
    [InlineData(Fixture, Skip = AmqpFixture.Reason, SkipUnless = nameof(IsBroker))]
    public async Task Hands_on_a_message_whose_body_is_other_than_one_Data_section_or_whose_payload_passes_its_receive_bound_as_no_parcel_its_link_kept_spec_15_36(string against)
    {
        if (against == Fixture)
        {
            var bounded = BrokerAdapterOf((Id, null), (options) =>
            {
                return options with { MaximumMessageSize = 1_024 };
            });
            await using var boundedEnd = AdapterEnd.Of(bounded);
            var publisher = BrokerAdapterOf(("bob", null));
            await using var publisherEnd = AdapterEnd.Of(publisher);
            var (heard, lost) = HeardOf(bounded);

            await bounded.Start().WaitAsync(Patience, Cancelled);
            await bounded.Subscribe(Inbox).WaitAsync(Patience, Cancelled);
            await publisher.Start().WaitAsync(Patience, Cancelled);
            await publisher.Subscribe(["bead", "i", "bob"]).WaitAsync(Patience, Cancelled);

            // * a message of its broker's max_message_size, past the inbox's bound of 1,024
            var largest = publisher.MaximumPayloadBytes(Inbox);

            Assert.Equal(AmqpMessages.LargestPayload(("/exchanges/bead/bead.i.ada", 4_096)), largest);
            Assert.Equal(BrokerPublished.Taken, await publisher.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[largest], ExpiresAfter = TimeSpan.FromSeconds(5) }).WaitAsync(Patience, Cancelled));
            Assert.Equal(BrokerPublished.Taken, await publisher.Publish(new BrokerPublication { Topic = Inbox, Payload = new byte[] { 1 } }).WaitAsync(Patience, Cancelled));
            await Until(() =>
            {
                return heard.Count == 2;
            });
            Assert.Equal(
                ["", "01"],
                heard.Select((message) =>
                {
                    message.Settle();

                    return Convert.ToHexString(message.Payload.Span);
                }));
            Assert.Equal((true, 0), (bounded.IsLinked, lost.Count));
            await publisher.Stop();
            await bounded.Stop();

            return;
        }

        var adapter = AdapterOf((options) =>
        {
            return options with { MaximumMessageSize = 200 };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var inbox = connection.LinkOf(InboxQueue);
        var bound = adapter.ReceiveBound(Inbox);
        var data = new ByteBuffer(64, true);

        new Properties { To = "/exchanges/bead/bead.i.ada" }.Encode(data);
        new Data { Binary = [1] }.Encode(data);
        new Data { Binary = [2] }.Encode(data);

        await connection.Deliver((inbox, new AmqpMessage("an amqp-value") { Properties = new Properties { To = "/exchanges/bead/bead.i.ada" } }));
        await connection.DeliverBytes((inbox, data.Buffer.AsSpan(data.Offset, data.Length).ToArray()));
        await connection.Deliver((inbox, new AmqpMessage { BodySection = new AmqpSequence { List = new global::Amqp.Types.List { 1, 2 } } }));
        await connection.Deliver((inbox, ParcelOf(new byte[bound + 1])));
        await connection.Deliver((inbox, ParcelOf(new byte[bound])));
        await Until(() =>
        {
            return messages.Count == 5;
        });
        Assert.Equal(
            [0, 0, 0, 0, (int)bound],
            messages.Select((message) =>
            {
                message.Settle();

                return message.Payload.Length;
            }));
        Assert.Equal((true, 0), (adapter.IsLinked, downs.Count));
        await adapter.Stop();
    }

    // spec 15.37.2
    [Fact]
    public void Announces_as_its_receive_bound_the_largest_payload_of_a_message_to_its_inbox_within_its_maximumMessageSize_and_refuses_as_it_is_built_a_maximumMessageSize_outside_1_to_4_294_967_295_and_a_linkCredit_outside_1_to_2_147_483_647_spec_15_37()
    {
        var unbounded = AdapterOf();
        var bounded = AdapterOf((options) =>
        {
            return options with { MaximumMessageSize = 4_096 };
        });

        Assert.Equal(
            (16_777_156L, 4_038L, 4_036L),
            (unbounded.ReceiveBound(["bead", "i", "server"]), bounded.ReceiveBound(PeerInbox), bounded.ReceiveBound(["bead", "i", "server"])));
        Assert.Equal(16_777_216L, AmqpMessages.MaximumMessageSize);

        // * a bound whose receive bound is under 1,024 is refused as its participant is built, and one
        // out of its range as the adapter is; a linkCredit past 2,147,483,647 no int holds
        Assert.Contains("a participant's inbox takes a parcel of 1,024 bytes at least", Assert.Throws<ArgumentException>(() =>
        {
            return new BrokerParticipant(AdapterOf((options) =>
            {
                return options with { MaximumMessageSize = 1_000 };
            }));
        }).Message, StringComparison.Ordinal);

        foreach (var maximumMessageSize in new[] { 0L, -1L, 4_294_967_296L })
        {
            Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return AdapterOf((options) =>
                {
                    return options with { MaximumMessageSize = maximumMessageSize };
                });
            });
        }

        foreach (var linkCredit in new[] { 0, -1 })
        {
            Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return AdapterOf((options) =>
                {
                    return options with { LinkCredit = linkCredit };
                });
            });
        }

        Assert.Equal(
            (AmqpMessages.LargestPayload(("/exchanges/bead/bead.i.ada", AmqpMessages.LargestBound)) ?? 0, 16_777_159L),
            (AdapterOf((options) =>
            {
                return options with { MaximumMessageSize = AmqpMessages.LargestBound };
            }).ReceiveBound(Inbox), AdapterOf((options) =>
            {
                return options with { LinkCredit = int.MaxValue };
            }).ReceiveBound(Inbox)));

        // * a bound no message of the topic fits within takes no payload; what it publishes, before any
        // sender's ATTACH named a bound, is held within 4,294,967,295 bytes
        Assert.Equal(0L, AdapterOf((options) =>
        {
            return options with { MaximumMessageSize = 1 };
        }).ReceiveBound(Inbox));
        Assert.Equal(AmqpMessages.LargestPayload(("/exchanges/bead/bead.s.interop", AmqpMessages.LargestBound)), AdapterOf().MaximumPayloadBytes(Name));
    }

    [Fact]
    public async Task Gives_up_a_start_a_subscription_or_a_publication_its_signal_aborts_a_start_s_connection_closed_a_name_s_session_ended_a_publication_that_waits_on_credit_left_unsent()
    {
        // a start given up as it begins its sessions: its connection closed
        _script.Holding = (frame) =>
        {
            return frame.Performative is Begin;
        };

        await using (var adapterEnd = AdapterEnd.Of(AdapterOf()))
        {
            var adapter = adapterEnd.Adapter;
            using var leaving = new CancellationTokenSource();
            var starting = adapter.Start(new BrokerStart { CancellationToken = leaving.Token });
            var connection = await _script.Connection();

            await connection.Next<Begin>();
            await leaving.CancelAsync();
            Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
            {
                return starting;
            }));
            await connection.Next<AmqpClose>();
            Assert.False(adapter.IsLinked);

            // and one given up before it began opens nothing
            using var gone = new CancellationTokenSource();

            await gone.CancelAsync();
            Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
            {
                return adapter.Start(new BrokerStart { CancellationToken = gone.Token });
            }));
        }

        // a stop as it asks its password ends that start
        _script.Holding = (_) =>
        {
            return false;
        };

        var asking = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);

        await using (var askedEnd = AdapterEnd.Of(AdapterOf((options) =>
        {
            return options with
            {
                Password = null,
                PasswordProvider = (_) =>
                {
                    return new ValueTask<string>(asking.Task);
                },
            };
        })))
        {
            var asked = askedEnd.Adapter;
            var askedStart = asked.Start();

            await asked.Stop();
            asking.SetResult(Password);
            Assert.Equal($"the link of {Id} stopped as it started", (await FailureOf(() =>
            {
                return askedStart;
            })).Message);
        }

        // an inbox's subscription given up as it is declared: its connection closed, and no loss
        // told, since it was never up
        _script.Holding = (frame) =>
        {
            return IsRequestOf(frame, "PUT");
        };

        await using (var adapterEnd = AdapterEnd.Of(AdapterOf()))
        {
            var adapter = adapterEnd.Adapter;
            var (_, downs) = HeardOf(adapter);
            var connection = await Started((adapter, _script));

            using var leaving = new CancellationTokenSource();
            var subscribing = adapter.Subscribe(Inbox, new BrokerSubscription { CancellationToken = leaving.Token });

            await connection.NextRequest(0);
            await leaving.CancelAsync();
            Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
            {
                return subscribing;
            }));
            await connection.Next<AmqpClose>();
            Assert.Equal((false, 0), (adapter.IsLinked, downs.Count));
        }

        // a subscription given up as its ATTACH waits: its session ended, its link kept
        _script.Holding = (frame) =>
        {
            return IsAttachOf(frame, NameQueue);
        };
        _script.SenderCredit = 0;

        await using (var adapterEnd = AdapterEnd.Of(AdapterOf()))
        {
            var adapter = adapterEnd.Adapter;
            var connection = await LinkUp((adapter, _script));

            using (var leaving = new CancellationTokenSource())
            {
                var subscribing = adapter.Subscribe(Name, new BrokerSubscription { CancellationToken = leaving.Token });
                var attaching = await connection.Next((frame) =>
                {
                    return IsAttachOf(frame, NameQueue);
                });

                await leaving.CancelAsync();
                Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
                {
                    return subscribing;
                }));
                await connection.Next((frame) =>
                {
                    return frame.Performative is AmqpEnd && frame.Channel == attaching.Channel;
                });
            }

            Assert.True(adapter.IsLinked);

            // a publication given up as it waits on credit: left unsent, its link kept
            using (var leaving = new CancellationTokenSource())
            {
                var publishing = adapter.Publish(new BrokerPublication { Topic = PeerInbox, Payload = new byte[] { 1 }, CancellationToken = leaving.Token });

                await Task.Delay(100, Cancelled);
                await leaving.CancelAsync();
                Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
                {
                    return publishing;
                }));
            }

            var parcels = connection.Links.First((link) =>
            {
                return link.Name.StartsWith("parcels", StringComparison.Ordinal);
            });

            await connection.Credit((parcels, 5));
            Assert.Equal(BrokerPublished.Taken, await adapter.Publish(new BrokerPublication { Topic = PeerInbox, Payload = new byte[] { 2 } }).WaitAsync(Patience, Cancelled));
            Assert.Equal(
                ["02"],
                TransfersTo((connection, "/exchanges/bead/bead.i.peer")).Select((transfer) =>
                {
                    return Convert.ToHexString((byte[])transfer.Message.Body);
                }));
            Assert.True(adapter.IsLinked);

            // * a publication given up once it went is forgotten, its outcome unread, its link kept
            _script.Holding = (frame) =>
            {
                return frame.Performative is AmqpTransfer && frame.Channel == parcels.Channel;
            };

            using (var leaving = new CancellationTokenSource())
            {
                var publishing = adapter.Publish(new BrokerPublication { Topic = PeerInbox, Payload = new byte[] { 3 }, CancellationToken = leaving.Token });

                await Until(() =>
                {
                    return TransfersTo((connection, "/exchanges/bead/bead.i.peer")).Count == 2;
                });
                await leaving.CancelAsync();
                Assert.IsAssignableFrom<OperationCanceledException>(await FailureOf(() =>
                {
                    return publishing;
                }));
            }

            await connection.Settle(TransfersTo((connection, "/exchanges/bead/bead.i.peer"))[1], new Accepted());
            await Task.Delay(50, Cancelled);
            Assert.True(adapter.IsLinked);
            await adapter.Stop();
        }
    }

    [Fact]
    public async Task Reads_its_link_down_from_its_AMQP_1_0_stop_s_call()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);

        await LinkUp((adapter, _script));
        Assert.True(adapter.IsLinked);

        var stopping = adapter.Stop();

        Assert.False(adapter.IsLinked);
        await stopping;
        Assert.False(adapter.IsLinked);
    }

    [Fact]
    public async Task Keeps_AMQP_1_0_deliveries_counted_during_its_stop_until_they_settle_or_their_link_ends()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (messages, _) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));
        var inbox = connection.LinkOf(InboxQueue);

        await connection.Deliver((inbox, ParcelOf([1])));
        await connection.Deliver((inbox, ParcelOf([2])));
        await Until(() =>
        {
            return messages.Count == 2;
        });
        Assert.Equal(2, adapter.Unsettled);

        _script.Holding = (frame) =>
        {
            return IsRequestOf(frame, "DELETE");
        };

        var stopping = adapter.Stop();

        Assert.Equal(2, adapter.Unsettled);
        var (deleted, transfer) = await connection.NextRequest(2);
        try
        {
            Assert.Equal("DELETE", deleted.Method);
            Assert.Equal(2, adapter.Unsettled);
            Assert.True(messages.TryDequeue(out var first));
            first.Settle();
            Assert.Equal(1, adapter.Unsettled);
            await connection.Next((frame) =>
            {
                return frame.Channel == inbox.Channel && frame.Performative is global::Amqp.Framing.Dispose { State: Accepted };
            });
        }
        finally
        {
            await connection.Answer(transfer, ("200", new Map { ["message_count"] = 0UL }));
            await stopping.WaitAsync(Patience, Cancelled);
        }

        Assert.Equal(0, adapter.Unsettled);
        Assert.Single(messages).Settle();
        Assert.Equal(0, adapter.Unsettled);
    }

    [Theory]
    [InlineData(Scripted)]
    [InlineData(Fixture, Skip = AmqpFixture.Reason, SkipUnless = nameof(IsBroker))]
    public async Task Stops_by_detaching_its_receivers_and_closing_its_connection_with_no_error_its_inbox_gone_with_it_spec_15_33(string against)
    {
        if (against == Fixture)
        {
            var linked = BrokerAdapterOf((Id, null));
            await using var linkedEnd = AdapterEnd.Of(linked);

            await linked.Start().WaitAsync(Patience, Cancelled);
            await linked.Subscribe(Inbox).WaitAsync(Patience, Cancelled);
            Assert.Equal("200", await AmqpFixture.QueueStatusOf("bead.i.ada"));
            await linked.Stop();
            await AmqpFixture.Gone((["bead.i.ada"], Patience));
            Assert.Equal("404", await AmqpFixture.QueueStatusOf("bead.i.ada"));

            return;
        }

        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        var receivers = connection.Links.Where((link) =>
        {
            return link.IsReceiver && link.Address != AmqpManagement.Node;
        }).ToList();

        await adapter.Stop();
        await connection.Closed.WaitAsync(Patience, Cancelled);

        var detaches = connection.Of<global::Amqp.Framing.Detach>();
        var close = Assert.Single(connection.Of<AmqpClose>());

        Assert.All(receivers, (receiver) =>
        {
            Assert.Contains(detaches, (detach) =>
            {
                return detach.Handle == receiver.Handle && detach.Closed && detach.Error is null;
            });
        });
        Assert.True(connection.Of<AmqpEnd>().Count >= 4);
        Assert.Null(close.Error);
        Assert.Equal((false, 0), (adapter.IsLinked, downs.Count));
    }

    // spec 15.26, 15.33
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

        await _script.Connection();
        await starting.WaitAsync(Patience, Cancelled);

        // read once the start settled: a provider not asked yet would pass a read before it
        Assert.Equal([false], asked);
        await adapter.Stop();
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task Fails_its_start_once_its_password_provider_outlives_its_connect_timeout_and_takes_no_late_answer(bool connectionEnds, bool endsBeforeDeadline)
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

        // * its answer, come too late, opens no connection
        late.SetResult(Password);
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return _script.Connection(TimeSpan.FromMilliseconds(300));
        });
        Assert.Equal((false, 0), (adapter.IsLinked, downs.Count));

        // * one connectTimeout from its start's call: its OPEN and sessions wait what its ask left of it
        _script.Holding = (frame) =>
        {
            return frame.Performative is Attach { Role: false } attach && (attach.Target as Target)?.Address is null;
        };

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
        var continuations = new HeldContinuations();
        var caller = SynchronizationContext.Current;
        Task starting;

        SynchronizationContext.SetSynchronizationContext(continuations);
        try
        {
            starting = slow.Start();
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(caller);
        }

        var waiting = FailureOf(() =>
        {
            return starting;
        });
        var armed = clock.UntilArmed(TimeSpan.FromMilliseconds(450), Patience);

        await continuations.Until(armed);
        Assert.Contains(TimeSpan.FromMilliseconds(450), await armed);
        await clock.Advance(TimeSpan.FromMilliseconds(449));
        Assert.False(waiting.IsCompleted);
        await clock.Advance(TimeSpan.FromMilliseconds(1));
        var connecting = _script.Connection();

        await continuations.Until(connecting);
        var held = await connecting;
        var attaching = held.Next((frame) =>
        {
            return frame.Performative is Attach { Role: false };
        });

        await continuations.Until(attaching);

        await clock.Advance(TimeSpan.FromMilliseconds(149));
        Assert.False(waiting.IsCompleted);
        if (endsBeforeDeadline)
        {
            await held.Close();
            await held.Closed.WaitAsync(Patience, Cancelled);
        }
        await clock.Advance(TimeSpan.FromMilliseconds(1));
        if (connectionEnds && !endsBeforeDeadline)
        {
            // * its broker's close follows the deadline, before its start reads the cancellation
            await held.Close();
            await held.Closed.WaitAsync(Patience, Cancelled);
        }
        await continuations.Until(starting);
        if (endsBeforeDeadline)
        {
            Assert.StartsWith("the link of ada was lost: ", Assert.IsType<IOException>(await waiting.WaitAsync(Patience, Cancelled)).Message, StringComparison.Ordinal);
        }
        else
        {
            Assert.Equal("the link of ada had no OPEN and no sessions within 600 ms, its connectTimeout", Assert.IsType<TimeoutException>(await waiting.WaitAsync(Patience, Cancelled)).Message);
        }
        Assert.Equal(TimeSpan.FromMilliseconds(600), clock.GetElapsedTime(began));
        await held.Closed.WaitAsync(Patience, Cancelled);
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
            return _script.Connection(TimeSpan.FromMilliseconds(200));
        });

        var connection = await LinkUp((adapter, _script));

        Assert.Equal($"\0{Id}\0{Password}-2", Encoding.UTF8.GetString(connection.SaslInit!.InitialResponse));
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
            return _script.Connection(TimeSpan.FromMilliseconds(200));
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
            return _script.Connection(TimeSpan.FromMilliseconds(200));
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
                return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = password, Uri = _script.Uri });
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

        // * and an answer that is none: none is never taken for no password, so never ANONYMOUS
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
            return _script.Connection(TimeSpan.FromMilliseconds(200));
        });
    }

    [Fact]
    public async Task Aborts_its_password_provider_s_signal_once_its_start_ends_linked_or_not()
    {
        var tokens = new ConcurrentQueue<CancellationToken>();

        // whether its token was live as it answered
        var live = new ConcurrentQueue<bool>();
        var adapter = AdapterOf((options) =>
        {
            return options with
            {
                ConnectTimeout = TimeSpan.FromSeconds(1),
                Password = null,
                PasswordProvider = async (token) =>
                {
                    tokens.Enqueue(token);
                    await Task.Delay(20, token);
                    live.Enqueue(!token.IsCancellationRequested);

                    return Password;
                },
            };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);

        await LinkUp((adapter, _script));
        await Until(() =>
        {
            return tokens.Single().IsCancellationRequested;
        });
        Assert.True(tokens.Single().IsCancellationRequested);
        Assert.Equal([true], live);
        await adapter.Stop();

        // and a start that fails, its senders' ATTACHes held past its connectTimeout
        _script.Holding = (frame) =>
        {
            return frame.Performative is Attach { Role: false } attach && (attach.Target as Target)?.Address is null;
        };

        var failing = FailureOf(() =>
        {
            return adapter.Start();
        });
        var held = await _script.Connection();

        Assert.Contains("had no OPEN and no sessions within 1000 ms", (await failing).Message, StringComparison.Ordinal);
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
        Assert.Equal([true, true], live);
        await held.Closed.WaitAsync(Patience, Cancelled);
    }

    // spec 15.39: built over amqps, never started, so no broker is needed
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
            new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Tls = authorities, Uri = new Uri("amqps://127.0.0.1:5671") },
            new AmqpBrokerAdapterOptions { Id = Id, PasswordProvider = provider, Tls = authorities, Uri = new Uri("amqps://127.0.0.1:5671") },
        })
        {
            var adapter = new AmqpBrokerAdapter(options);
            await using var adapterEnd = AdapterEnd.Of(adapter);

            Assert.True(adapter.IsSecure);
        }

        // * and refused given neither a password nor a certificate, whatever its authorities: its link
        // never authenticates as ANONYMOUS
        Assert.StartsWith("an AMQP link authenticates by a password or by its client certificate", Assert.Throws<ArgumentException>(() =>
        {
            return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Tls = authorities, Uri = new Uri("amqps://127.0.0.1:5671") });
        }).Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Refuses_a_password_beside_a_client_certificate_both_a_password_and_its_provider_and_neither()
    {
        var secured = new Uri("amqps://127.0.0.1:5671");
        var certificate = CertifiedOf(false);
        Func<CancellationToken, ValueTask<string>> provider = (_) =>
        {
            return ValueTask.FromResult(Password);
        };
        AmqpBrokerAdapterOptions[] refused =
        [
            new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Tls = certificate, Uri = secured },
            new AmqpBrokerAdapterOptions { Id = Id, PasswordProvider = provider, Tls = certificate, Uri = secured },
            new AmqpBrokerAdapterOptions { Id = Id, Password = Password, PasswordProvider = provider, Uri = secured },

            // * both, and a certificate: the first refusal, in one order on every side
            new AmqpBrokerAdapterOptions { Id = Id, Password = Password, PasswordProvider = provider, Tls = certificate, Uri = secured },

            // * neither: PLAIN's password is one octet at least, and its link never ANONYMOUS
            new AmqpBrokerAdapterOptions { Id = Id, Uri = secured },
        ];

        Assert.Equal(
            [
                "a link authenticates by its client certificate or by a password, not both",
                "a link authenticates by its client certificate or by a password, not both",
                "a link takes a password or a password provider, not both",
                "a link takes a password or a password provider, not both",
                "an AMQP link authenticates by a password or by its client certificate",
            ],
            refused.Select((options) =>
            {
                var refusal = Assert.Throws<ArgumentException>(() =>
                {
                    return new AmqpBrokerAdapter(options);
                });

                Assert.Equal("options", refusal.ParamName);

                return refusal.Message.Split(" (Parameter", 2)[0];
            }));
    }

    // spec 15.33
    [Fact]
    public async Task Refuses_a_password_or_its_provider_over_amqp_off_the_loopback_after_its_passwords_other_refusals_and_its_hosts()
    {
        const string Clear = "a password crosses off the machine under TLS or over a leg secured elsewhere: link over amqps, or to a host on the loopback, or say its leg is secured elsewhere";
        var asked = 0;
        Func<CancellationToken, ValueTask<string>> provider = (_) =>
        {
            Interlocked.Increment(ref asked);

            return ValueTask.FromResult(Password);
        };

        static string RefusalOf(AmqpBrokerAdapterOptions options)
        {
            var refusal = Assert.Throws<ArgumentException>(() =>
            {
                return new AmqpBrokerAdapter(options);
            });

            Assert.DoesNotContain(Password, refusal.Message, StringComparison.Ordinal);

            return refusal.Message.Split(" (Parameter", 2)[0];
        }

        foreach (var uri in new[] { "amqp://broker.example", "amqp://10.0.0.1" })
        {
            Assert.Equal(Clear, RefusalOf(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = new Uri(uri) }));
            Assert.Equal(Clear, RefusalOf(new AmqpBrokerAdapterOptions { Id = Id, PasswordProvider = provider, Uri = new Uri(uri) }));
        }

        // under TLS, or to a host on the loopback, judged as a client's URL is (spec 13.4)
        foreach (var uri in new[] { "amqps://broker.example", "amqp://127.0.0.1" })
        {
            var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = new Uri(uri) });
            await using var adapterEnd = AdapterEnd.Of(adapter);

            Assert.True(adapter.IsSecure);
        }

        // ! in one order on every side: its password's other refusals, then its host's, then its leg's
        Assert.Equal("a link takes a password or a password provider, not both", RefusalOf(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, PasswordProvider = provider, Uri = new Uri("amqp://broker.example") }));
        Assert.Equal("a password is a non-empty string holding no NUL", RefusalOf(new AmqpBrokerAdapterOptions { Id = Id, Password = "", Uri = new Uri("amqp://broker.example") }));
        Assert.Equal("an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host", RefusalOf(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = new Uri("amqp://foo.123") }));

        // * refused as it is built, before any task exists: no provider was asked, and none can be
        Assert.Equal(0, asked);
    }

    // spec 15.33
    [Fact]
    public async Task Takes_a_password_over_amqp_off_the_loopback_where_its_application_says_its_leg_is_secured_elsewhere_its_leg_still_in_the_clear()
    {
        var asked = 0;
        Func<CancellationToken, ValueTask<string>> provider = (_) =>
        {
            Interlocked.Increment(ref asked);

            return ValueTask.FromResult(Password);
        };

        foreach (var options in new[]
        {
            new AmqpBrokerAdapterOptions { Id = Id, Password = Password, SecuredElsewhere = true, Uri = new Uri("amqp://broker.example") },
            new AmqpBrokerAdapterOptions { Id = Id, PasswordProvider = provider, SecuredElsewhere = true, Uri = new Uri("amqp://broker.example") },
        })
        {
            var adapter = new AmqpBrokerAdapter(options);
            await using var adapterEnd = AdapterEnd.Of(adapter);

            // ! its word adds no TLS: its leg stays in the clear, as its URL says
            Assert.False(adapter.IsSecure);
        }

        // false is unsaid: its password is refused
        Assert.Equal(
            "a password crosses off the machine under TLS or over a leg secured elsewhere: link over amqps, or to a host on the loopback, or say its leg is secured elsewhere",
            Assert.Throws<ArgumentException>(() =>
            {
                return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, SecuredElsewhere = false, Uri = new Uri("amqp://broker.example") });
            }).Message.Split(" (Parameter", 2)[0]);
        Assert.Equal(0, asked);
    }

    // spec 15.33
    [Fact]
    public void Refuses_an_amqp_URL_that_holds_user_information_before_its_scheme_naming_nothing_of_it()
    {
        const string Secret = "probe-secret-7f3a";
        var backslash = (char)92;

        // * what .NET's Uri makes of each: an absolute URI, a relative one whose text is the URL whole,
        // or a UriFormatException before any adapter exists
        (string Url, char? Holds, UriKind? Kind)[] cases =
        [
            ($"amqp://user:{Secret}@broker.example", null, UriKind.Absolute),
            ("amqp://@broker.example", null, UriKind.Absolute),
            ($"amqp://user:{Secret}@127.0.0.1", null, UriKind.Absolute),
            ("amqps://user@broker.example", null, UriKind.Absolute),
            ($"amqp:user:{Secret}@broker.example", null, UriKind.Absolute),
            ($"ws://user:{Secret}@broker.example", null, UriKind.Absolute),
            ("//user@broker.example:5672", null, UriKind.Relative),
            ($"amqp://user:{Secret}{backslash}@broker.example", backslash, null),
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
                return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Uri = uri });
            });

            Assert.Equal("options", refusal.ParamName);
            Assert.Equal("a broker's URL holds no user information: its id is its user, and its password its own", refusal.Message.Split(" (Parameter", 2)[0]);
            Assert.DoesNotContain(Secret, refusal.Message, StringComparison.Ordinal);
            Assert.DoesNotContain(url, refusal.Message, StringComparison.Ordinal);
        }
    }

    [Fact]
    public void Prints_no_password_nor_its_provider()
    {
        var given = new AmqpBrokerAdapterOptions { Id = Id, Password = Password, Uri = new Uri("amqp://127.0.0.1:5672") };
        var asked = given with
        {
            Password = null,
            PasswordProvider = (_) =>
            {
                return ValueTask.FromResult(Password);
            },
        };

        Assert.DoesNotContain(Password, given.ToString(), StringComparison.Ordinal);
        Assert.StartsWith("AmqpBrokerAdapterOptions { Uri = amqp://127.0.0.1:5672/, Id = ada, Password = set, PasswordProvider = none, SecuredElsewhere = False, Tls = , ", given.ToString(), StringComparison.Ordinal);
        Assert.Contains("Password = none, PasswordProvider = set", asked.ToString(), StringComparison.Ordinal);
        Assert.EndsWith("Delivery = AtLeastOnce, VirtualHost =  }", asked.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task Refuses_a_departure_offering_no_will_spec_15_32()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);

        Assert.Equal(BrokerCapabilities.Groups | BrokerCapabilities.NoSubscriber | BrokerCapabilities.Expiry, adapter.Capabilities);
        Assert.StartsWith("the adapter of ada offers no will", (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return adapter.Start(new BrokerStart { Will = new BrokerPublication { Topic = ["bead", "d", Id], Payload = new byte[] { 1 } } });
        })).Message, StringComparison.Ordinal);

        await LinkUp((adapter, _script));
        Assert.StartsWith("the adapter of ada offers no will", (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return adapter.Subscribe(["bead", "d", "peer"]);
        })).Message, StringComparison.Ordinal);

        // * at most once, no publication is said to find no subscriber either
        Assert.Equal(BrokerCapabilities.Groups | BrokerCapabilities.Expiry, AdapterOf((options) =>
        {
            return options with { Delivery = BrokerDelivery.AtMostOnce };
        }).Capabilities);
        await adapter.Stop();
    }

    [Fact]
    public void Is_secure_over_amqps_and_over_amqp_to_the_loopback_alone()
    {
        static bool IsSecure(string uri, bool securedElsewhere = false)
        {
            return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Password = Password, SecuredElsewhere = securedElsewhere, Uri = new Uri(uri) }).IsSecure;
        }

        // ! a password off the loopback over amqp is taken only where its leg is said secured
        // elsewhere, which adds no TLS (spec 15.33)
        Assert.Equal(
            (true, true, true, true, false, false),
            (IsSecure("amqps://broker.example"), IsSecure("amqp://127.0.0.1:5672"), IsSecure("amqp://localhost"), IsSecure("amqp://[::1]:5672"), IsSecure("amqp://broker.example", true), IsSecure("amqp://10.0.0.1", true)));
        Assert.Equal((true, true), (IsSecure("amqp://LOCALHOST:5672"), IsSecure("amqp://127.1:5672")));

        // ! .NET's Uri, which the options take, refuses a percent-escaped host as it parses it, so
        // none reaches the adapter to be read decoded (docs/support.md)
        Assert.Throws<UriFormatException>(() =>
        {
            return new Uri("amqp://local%68ost:5672");
        });

        // ! a WebSocket or another scheme is no AMQP 1.0 leg
        Assert.Throws<ArgumentException>(() =>
        {
            return IsSecure("wss://broker.example/amqp");
        });
        Assert.Throws<ArgumentException>(() =>
        {
            return IsSecure("mqtt://127.0.0.1");
        });

        // and an id that is none
        Assert.Throws<ArgumentException>(() =>
        {
            return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = "", Password = Password, Uri = new Uri("amqp://127.0.0.1") });
        });
    }

    [Fact]
    public void Refuses_a_WebSocket_URL_and_a_page_naming_why()
    {
        foreach (var uri in new[] { "ws://broker.example/amqp", "wss://broker.example/amqp" })
        {
            var refused = Assert.Throws<ArgumentException>(() =>
            {
                return new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Uri = new Uri(uri) });
            });

            Assert.StartsWith("an AMQP 1.0 broker is reached by a URL of amqp or amqps naming its host: no open-source RabbitMQ 4 carries AMQP 1.0 over a WebSocket", refused.Message, StringComparison.Ordinal);
            Assert.Equal("options", refused.ParamName);
        }

        // a page has no C# adapter: the TypeScript twin also refuses a runtime without Node
    }

    [Fact(Skip = AmqpFixture.Reason, SkipUnless = nameof(IsBroker))]
    public async Task Carries_a_link_through_RabbitMQ_s_topic_exchange_a_name_s_queue_consumed_by_two_in_turn_spec_15_32()
    {
        await AmqpFixture.Purge("bead.s.interop");
        var first = BrokerAdapterOf((Id, null));
        await using var firstEnd = AdapterEnd.Of(first);
        var second = BrokerAdapterOf(("bob", null));
        await using var secondEnd = AdapterEnd.Of(second);
        var caller = BrokerAdapterOf(("other", null));
        await using var callerEnd = AdapterEnd.Of(caller);
        var (firstHeard, _) = HeardOf(first);
        var (secondHeard, _) = HeardOf(second);
        var (callerHeard, _) = HeardOf(caller);

        foreach (var (adapter, id) in new[] { (first, Id), (second, "bob"), (caller, "other") })
        {
            await adapter.Start().WaitAsync(Patience, Cancelled);
            await adapter.Subscribe(["bead", "i", id]).WaitAsync(Patience, Cancelled);
        }

        await first.Subscribe(Name, new BrokerSubscription { Group = "interop" }).WaitAsync(Patience, Cancelled);
        await second.Subscribe(Name, new BrokerSubscription { Group = "interop" }).WaitAsync(Patience, Cancelled);

        // * two to its name, each to one of its two consumers; an answer to the caller's inbox
        Assert.Equal(BrokerPublished.Taken, await caller.Publish(new BrokerPublication { Topic = Name, Payload = new byte[] { 1 } }).WaitAsync(Patience, Cancelled));
        Assert.Equal(BrokerPublished.Taken, await caller.Publish(new BrokerPublication { Topic = Name, Payload = new byte[] { 2 } }).WaitAsync(Patience, Cancelled));
        await Until(() =>
        {
            return firstHeard.Count + secondHeard.Count == 2;
        });
        Assert.Equal((1, 1), (firstHeard.Count, secondHeard.Count));
        Assert.All(firstHeard.Concat(secondHeard), (message) =>
        {
            Assert.Equal(Name, message.Topic);
            message.Settle();
        });
        Assert.Equal(BrokerPublished.Taken, await first.Publish(new BrokerPublication { Topic = ["bead", "i", "other"], Payload = new byte[] { 3 } }).WaitAsync(Patience, Cancelled));
        await Until(() =>
        {
            return !callerHeard.IsEmpty;
        });
        Assert.Equal("03", Convert.ToHexString(Assert.Single(callerHeard).Payload.Span));

        // and an inbox gone with its connection finds no subscriber
        await second.Stop();
        await AmqpFixture.Gone((["bead.i.bob"], Patience));
        Assert.Equal(BrokerPublished.NoSubscriber, await caller.Publish(new BrokerPublication { Topic = ["bead", "i", "bob"], Payload = new byte[] { 4 } }).WaitAsync(Patience, Cancelled));
        await first.Stop();
        await caller.Stop();
    }

    [Fact]
    public async Task Deletes_its_inbox_through_its_broker_s_management_at_its_stop_once_what_it_was_handed_has_its_outcome_and_before_it_detaches_its_receivers_and_closes_its_connection_spec_15_33()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        await adapter.Subscribe(Name).WaitAsync(Patience, Cancelled);

        // * its publication's outcome and its broker's answer to a deletion held
        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpTransfer && !IsRequestOf(frame, "PUT") && !IsRequestOf(frame, "POST");
        };

        var publishing = adapter.Publish(new BrokerPublication { Topic = PeerInbox, Payload = (byte[])[1] });

        await Until(() =>
        {
            return TransfersTo((connection, "/exchanges/bead/bead.i.peer")).Count == 1;
        });

        var mark = connection.Frames.Count;
        var stopping = adapter.Stop();

        List<ScriptedFrame> Since()
        {
            return [.. connection.Frames.Skip(mark)];
        }

        // none while what it was handed awaits its outcome
        await Task.Delay(100, Cancelled);
        Assert.DoesNotContain(Since(), (frame) =>
        {
            return IsRequestOf(frame, "DELETE");
        });
        await connection.Settle(TransfersTo((connection, "/exchanges/bead/bead.i.peer"))[0], new Accepted());
        Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));

        var (deleted, transfer) = await connection.NextRequest(2);

        Assert.Equal(("DELETE", "/queues/bead.i.ada"), (deleted.Method, deleted.Path));

        // none detached nor closed before its broker deleted it
        await Task.Delay(100, Cancelled);
        Assert.DoesNotContain(Since(), (frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach or AmqpClose;
        });
        await connection.Answer(transfer, ("200", new Map { ["message_count"] = 0UL }));
        await stopping.WaitAsync(Patience, Cancelled);
        await connection.Closed.WaitAsync(Patience, Cancelled);

        // * its receivers detached, its inbox first
        var inbox = connection.LinkOf(InboxQueue);
        var name = connection.LinkOf(NameQueue);

        int DetachOf(ScriptedLink link)
        {
            return Since().FindIndex((frame) =>
            {
                return frame.Performative is global::Amqp.Framing.Detach detach && detach.Handle == link.Handle && frame.Channel == link.Channel;
            });
        }

        Assert.True(DetachOf(inbox) >= 0 && DetachOf(inbox) < DetachOf(name), $"its inbox's DETACH at {DetachOf(inbox)}, its name's at {DetachOf(name)}");
        Assert.Null(Assert.Single(connection.Of<AmqpClose>()).Error);
        Assert.Empty(downs);
    }

    // spec 15.33
    [Fact]
    public async Task Settles_a_stop_of_its_AMQP_link_asked_again_with_the_one_under_way_its_start_refused_meanwhile()
    {
        var adapter = AdapterOf();
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        var connection = await LinkUp((adapter, _script));

        // * its publication's outcome and its broker's answer to a deletion held
        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpTransfer && !IsRequestOf(frame, "PUT") && !IsRequestOf(frame, "POST");
        };

        async Task Refused()
        {
            Assert.Equal("the link of ada is up already", Assert.IsType<InvalidOperationException>(await FailureOf(() =>
            {
                return adapter.Start();
            })).Message);
        }

        var publishing = adapter.Publish(new BrokerPublication { Topic = PeerInbox, Payload = (byte[])[1] });

        await Until(() =>
        {
            return TransfersTo((connection, "/exchanges/bead/bead.i.peer")).Count == 1;
        });

        // * asked again as it drains, then as it awaits its inbox's deletion
        var stopping = adapter.Stop();
        var draining = adapter.Stop();

        await Refused();
        await connection.Settle(TransfersTo((connection, "/exchanges/bead/bead.i.peer"))[0], new Accepted());
        Assert.Equal(BrokerPublished.Taken, await publishing.WaitAsync(Patience, Cancelled));
        var (_, transfer) = await connection.NextRequest(2);
        var deleting = adapter.Stop();

        await Refused();
        await Task.Delay(100, Cancelled);
        Assert.Equal((false, false, false), (stopping.IsCompleted, draining.IsCompleted, deleting.IsCompleted));

        await connection.Answer(transfer, ("200", new Map { ["message_count"] = 0UL }));
        await Task.WhenAll(stopping, draining, deleting).WaitAsync(Patience, Cancelled);
        await connection.Closed.WaitAsync(Patience, Cancelled);

        // * one deletion and one CLOSE for the three
        Assert.Single(connection.Frames, (frame) =>
        {
            return IsRequestOf(frame, "DELETE");
        });
        Assert.Null(Assert.Single(connection.Of<AmqpClose>()).Error);
        Assert.Empty(downs);

        _script.Holding = (_) =>
        {
            return false;
        };
        await LinkUp((adapter, _script));
        Assert.True(adapter.IsLinked);
    }

    // spec 15.33
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Settles_a_stop_of_its_AMQP_link_asked_again_with_the_one_under_way_though_its_start_or_its_inbox_is_given_up_meanwhile(bool isLinked)
    {
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromSeconds(2) };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var (_, downs) = HeardOf(adapter);
        using var giving = new CancellationTokenSource();

        // * what its link asks, what it was handed and its CLOSE held, each END answered: what is given
        // up fails well before its stop's bound
        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpClose || (isLinked ? frame.Performative is AmqpTransfer : frame.Performative is Attach);
        };

        Task asked;

        if (isLinked)
        {
            var connection = await Started((adapter, _script));
            var publishing = FailureOf(() =>
            {
                return adapter.Publish(new BrokerPublication { Topic = PeerInbox, Payload = (byte[])[1] });
            });

            LateFailures.Observe(publishing);
            asked = adapter.Subscribe(Inbox, new BrokerSubscription { CancellationToken = giving.Token });
            await connection.NextRequest();
        }
        else
        {
            asked = adapter.Start(new BrokerStart { CancellationToken = giving.Token });
            await (await _script.Connection()).Next((frame) =>
            {
                return frame.Performative is Attach;
            });
        }

        var first = adapter.Stop();

        await giving.CancelAsync();
        // * whichever is told, its token or its stop
        Assert.NotNull(await FailureOf(() =>
        {
            return asked;
        }));

        var second = adapter.Stop();
        var refused = await Record.ExceptionAsync(() =>
        {
            return adapter.Start().WaitAsync(Patience, Cancelled);
        });

        // ! read once: a start given up leaves the first stop its CLOSE to wait for, while an inbox given
        // up ends a connection that may read closed as that stop wakes, which then settles at once and
        // leaves the start free to succeed
        var isUnderWay = !first.IsCompleted;

        if (!isLinked)
        {
            Assert.Equal((true, false), (isUnderWay, second.IsCompleted));
        }

        if (isUnderWay)
        {
            Assert.Equal("the link of ada is up already", Assert.IsType<InvalidOperationException>(refused).Message);
        }

        await Task.WhenAll(first, second).WaitAsync(Patience, Cancelled);
        Assert.Empty(downs);
    }

    // spec 15.33
    [Fact]
    public async Task Ends_the_connection_of_its_AMQP_link_once_its_broker_leaves_its_start_or_its_CLOSE_unanswered_5_seconds_later_at_most()
    {
        // ! past the 5 seconds, and far under its idle-time-out
        var within = TimeSpan.FromSeconds(8);

        static async Task Ended(System.Net.Sockets.TcpClient peer)
        {
            try
            {
                while (await peer.GetStream().ReadAsync(new byte[1_024], Cancelled) > 0)
                {
                }
            }
            catch (IOException)
            {
                // * reset, an end all the same
            }
        }

        // * its broker takes each connection and says nothing
        using var silent = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);

        silent.Start();

        var unanswered = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(500), Uri = new Uri($"amqp://127.0.0.1:{((IPEndPoint)silent.LocalEndpoint).Port}") };
        });
        var peers = new List<System.Net.Sockets.TcpClient>();

        try
        {
            for (var start = 0; start < 3; start += 1)
            {
                var failing = FailureOf(() =>
                {
                    return unanswered.Start();
                });

                peers.Add(await silent.AcceptTcpClientAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled));
                Assert.Equal("the link of ada had no OPEN and no sessions within 500 ms, its connectTimeout", Assert.IsType<TimeoutException>(await failing).Message);
            }

            await Task.WhenAll(peers.Select(Ended)).WaitAsync(within, Cancelled);
        }
        finally
        {
            foreach (var peer in peers)
            {
                peer.Dispose();
            }
        }

        // * its CLOSE unanswered at its stop
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(500) };
        });
        var connection = await LinkUp((adapter, _script));

        _script.Holding = (frame) =>
        {
            return frame.Performative is AmqpClose;
        };
        await adapter.Stop().WaitAsync(Patience, Cancelled);
        await connection.Closed.WaitAsync(within, Cancelled);
    }

    // spec 15.39; decision 0003
    [Fact]
    public async Task Presents_its_client_certificate_at_each_AMQP_1_0_link_and_holds_its_key_until_that_link_s_end_alone()
    {
        // * the script takes no link without a certificate
        await using var secured = AmqpScript.Start(Certificate.Value);
        var adapter = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Tls = CertifiedOf(true), Uri = secured.Uri });
        await using var adapterEnd = AdapterEnd.Of(adapter);

        X509Certificate2 KeyOf(AmqpBrokerAdapter linked)
        {
            var link = typeof(AmqpBrokerAdapter).GetField("_link", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(linked)!;

            return ((TlsCredentials)link.GetType().GetProperty("Tls")!.GetValue(link)!).Certificates![0];
        }

        async Task LetGoOf(X509Certificate2 certificate)
        {
            await Until(() =>
            {
                return LetGoCertificate.Is(certificate);
            });
            Assert.True(LetGoCertificate.Is(certificate));
        }

        for (var link = 0; link < 3; link += 1)
        {
            var connection = await Started((adapter, secured));
            var key = KeyOf(adapter);

            Assert.NotNull(connection.ClientCertificate);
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
        var stopped = new AmqpBrokerAdapter(new AmqpBrokerAdapterOptions { Id = Id, Tls = CertifiedOf(true), Uri = new Uri($"amqps://127.0.0.1:{((IPEndPoint)silent.LocalEndpoint).Port}") });
        await using var stoppedEnd = AdapterEnd.Of(stopped);
        var starting = FailureOf(() =>
        {
            return stopped.Start();
        });
        using var peer = await silent.AcceptTcpClientAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled);

        Assert.NotEqual(0, await peer.GetStream().ReadAsync(new byte[1], Cancelled).AsTask().WaitAsync(Patience, Cancelled));
        var held = KeyOf(stopped);

        await stopped.Stop().WaitAsync(Patience, Cancelled);
        Assert.IsType<IOException>(await starting);
        await LetGoOf(held);
    }

    [Fact(Skip = AmqpFixture.Reason, SkipUnless = nameof(IsBroker))]
    public async Task Finds_no_subscriber_for_a_parcel_to_its_inbox_once_its_stop_settled_its_broker_having_deleted_it_spec_15_21_15_33()
    {
        var adapter = BrokerAdapterOf(("other", null));
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var caller = BrokerAdapterOf(("coming", null));
        await using var callerEnd = AdapterEnd.Of(caller);
        string[] inbox = ["bead", "i", "other"];

        await caller.Start().WaitAsync(Patience, Cancelled);

        // * at once after each stop, as the race the stop closes was
        for (var round = 0; round < 5; round++)
        {
            await adapter.Start().WaitAsync(Patience, Cancelled);
            await adapter.Subscribe(inbox).WaitAsync(Patience, Cancelled);
            await adapter.Stop().WaitAsync(Patience, Cancelled);
            Assert.Equal(BrokerPublished.NoSubscriber, await caller.Publish(new BrokerPublication { Topic = inbox, Payload = (byte[])[(byte)round] }).WaitAsync(Patience, Cancelled));
        }

        await caller.Stop();
    }

    // spec 15.24
    [Fact]
    public async Task Sends_what_waits_on_its_link_credit_before_its_stop_s_close_within_its_connectTimeout_and_fails_what_has_not_gone_by_then()
    {
        _script.SenderCredit = 1;

        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var adapter = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(1_000), Platform = clock };
        });
        await using var adapterEnd = AdapterEnd.Of(adapter);
        var connection = await LinkUp((adapter, _script));
        var published = Enumerable.Range(1, 3).Select((each) =>
        {
            return adapter.Publish(new BrokerPublication { Topic = PeerInbox, Payload = new byte[] { (byte)each } });
        }).ToList();

        await Until(() =>
        {
            return TransfersTo((connection, "/exchanges/bead/bead.i.peer")).Count > 0;
        });

        var mark = connection.Frames.Count;
        var stopping = adapter.Stop();

        // * its stop waits for what it was handed, its credit given late, then ends its link
        Assert.Contains(TimeSpan.FromMilliseconds(1_000), await clock.UntilArmed(TimeSpan.FromMilliseconds(1_000), Patience));
        await clock.Advance(TimeSpan.FromMilliseconds(700));
        Assert.False(stopping.IsCompleted);
        Assert.Single(TransfersTo((connection, "/exchanges/bead/bead.i.peer")));
        Assert.Empty(connection.Of<AmqpClose>());

        var parcels = connection.Links.First((link) =>
        {
            return link.Name.StartsWith("parcels", StringComparison.Ordinal);
        });

        await connection.Credit((parcels, 2));
        await stopping.WaitAsync(Patience, Cancelled);
        await connection.Closed.WaitAsync(Patience, Cancelled);
        Assert.Equal(Enumerable.Repeat(BrokerPublished.Taken, 3), await Task.WhenAll(published).WaitAsync(Patience, Cancelled));
        Assert.Equal(
            ["01", "02", "03"],
            TransfersTo((connection, "/exchanges/bead/bead.i.peer")).Select((transfer) =>
            {
                return Convert.ToHexString((byte[])transfer.Message.Body);
            }));

        // * each transfer before any end its stop sent
        var frames = connection.Frames.Skip(mark).ToList();
        var lastTransfer = frames.FindLastIndex((frame) =>
        {
            return frame.Performative is AmqpTransfer && !IsRequestOf(frame, "PUT") && !IsRequestOf(frame, "POST") && !IsRequestOf(frame, "DELETE");
        });

        Assert.True(lastTransfer < frames.FindIndex((frame) =>
        {
            return frame.Performative is global::Amqp.Framing.Detach or AmqpEnd or AmqpClose;
        }));

        // * past its connectTimeout, what has not gone fails, and its link ends with no error all the
        // same
        var bounded = AdapterOf((options) =>
        {
            return options with { ConnectTimeout = TimeSpan.FromMilliseconds(1_000), Platform = clock };
        });
        await using var boundedEnd = AdapterEnd.Of(bounded);
        var held = await LinkUp((bounded, _script));
        var sent = bounded.Publish(new BrokerPublication { Topic = PeerInbox, Payload = (byte[])[4] });

        await sent.WaitAsync(Patience, Cancelled);

        var waiting = bounded.Publish(new BrokerPublication { Topic = PeerInbox, Payload = (byte[])[5] });

        var stoppingBounded = bounded.Stop();

        Assert.Contains(TimeSpan.FromMilliseconds(1_000), await clock.UntilArmed(TimeSpan.FromMilliseconds(1_000), Patience));
        await clock.Advance(TimeSpan.FromMilliseconds(999));
        Assert.False(stoppingBounded.IsCompleted);
        Assert.Empty(held.Of<AmqpClose>());
        await clock.Advance(TimeSpan.FromMilliseconds(1));
        await stoppingBounded.WaitAsync(Patience, Cancelled);
        Assert.Equal("the link of ada stopped", Assert.IsType<IOException>(await FailureOf(() =>
        {
            return waiting;
        })).Message);
        await held.Closed.WaitAsync(Patience, Cancelled);
        Assert.Null(Assert.Single(held.Of<AmqpClose>()).Error);
        Assert.Single(TransfersTo((held, "/exchanges/bead/bead.i.peer")));
    }

    [Fact(Skip = AmqpFixture.Reason, SkipUnless = nameof(IsBroker))]
    public async Task An_OPEN_that_comes_during_a_participant_s_stop_waits_in_its_name_s_queue_and_is_answered_at_its_next_link_spec_15_21_15_38()
    {
        // * the stopping participant a round trip of 300 ms away, so that its broker hands it the OPEN
        // before it read its DETACH
        await using var relay = LinkRelay.To(AmqpFixture.Url, TimeSpan.FromMilliseconds(150));
        await using var serving = new BrokerParticipant(BrokerAdapterOf(("other", relay)));
        await using var calling = new BrokerParticipant(BrokerAdapterOf(("coming", null)));
        var reported = new ConcurrentQueue<string>();
        var opened = 0;

        serving.Error += (reason) =>
        {
            reported.Enqueue(reason.Message);
        };

        // * what earlier runs left in the name's queue purged
        await AmqpFixture.Purge("bead.s.interop");

        try
        {
            var server = serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });

            server.Connection += (_) =>
            {
                Interlocked.Increment(ref opened);
            };
            await server.Start().WaitAsync(RelayedPatience, Cancelled);

            // * a connection it holds, whose CLOSE its stop sends and awaits a round trip
            await using var holding = calling.Client();
            var closes = new ConcurrentQueue<bool>();

            holding.Close += (isClean, _) =>
            {
                closes.Enqueue(isClean);
            };
            await holding.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled }).WaitAsync(Patience, Cancelled);
            await Until(() =>
            {
                return Volatile.Read(ref opened) == 1;
            });

            // * an OPEN published as its stop lets its name go: its receiver hands it nothing, and it
            // goes back to its name's queue, where its connect waits
            var stopping = serving.Stop();
            await using var client = calling.Client();
            var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(15), CancellationToken = Cancelled });

            await stopping.WaitAsync(Patience, Cancelled);
            await Task.Delay(500, Cancelled);
            Assert.Equal((false, 1), (connecting.IsCompleted, Volatile.Read(ref opened)));
            Assert.Equal([false], closes);

            // * its next link serves the name, and takes it, its third leg a round trip later
            await serving.Start().WaitAsync(RelayedPatience, Cancelled);
            await connecting.WaitAsync(TimeSpan.FromSeconds(15), Cancelled);
            await Until(() =>
            {
                return Volatile.Read(ref opened) == 2;
            });
            Assert.Equal(2, Volatile.Read(ref opened));
            Assert.Empty(reported);
            await client.CloseConnection();
        }
        finally
        {
            await AmqpFixture.Purge("bead.s.interop");
        }
    }

    // a caller's context that runs what is posted to it once a task ended
    private sealed class Behind(Task ended) : SynchronizationContext
    {
        public override void Post(SendOrPostCallback d, object? state)
        {
            _ = ended.ContinueWith(
                (_) =>
                {
                    d(state);
                },
                CancellationToken.None,
                TaskContinuationOptions.None,
                TaskScheduler.Default);
        }
    }
}
