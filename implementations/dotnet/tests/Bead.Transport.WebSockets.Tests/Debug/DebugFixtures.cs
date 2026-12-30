namespace Bead.Transport.WebSockets.Tests;

/// <summary>A source a test tells by hand, and how many listen to it.</summary>
internal sealed class HandSource
{
    private readonly List<Action<IDebugTold>> _listeners = [];

    public string Name { get; init; } = "told by hand";

    /// <summary>What it gives as its metrics.</summary>
    public Func<string?> Gives { get; init; } = () =>
    {
        return null;
    };

    public int Listening
    {
        get
        {
            return _listeners.Count;
        }
    }

    /// <summary>The source, as a point takes it.</summary>
    public DebugSource Source()
    {
        return new DebugSource(DebugSide.Server, new DebugSourceOptions { Name = Name, Exposition = Gives }, (listener) =>
        {
            _listeners.Add(listener);

            return new Stop(() =>
            {
                _listeners.Remove(listener);
            });
        });
    }

    public void Tell(IDebugTold told)
    {
        foreach (var listener in _listeners.ToArray())
        {
            listener(told);
        }
    }

    /// <summary>Tells so many connections opened, at 0 and each millisecond after.</summary>
    public void Tell(int count)
    {
        for (var at = 0; at < count; at += 1)
        {
            Tell(new ToldConnection { At = DateTimeOffset.FromUnixTimeMilliseconds(at), ConnectionHandle = "c", IsOpen = true });
        }
    }
}

/// <summary>A service of one procedure, whose calls a source of its server tells.</summary>
internal sealed class Greeter
{
    private Greeter()
    {
    }

    public static RequestProcedure<Greeter, string, string, NoFailure> Greet { get; } = new(
        new Procedure { ServiceId = 7, ProcedureId = 1, ProcedureName = "greet", ServiceRevision = 2 },
        new ProcedureBindings<string, string> { Admission = AdmissionRule.None, Request = PayloadCodecs.Text, Result = PayloadCodecs.Text });

    /// <summary>Offers it on a server.</summary>
    public static void Offer(IBeadServer server)
    {
        var service = new ServiceServer<Greeter>([Greet]);

        service.On(Greet, (request, response) =>
        {
            return response.Answer($"hello, {request.Payload}");
        });
        service.Offer(server);
    }

    /// <summary>What calls it through a client.</summary>
    public static Request<string, string> CallOf(IClient client)
    {
        return new ServiceClient<Greeter>([Greet], client).RequesterOf(Greet);
    }
}
