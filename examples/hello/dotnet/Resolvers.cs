using System.Collections.Concurrent;
using Bead;
using Hello.V1;

namespace Hello;

/// <summary>
/// HelloService's resolvers and its hook, as the C# side answers them: the only code its server
/// writes, beside the generated <see cref="HelloServer"/>.
/// </summary>
public static class Resolvers
{
    // types

    // what each resolver is given: the connections sayHello greeted, each until it closes
    private sealed class Dependencies(ConcurrentDictionary<string, bool> greeted)
    {
        public ConcurrentDictionary<string, bool> Greeted { get; } = greeted;
    }

    // constants

    // what sayHello asks a caller that gave no name
    private const string Question = "What is your name?";

    // helpers

    // greets a name, asking its caller's by askName when it is given none
    private static ServiceResolverCallback<SayHelloRequest, SayHelloResponse, HelloFailures.SayHello> SayHello(Dependencies dependencies, HelloOutbound hello)
    {
        return async (request, response) =>
        {
            var connectionHandle = request.ConnectionHandle;
            var name = request.Payload.Name.Length == 0
                ? (await hello.To(connectionHandle).Command.AskName(new AskNameRequest { Question = Question })).Name
                : request.Payload.Name;

            if (name.Length == 0)
            {
                await response.Fail(HelloFailures.SayHello.Nameless, "nobody to greet");

                return;
            }

            dependencies.Greeted[connectionHandle] = true;
            await response.Answer(new SayHelloResponse { Greeting = $"Hello, {name}!" });
        };
    }

    // answers the ticks it will notify, then notifies them to its caller's connection alone
    private static ServiceNotificationResolverCallback<CountDownRequest, CountDownResponse, NoFailure> CountDown(Dependencies dependencies, HelloOutbound hello)
    {
        _ = dependencies;

        return async (request, response) =>
        {
            var caller = hello.To(request.ConnectionHandle);
            var from = request.Payload.From;

            await response.Answer(new CountDownResponse { Ticks = from + 1 });

            for (var remaining = from; remaining >= 0; remaining -= 1)
            {
                await caller.Notify.CountDown(new Tick { Remaining = remaining });
            }
        };
    }

    // definition

    /// <summary>
    /// HelloService, offered on <paramref name="server"/>: its hook admits to <c>countDown</c> a
    /// connection that <c>sayHello</c> greeted. A count past 10 never reaches its resolver: its
    /// request's rule refuses it first.
    /// </summary>
    public static HelloServer OfferHello(IBeadServer server)
    {
        ArgumentNullException.ThrowIfNull(server);

        var dependencies = new Dependencies(new ConcurrentDictionary<string, bool>());
        var hello = new HelloServer(new ServiceServerOptions<HelloProcedures>
        {
            Admissions = new HelloAdmissions
            {
                Greeted = new AdmissionHook
                {
                    Admits = (request) =>
                    {
                        return dependencies.Greeted.ContainsKey(request.ConnectionHandle);
                    },
                    Detail = "say hello first",
                },
            },
        });

        server.Transport.Close += (_, connectionHandle) =>
        {
            dependencies.Greeted.TryRemove(connectionHandle, out _);
        };

        hello.On(HelloProcedures.SayHello, SayHello(dependencies, hello.Outbound));
        hello.On(HelloProcedures.CountDown, CountDown(dependencies, hello.Outbound));
        hello.Offer(server);

        return hello;
    }
}
