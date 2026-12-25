using Hello.V1;

namespace Hello.Commands;

/// <summary>The resolvers of Hello's commands, a static class a command.</summary>
internal static class HelloCommandsOf
{
    /// <summary>The resolvers of Hello's commands, over its client.</summary>
    public static HelloCommandResolvers Of(CommandDependencies dependencies, HelloClient hello)
    {
        return new()
        {
            AskName = Hello.AskName.Of(dependencies, hello),
        };
    }
}
