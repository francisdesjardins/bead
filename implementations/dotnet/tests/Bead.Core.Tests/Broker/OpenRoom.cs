namespace Bead.Tests;

/// <summary>
/// The room, service 11, as generated code describes it: a request each of its members joins it by,
/// which notifies what is said there, and a command that asks a member's name.
/// </summary>
public sealed class RoomProcedures
{
    private RoomProcedures(IPayloadCodec<string> said)
    {
        Join = new(
            ProcedureOf(1, "join"),
            new ProcedureBindings<string, string, string>
            {
                Admission = AdmissionRule.None,
                Notification = said,
                Request = PayloadCodecs.Text,
                Result = PayloadCodecs.Text,
            });
    }

    /// <summary>A request that notifies: what is said in the room.</summary>
    public RequestProcedure<RoomProcedures, string, string, string, NoFailure> Join { get; }

    /// <summary>A command, which a member answers by its name.</summary>
    public CommandProcedure<RoomProcedures, string, string, NoFailure> AskName { get; } = new(
        ProcedureOf(2, "askName"),
        new ProcedureBindings<string, string>
        {
            Admission = AdmissionRule.None,
            Request = PayloadCodecs.Text,
            Result = PayloadCodecs.Text,
        });

    /// <summary>Every procedure of the room.</summary>
    public IReadOnlyList<IServiceProcedure<RoomProcedures>> All
    {
        get
        {
            return [Join, AskName];
        }
    }

    /// <summary>The room's procedures, each notification written added to <paramref name="encoded"/>.</summary>
    public static RoomProcedures Of(ICollection<string> encoded)
    {
        return new RoomProcedures(PayloadCodecs.Of(PayloadCodecs.Text.Decode, (value) =>
        {
            encoded.Add(value);

            return PayloadCodecs.Text.Encode(value);
        }));
    }

    private static Procedure ProcedureOf(ushort procedureId, string procedureName)
    {
        return new Procedure { ServiceId = 11, ProcedureId = procedureId, ProcedureName = procedureName, ServiceRevision = 1 };
    }
}

/// <summary>
/// The room, served in memory to ada, bob and eve, each of whom joined it and answers <c>askName</c>
/// by her name. What is notified to everyone after a test's own notification, last on each
/// connection, proves that nobody else hears it.
/// </summary>
internal sealed class OpenRoom : IAsyncDisposable
{
    private const string Last = "last";

    private readonly Lock _gate = new();
    private readonly RoomProcedures _procedures;
    private readonly MemoryTransportServer _transport = new();
    private readonly Server<string> _server;
    private readonly Dictionary<string, string> _handles = [];
    private readonly Dictionary<string, (MemoryTransportClient Transport, ServiceLink.LinkedClient Client)> _members = [];
    private readonly List<(string Name, string Said)> _heard = [];

    private OpenRoom()
    {
        _procedures = RoomProcedures.Of(Encoded);
        _server = new Server<string>(_transport);
        Service = new ServiceServer<RoomProcedures>(_procedures.All);
    }

    /// <summary>The server side of the room.</summary>
    public ServiceServer<RoomProcedures> Service { get; }

    /// <summary>Each notification written, in order.</summary>
    public List<string> Encoded { get; } = [];

    /// <summary>The handle of ada's connection.</summary>
    public string Ada
    {
        get
        {
            return _handles["ada"];
        }
    }

    /// <summary>The handle of bob's connection.</summary>
    public string Bob
    {
        get
        {
            return _handles["bob"];
        }
    }

    /// <summary>The handle of eve's connection.</summary>
    public string Eve
    {
        get
        {
            return _handles["eve"];
        }
    }

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    /// <summary>The room, its three members joined.</summary>
    public static async Task<OpenRoom> Open()
    {
        var room = new OpenRoom();

        room.Service.On(room._procedures.Join, (request, response) =>
        {
            room._handles[request.Payload] = request.ConnectionHandle;

            return response.Answer("joined");
        });
        room.Service.Offer(room._server);
        await room._transport.Start();

        foreach (var name in new[] { "ada", "bob", "eve" })
        {
            await room.Enter(name);
        }

        return room;
    }

    /// <summary>What notifies the room's members <paramref name="recipients"/> names, every one when none is given.</summary>
    public Notifier<string> NotifierOf(Recipients? recipients = null)
    {
        return Service.NotifierOf(_procedures.Join, recipients);
    }

    /// <summary>What asks the member on a connection its name.</summary>
    public Command<string, string> AskNameOf(string connectionHandle)
    {
        return Service.CommandOf(_procedures.AskName, connectionHandle);
    }

    /// <summary>Who heard what <paramref name="notifier"/> notified, in the order of their names.</summary>
    public async Task<List<string>> Reached(Notifier<string> notifier, NotifyOptions? options = null)
    {
        lock (_gate)
        {
            _heard.Clear();
        }

        await notifier("hi", options).WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
        await NotifierOf()(Last).WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
        await BrokerPair.Until(() =>
        {
            lock (_gate)
            {
                return _heard.Count((entry) =>
                {
                    return entry.Said == Last;
                }) == _members.Count;
            }
        }, "each member hears what is said last");

        lock (_gate)
        {
            return [.. _heard.Where((entry) =>
            {
                return entry.Said != Last;
            }).Select((entry) =>
            {
                return entry.Name;
            }).Order(StringComparer.Ordinal)];
        }
    }

    /// <summary>Ends a member's connection, and settles once the server let go of its subscription.</summary>
    public async Task Leave(string name)
    {
        var closed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        // the router hears a close before a listener added after its own, and a gauge is read in a later turn
        _transport.Close += (_, _) =>
        {
            closed.TrySetResult();
        };
        await Exit(name);
        await closed.Task.WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
        await _server.Router.Gauges().WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
    }

    /// <summary>Closes each member's connection, then disposes the server.</summary>
    public async ValueTask DisposeAsync()
    {
        foreach (var name in _members.Keys.ToList())
        {
            await Exit(name);
        }

        await _server.DisposeAsync();
    }

    private async Task Enter(string name)
    {
        var transport = new MemoryTransportClient();
        var client = new ServiceLink.LinkedClient(new RouterClient(transport));

        _members[name] = (transport, client);
        await transport.Connect(new MemoryTransportClientConnectOptions { Server = _transport });

        var calls = new ServiceClient<RoomProcedures>(_procedures.All, client);

        calls.On(_procedures.AskName, (_, response) =>
        {
            return response.Answer(name);
        });
        await calls.NotificationOf(_procedures.Join).Register(name, (said) =>
        {
            lock (_gate)
            {
                _heard.Add((name, said));
            }

            return Task.CompletedTask;
        }).WaitAsync(TimeSpan.FromSeconds(10), Cancelled);
    }

    private async Task Exit(string name)
    {
        if (_members.Remove(name, out var member))
        {
            await member.Transport.DisposeAsync();
            await member.Client.DisposeAsync();
        }
    }
}
