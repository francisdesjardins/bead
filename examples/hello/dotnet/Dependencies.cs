using System.Collections.Concurrent;

namespace Hello;

/// <summary>What the resolvers are given, made in <see cref="Serving"/>.</summary>
internal sealed class Dependencies(ConcurrentDictionary<string, bool> greeted)
{
    /// <summary>The connections <c>sayHello</c> greeted, each until it closes.</summary>
    public ConcurrentDictionary<string, bool> Greeted { get; } = greeted;
}

/// <summary>What the commands' resolvers are given, made in <see cref="Calling"/>.</summary>
internal sealed class CommandDependencies(ConcurrentQueue<string> names)
{
    /// <summary>The names <c>askName</c> answers, one each time it is asked; none left, an empty one.</summary>
    public ConcurrentQueue<string> Names { get; } = names;
}
