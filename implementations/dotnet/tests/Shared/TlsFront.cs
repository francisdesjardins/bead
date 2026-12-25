using System.Collections.Concurrent;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;

// * the PKI it reads is Pki.cs's, which every project linking this file links too
[assembly: AssemblyFixture(typeof(Bead.Tests.TlsStore))]

namespace Bead.Tests;

/// <summary>
/// The user's CA store of Windows, into which the platform writes the intermediates a client
/// presents by a context: its PKI's intermediate let go of by thumbprint, before the first test of
/// the first assembly in and after the last test of the last assembly out, so that no run judges a
/// chain by what another left. Nothing on any other platform, whose store the platform leaves alone.
/// </summary>
internal sealed class TlsStore : IDisposable
{
    // ! the store is the user's, and `dotnet test --solution` runs the WebSocket and HTTP assemblies
    // at once: a clean by one while the other's client is between its context and its handshake
    // leaves that client presenting its leaf alone, which its server refuses. So each assembly counts
    // itself in a semaphore of the user's session, and only an assembly that finds no other in it
    // cleans, under a mutex of the same session
    private const string Name = @"Local\Bead.Tests.TlsStore";

    private readonly Mutex? _turn;
    private readonly Semaphore? _assemblies;

    public TlsStore()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        _turn = new Mutex(false, $"{Name}.Turn");
        _assemblies = new Semaphore(0, int.MaxValue, $"{Name}.Assemblies");
        Take(_turn);

        try
        {
            if (!IsAnyIn(_assemblies))
            {
                Clean();
            }

            _assemblies.Release();
        }
        finally
        {
            _turn.ReleaseMutex();
        }
    }

    public void Dispose()
    {
        if (_turn is null || _assemblies is null)
        {
            return;
        }

        Take(_turn);

        try
        {
            _assemblies.WaitOne(0);

            if (!IsAnyIn(_assemblies))
            {
                Clean();
            }
        }
        finally
        {
            _turn.ReleaseMutex();
            _turn.Dispose();
            _assemblies.Dispose();
        }
    }

    // the mutex taken, from a process that ended holding it too
    private static void Take(Mutex turn)
    {
        try
        {
            turn.WaitOne();
        }
        catch (AbandonedMutexException)
        {
            // taken all the same
        }
    }

    // whether another assembly counts itself in, its count left as it was
    private static bool IsAnyIn(Semaphore assemblies)
    {
        if (!assemblies.WaitOne(0))
        {
            return false;
        }

        assemblies.Release();

        return true;
    }

    private static void Clean()
    {
        using var intermediate = X509Certificate2.CreateFromPem(Pki.Read("intermediate.pem"));
        using var store = new X509Store(StoreName.CertificateAuthority, StoreLocation.CurrentUser);

        store.Open(OpenFlags.ReadWrite);

        foreach (var found in store.Certificates.Find(X509FindType.FindByThumbprint, intermediate.Thumbprint, false))
        {
            using (found)
            {
                store.Remove(found);
            }
        }
    }
}

/// <summary>What a client's failed handshake says, along its causes.</summary>
internal static class TlsRefusals
{
    /// <summary>
    /// The messages of the <see cref="AuthenticationException"/>s along a failure's causes and an
    /// aggregate's, so that a twin tells a certificate refused for its name,
    /// <c>RemoteCertificateNameMismatch</c>, from any other failure.
    /// </summary>
    public static IReadOnlyList<string> Of(Exception? failure)
    {
        return failure switch
        {
            null => [],
            AggregateException aggregate => [.. aggregate.InnerExceptions.SelectMany(Of)],
            AuthenticationException authentication => [authentication.Message, .. Of(authentication.InnerException)],
            _ => Of(failure.InnerException),
        };
    }
}

/// <summary>How a <see cref="TlsFront"/> takes TLS.</summary>
internal sealed record TlsFrontOptions
{
    /// <summary>
    /// The certificate it serves, of the PKI: <c>server</c> unless told, <c>stranger-server</c>, or
    /// <c>named-server</c> or <c>addressed-server</c>, which name <c>localhost</c> alone and
    /// <c>127.0.0.1</c> alone.
    /// </summary>
    public string Serving { get; init; } = "server";

    /// <summary>Whether it requires a client certificate under the PKI's root, or asks for none.</summary>
    public bool IsRequiring { get; init; } = true;

    /// <summary>The highest TLS version it speaks, and the one it speaks: TLS 1.3 unless told.</summary>
    public SslProtocols Protocol { get; init; } = SslProtocols.Tls13;
}

/// <summary>
/// The TLS front of the twins of spec 15.39, a small local proxy: it listens on the loopback, takes
/// TLS under a certificate of the PKI, requires a client certificate under its root, or asks for
/// none, and pipes the bytes to a plain transport server's port. It resumes no session, so each
/// connect is judged by a handshake of its own. It selects no application protocol, and records the
/// server name of each ClientHello, the connections it piped and those that ended.
/// </summary>
internal sealed class TlsFront : IAsyncDisposable
{
    private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
    private readonly X509Certificate2 _certificate;
    private readonly X509Certificate2 _root;
    private readonly (int Port, TlsFrontOptions Options) _behind;
    private readonly CancellationTokenSource _stopped = new();
    private readonly List<Task> _pipes = [];
    private readonly ConcurrentQueue<string> _serverNames = new();
    // how many of its connections ended, and who waits on a count of them
    private readonly List<(int Count, TaskCompletionSource Done)> _waiting = [];
    private readonly Task _accepting;
    private int _piped;
    private int _ended;

