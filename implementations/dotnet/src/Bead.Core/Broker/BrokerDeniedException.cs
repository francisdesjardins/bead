namespace Bead;

/// <summary>
/// What an adapter fails a subscription or a publication with that its broker refused by its own word,
/// as its call's failure and before it raises <see cref="IBrokerAdapter.Down"/>: its participant then
/// tells the refusal from what a loss failed, though its broker ends the link behind it (spec 15.21,
/// 15.24). Where the refusal is the end of the link, that end is inside, one for every subscription it
/// refused, and a server reports it once.
/// </summary>
public sealed class BrokerDeniedException : IOException
{
    /// <summary>A broker's refusal, saying <paramref name="message"/>.</summary>
    public BrokerDeniedException(string message) : base(message)
    {
    }

    /// <summary>A broker's refusal, saying <paramref name="message"/>, caused by <paramref name="innerException"/>.</summary>
    public BrokerDeniedException(string message, Exception innerException) : base(message, innerException)
    {
    }
}
