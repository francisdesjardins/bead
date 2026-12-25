using System.Collections.Concurrent;
using System.Collections.Frozen;

namespace Bead;

/// <summary>
/// One server transport over several (spec 15.14), so one server — its router, its admission, its
/// sessions, its services, each offered once — takes its connections from each: an in-memory
/// transport beside a WebSocket one, say, as the TypeScript side's <c>joinTransports</c>. Each
/// handle is the one its transport drew, and the join refuses, as it is built, two transports of
/// one type, whose handles might be one; each connection's flags, its sending, its closing, its
/// pause, its resume and the procedures it takes are asked of the transport that drew it, known by its handle's type. Each transport's events are
/// told on, with its handle, in the order that transport told them, each listener within the
/// join's guard; its stop stops every one, and settles once all have; its gauges are their sum. It
/// starts nothing: an application starts each transport it joined, at its own address, and the
/// join serves no port of its own, one port for two coming from a proxy in front of them.
/// </summary>
public sealed class JoinedServerTransport : IServerTransport, IAsyncDisposable
{
    // constants

    // what every handle begins with, its type then a semicolon (spec 15.1)
    private const string TypePrefix = "type=";

    private readonly IReadOnlyList<IServerTransport> _transports;
    private readonly TimeProvider _clock;
    // each transport by the type its handles begin with
    private readonly FrozenDictionary<string, IServerTransport> _byType;
    // how its events are told: what a listener throws is reported through Error, with its connection
    private readonly ListenerGuard _listeners;
    // each transport's connections as its events told them, what it is counted by when it counts
    // nothing itself
    private readonly IReadOnlyList<ConcurrentDictionary<string, bool>> _told;
    // whether any of its transports names the procedures its connections take, asked once
    private readonly bool _namesProcedures;
    private readonly Lock _disposeGate = new();
    // its dispose, which every later one shares
    private Task? _disposed;

    /// <summary>
    /// A join of <paramref name="transports"/>, each told on from now. It is refused for the first
    /// of its rules any transport breaks, each judged over every transport before the next (spec
    /// 15.14): none, an <see cref="ArgumentException"/>; one that is null, an
    /// <see cref="ArgumentNullException"/>; then, each an <see cref="ArgumentException"/>, one that
    /// names no type, as a join names none; two of one type, the first type given again named; one
    /// on a clock other than the first's. Each transport's type is read once, in order, and only then
    /// each one's clock; what a transport throws as it is read reaches the caller as thrown.
    /// </summary>
    public JoinedServerTransport(IReadOnlyList<IServerTransport> transports)
    {
        ArgumentNullException.ThrowIfNull(transports);

        if (transports.Count == 0)
        {
            throw new ArgumentException("a join takes one transport at least", nameof(transports));
        }

        foreach (var transport in transports)
        {
            ArgumentNullException.ThrowIfNull(transport, nameof(transports));
        }

        // ! each rule is judged over every transport before the next, so a refusal for a later rule
        // tells that every earlier one holds (spec 15.14); each type is read once, then each clock
        var types = transports.Select((transport) =>
        {
            return transport.Type;
        }).ToArray();

        var named = Array.ConvertAll(types, (type) =>
        {
            return type ?? throw new ArgumentException("a join takes transports that name the type of their handles, never a join", nameof(transports));
        });

        var byType = new Dictionary<string, IServerTransport>(StringComparer.Ordinal);

        foreach (var (transport, type) in transports.Zip(named))
        {
            // ! a handle tells two types apart, never two transports of one type, whose ranks each
            // count from 1 (decision 0025)
            if (!byType.TryAdd(type, transport))
            {
                throw new ArgumentException($"a join takes one transport of each type: two are {type}, whose handles might be one", nameof(transports));
            }
        }

        var clocks = transports.Select((transport) =>
        {
            return transport.Clock;
        }).ToArray();

        if (clocks.Any((clock) =>
        {
            return !ReferenceEquals(clock, clocks[0]);
        }))
        {
            throw new ArgumentException("a join's transports run on one clock", nameof(transports));
        }

        _clock = clocks[0];
        _transports = [.. transports];
        _byType = byType.ToFrozenDictionary(StringComparer.Ordinal);
        _namesProcedures = _transports.Any((transport) =>
        {
            return transport.NamesProcedures();
        });
        _listeners = new ListenerGuard((reason, connectionHandle) =>
        {
            ListenerGuard.TellError(Error, (reason, connectionHandle ?? ""));
        });

        _told = [.. _transports.Select((_) =>
        {
            return new ConcurrentDictionary<string, bool>(StringComparer.Ordinal);
        })];

        foreach (var (transport, told) in _transports.Zip(_told))
        {
            // counted before the join's listeners hear of it, so a gauge they read holds it
            transport.Connection += (connectionHandle) =>
            {
                told.TryAdd(connectionHandle, true);
            };
            transport.Close += (_, connectionHandle) =>
            {
                told.TryRemove(connectionHandle, out _);
            };
            transport.Connection += (connectionHandle) =>
            {
                _listeners.Tell(Connection, connectionHandle);
            };
            transport.Message += (message, connectionHandle) =>
            {
                _listeners.Tell(Message, (message, connectionHandle));
            };
            transport.Close += (isClean, connectionHandle) =>
            {
                _listeners.Tell(Close, (isClean, connectionHandle));
            };
            transport.Listen += (isHeld, connectionHandle) =>
            {
                _listeners.Tell(Listen, (isHeld, connectionHandle));
            };
            transport.Refusal += (refusal) =>
            {
                _listeners.Tell(Refusal, refusal);
            };

            // ! told on as it came, outside the report of a listener's throw, within a guard that
            // drops what a listener of Error throws: reported, it would tell the event that threw
            // (spec 15.1)
            transport.Error += (reason, connectionHandle) =>
            {
                ListenerGuard.TellError(Error, (reason, connectionHandle));
            };
        }
    }