    private TlsFront((int Port, TlsFrontOptions Options) behind)
    {
        _behind = behind;
        _certificate = Pki.Serving(behind.Options.Serving);
        _root = X509Certificate2.CreateFromPem(Pki.Read("root.pem"));
        _listener.Start();
        _accepting = Accept();
    }

    /// <summary>The port it listens on, on 127.0.0.1.</summary>
    public int Port
    {
        get
        {
            return ((IPEndPoint)_listener.LocalEndpoint).Port;
        }
    }

    /// <summary>The server name of each ClientHello that sent one, as it came.</summary>
    public IReadOnlyList<string> ServerNames
    {
        get
        {
            return [.. _serverNames];
        }
    }

    /// <summary>
    /// How many of its connections sent bytes past their handshake, piped to the plain server: under
    /// TLS 1.3 a server's handshake completes before its client judges the certificate, so a
    /// handshake completed tells no request came.
    /// </summary>
    public int Piped
    {
        get
        {
            return Volatile.Read(ref _piped);
        }
    }

    /// <summary>Completes once <paramref name="count"/> of the connections it accepted have ended.</summary>
    public Task Ended(int count)
    {
        lock (_waiting)
        {
            if (count <= _ended)
            {
                return Task.CompletedTask;
            }

            var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            _waiting.Add((count, done));

            return done.Task;
        }
    }

    /// <summary>A front before the plain server listening on 127.0.0.1 at <paramref name="port"/>.</summary>
    public static TlsFront Start(int port, TlsFrontOptions? options = null)
    {
        return new TlsFront((port, options ?? new TlsFrontOptions()));
    }

    public async ValueTask DisposeAsync()
    {
        await _stopped.CancelAsync();

        // ! its accept loop first: a listener stopped between two accepts fails the next with a
        // NullReferenceException
        try
        {
            await _accepting;
        }
        catch (Exception)
        {
            // asked to stop
        }

        _listener.Stop();

        Task[] pipes;

        lock (_pipes)
        {
            pipes = [.. _pipes];
        }

        await Task.WhenAll(pipes);
        _certificate.Dispose();
        _root.Dispose();
        _stopped.Dispose();
    }

    private async Task Accept()
    {
        while (!_stopped.IsCancellationRequested)
        {
            var accepted = await _listener.AcceptTcpClientAsync(_stopped.Token);

            lock (_pipes)
            {
                _pipes.Add(Pipe(accepted));
            }
        }
    }

    // what its client sends, piped on to the plain server, its connection counted once its first bytes came
    private async Task Outward((SslStream From, Stream To) pipe, CancellationToken cancellationToken)
    {
        var buffer = new byte[16_384];
        var count = await pipe.From.ReadAsync(buffer, cancellationToken);

        if (count == 0)
        {
            return;
        }

        Interlocked.Increment(ref _piped);
        await pipe.To.WriteAsync(buffer.AsMemory(0, count), cancellationToken);
        await pipe.From.CopyToAsync(pipe.To, cancellationToken);
    }

    // one connection: its handshake judged, then its bytes piped both ways until either end closes
    private async Task Pipe(TcpClient accepted)
    {
        var (port, options) = _behind;
        var policy = new X509ChainPolicy { TrustMode = X509ChainTrustMode.CustomRootTrust, RevocationMode = X509RevocationMode.NoCheck };

        policy.CustomTrustStore.Add(_root);

        var serving = new SslServerAuthenticationOptions
        {
            AllowTlsResume = false,
            CertificateChainPolicy = policy,
            ClientCertificateRequired = options.IsRequiring,
            EnabledSslProtocols = options.Protocol,
            RemoteCertificateValidationCallback = (_, _, _, errors) =>
            {
                return !options.IsRequiring || errors == SslPolicyErrors.None;
            },
            ServerCertificate = _certificate,
        };

        using (accepted)
        await using (var tls = new SslStream(accepted.GetStream(), false))
        {
            try
            {
                // * read from the ClientHello before a certificate is picked, the one it serves either way
                await tls.AuthenticateAsServerAsync(
                    (_, hello, _, _) =>
                    {
                        if (hello.ServerName.Length > 0)
                        {
                            _serverNames.Enqueue(hello.ServerName);
                        }

                        return ValueTask.FromResult(serving);
                    },
                    null,
                    _stopped.Token);

                using var behind = new TcpClient();

                await behind.ConnectAsync(IPAddress.Loopback, port, _stopped.Token);

                await using var plain = behind.GetStream();
                using var ending = CancellationTokenSource.CreateLinkedTokenSource(_stopped.Token);
                var outward = Outward((tls, plain), ending.Token);
                var inward = plain.CopyToAsync(tls, ending.Token);

                await Task.WhenAny(outward, inward);
                await ending.CancelAsync();
                await Task.WhenAll(outward, inward).ContinueWith((_) => { }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            }
            catch (Exception)
            {
                // a handshake refused, or an end gone: the connection closes
            }
        }

        // * its socket closed, whether its handshake completed or not
        lock (_waiting)
        {
            _ended += 1;

            foreach (var (count, done) in _waiting.Where((each) =>
            {
                return each.Count <= _ended;
            }).ToList())
            {
                done.TrySetResult();
                _waiting.Remove((count, done));
            }
        }
    }
}
