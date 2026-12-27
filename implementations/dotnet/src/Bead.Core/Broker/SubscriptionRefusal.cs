namespace Bead;

/// <summary>
/// What an adapter fails a subscription with that its broker refused by its own word, before it tells
/// the loss of that link: its participant tells it from what that loss failed (spec 15.21). Where the
/// refusal is the end of the link, that end is inside, one for every subscription it refused.
/// </summary>
internal sealed class SubscriptionRefusal(string words, Exception? ending = null) : IOException(words, ending);