    /// <inheritdoc/>
    public event Action<string>? Connection;

    /// <inheritdoc/>
    public event Action<TransportMessage, string>? Message;

    /// <inheritdoc/>
    public event Action<bool, string>? Close;

    /// <summary>Each listen its transports tell, held or ended, with its handle (spec 13.7).</summary>
    public event Action<bool, string>? Listen;

    /// <summary>Each refusal its transports judge of their own (spec 15.1), as each told it.</summary>
    public event Action<TransportServerRefusal>? Refusal;

    /// <summary>
    /// What went wrong on a connection of any of its transports, as each told it, and what a
    /// listener of the join's own events threw, the join going on as if it returned (spec 15.1).
    /// </summary>
    public event Action<Exception, string>? Error;

    /// <summary>None: its handles are of several types, its transports'.</summary>
    public string? Type
    {
        get
        {
            return null;
        }
    }

    /// <summary>What the stack built on it runs on: the one clock of its transports.</summary>
    public TimeProvider Clock
    {
        get
        {
            return _clock;
        }
    }

    /// <summary>The transports it joins, in the order it was given them.</summary>
    public IReadOnlyList<IServerTransport> Transports
    {
        get
        {
            return _transports;
        }
    }

    /// <inheritdoc/>
    public Task Send(TransportMessage message, string connectionHandle)
    {
        return OwnerOf(connectionHandle)?.Send(message, connectionHandle) ?? Task.CompletedTask;
    }

    /// <summary>Whether a connection carries both ways, as the transport that drew it says; none for a handle none of them drew.</summary>
    public bool IsTwoWay(string connectionHandle)
    {
        return OwnerOf(connectionHandle)?.IsTwoWay(connectionHandle) ?? false;
    }

    /// <summary>
    /// Whether a connection carries a credential toward its client, as the transport that drew it
    /// says; none for a handle none of them drew.
    /// </summary>
    public bool CarriesCredential(string connectionHandle)
    {
        return OwnerOf(connectionHandle)?.CarriesCredential(connectionHandle) ?? false;
    }

    /// <summary>Whether a connection is secure, as the transport that drew it says; none for a handle none of them drew.</summary>
    public bool IsSecure(string connectionHandle)
    {
        return OwnerOf(connectionHandle)?.IsSecure(connectionHandle) ?? false;
    }

    /// <summary>
    /// Whether any of its transports names the procedures its connections take (spec 9.11), asked of
    /// each once, as the join is built.
    /// </summary>
    public bool NamesProcedures()
    {
        return _namesProcedures;
    }

    /// <summary>
    /// Whether a connection takes a procedure, as the transport that drew it says (spec 9.11, 15.14);
    /// none for a handle none of them drew.
    /// </summary>
    public bool TakesProcedure(string connectionHandle, ProcedureAddress address)
    {
        return OwnerOf(connectionHandle)?.TakesProcedure(connectionHandle, address) ?? false;
    }

