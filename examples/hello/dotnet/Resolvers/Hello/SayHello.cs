using Bead;
using Hello.V1;

namespace Hello.Resolvers.Hello;

/// <summary>The resolver of <c>sayHello</c>.</summary>
internal static class SayHello
{
    // what it asks a caller that gave no name
    private const string Question = "What is your name?";

    /// <summary>Greets a name, asking its caller's by <c>askName</c> when it is given none.</summary>
    public static ServiceResolverCallback<SayHelloRequest, SayHelloResponse, HelloFailures.SayHello> Of(Dependencies dependencies, HelloOutbound hello)
    {
        return async (request, response) =>
        {
            var caller = hello.To(request.ConnectionHandle);
            var name = request.Payload.Name.Length == 0
                ? (await caller.Command.AskName(new AskNameRequest { Question = Question })).Name
                : request.Payload.Name;

            if (name.Length == 0)
            {
                await response.Fail(HelloFailures.SayHello.Nameless, "nobody to greet");

                return;
            }

            dependencies.Greeted[request.ConnectionHandle] = true;
            await response.Answer(new SayHelloResponse { Greeting = $"Hello, {name}!" });
        };
    }
}
