using Bead;
using Hello.V1;

namespace Hello.Commands.Hello;

/// <summary>The resolver of the command <c>askName</c>.</summary>
internal static class AskName
{
    /// <summary>Answers the next name it was given, an empty one once none is left.</summary>
    public static ServiceResolverCallback<AskNameRequest, AskNameResponse, NoFailure> Of(CommandDependencies dependencies, HelloClient hello)
    {
        _ = hello;

        return (_, response) =>
        {
            return response.Answer(new AskNameResponse { Name = dependencies.Names.TryDequeue(out var name) ? name : "" });
        };
    }
}