    /// <summary>
    /// Pauses a connection on the transport that drew it, by its handle's type, unique within a join
    /// (spec 15.12, 15.14); nothing for a handle none of them drew.
    /// </summary>
    public void Pause(string connectionHandle)
    {
        // ! the drawing transport's own pair, which takes no lock it holds while it tells
        OwnerOf(connectionHandle)?.Pause(connectionHandle);
    }

    /// <summary>Resumes a connection on the transport that drew it, as <see cref="Pause"/> pauses it.</summary>
    public void Resume(string connectionHandle)
    {
        OwnerOf(connectionHandle)?.Resume(connectionHandle);
    }

    /// <summary>Closes a connection through the transport that drew it; false when none holds it.</summary>
    public Task<bool> CloseConnection(string connectionHandle)
    {
        return OwnerOf(connectionHandle)?.CloseConnection(connectionHandle) ?? Task.FromResult(false);
    }

    /// <summary>Stops every transport it joined, and settles once all have, with what each threw.</summary>
    public Task Shutdown()
    {
        // ! each asked within a task of its own: one that throws as it is asked stops no other
        return Task.WhenAll(_transports.Select(async (transport) =>
        {
            await transport.Shutdown();
        }));
    }

    /// <summary>
    /// What its transports hold, summed: each count and each ceiling added by its name, the
    /// connections any of them keeps anything for, and all they found that should never be; one
    /// that counts nothing counted by its connections, as its events told them.
    /// </summary>
    public Gauges Gauges()
    {
        var parts = _transports.Zip(_told).Select((pair) =>
        {
            var (transport, told) = pair;
            var handles = told.Keys;

            return transport.Gauges() ?? Bead.Gauges.Of(new Dictionary<string, long> { ["connections"] = handles.Count }, handles);
        }).ToList();

        var counts = new Dictionary<string, long>(StringComparer.Ordinal);
        var ceilings = new Dictionary<string, long>(StringComparer.Ordinal);

        foreach (var part in parts)
        {
            foreach (var (name, count) in part.Counts)
            {
                counts[name] = counts.GetValueOrDefault(name) + count;
            }

            foreach (var (name, ceiling) in part.Ceilings)
            {
                ceilings[name] = ceilings.GetValueOrDefault(name) + ceiling;
            }
        }

        return new Gauges
        {
            Anomalies = [.. parts.SelectMany((part) =>
            {
                return part.Anomalies;
            })],
            Ceilings = ceilings.ToFrozenDictionary(StringComparer.Ordinal),
            ConnectionHandles = parts.SelectMany((part) =>
            {
                return part.ConnectionHandles;
            }).ToFrozenSet(StringComparer.Ordinal),
            Counts = counts.ToFrozenDictionary(StringComparer.Ordinal),
        };
    }

    /// <summary>
    /// Disposes every transport it joined, each one's dispose final, a start after it its
    /// application's misuse (decision 0003); one that disposes nothing is stopped. It settles once
    /// all have, with the first of what they threw. A transport whose own dispose awaits its join's
    /// waits on itself. A later dispose settles with the first and gives its outcome.
    /// </summary>
    public ValueTask DisposeAsync()
    {
        var disposing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        lock (_disposeGate)
        {
            if (_disposed is { } shared)
            {
                return new ValueTask(shared);
            }

            _disposed = disposing.Task;
        }

        _ = Disposing(disposing);

        return new ValueTask(disposing.Task);
    }

    // its dispose's body, run once, outside its gate: what it gives settles every dispose
    private async Task Disposing(TaskCompletionSource disposed)
    {
        try
        {
            // ! each asked within a task of its own, as its stop asks them
            await Task.WhenAll(_transports.Select(async (transport) =>
            {
                await (transport is IAsyncDisposable disposable ? disposable.DisposeAsync().AsTask() : transport.Shutdown());
            }));
            disposed.SetResult();
        }
        catch (Exception reason)
        {
            disposed.SetException(reason);
        }
    }

    // the transport that drew a handle, by the type it begins with; none for one of another type
    private IServerTransport? OwnerOf(string connectionHandle)
    {
        ArgumentNullException.ThrowIfNull(connectionHandle);

        if (!connectionHandle.StartsWith(TypePrefix, StringComparison.Ordinal))
        {
            return null;
        }

        var end = connectionHandle.IndexOf(';', TypePrefix.Length);
        var type = end < 0 ? connectionHandle[TypePrefix.Length..] : connectionHandle[TypePrefix.Length..end];

        return _byType.GetValueOrDefault(type);
    }
}
