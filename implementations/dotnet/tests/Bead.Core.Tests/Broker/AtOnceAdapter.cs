namespace Bead.Tests;

/// <summary>
/// An adapter around another, passing every call on, that says a name let go at once: its
/// unsubscription is asked of the adapter beneath and settles without waiting for its broker's
/// word, as an AMQP 1.0 adapter lets go a name whose receiver it attaches again (spec 15.24, 15.33).
/// </summary>
internal sealed class AtOnceAdapter(IBrokerAdapter inner) : IBrokerAdapter
{
    public event Action<BrokerMessage>? Message
    {
        add
        {
            inner.Message += value;
        }

        remove
        {
            inner.Message -= value;
        }
    }

    public event Action<BrokerDown>? Down
    {
        add
        {
            inner.Down += value;
        }

        remove
        {
            inner.Down -= value;
        }
    }

    public string Type
    {
        get
        {
            return inner.Type;
        }
    }

    public string Id
    {
        get
        {
            return inner.Id;
        }
    }

    public BrokerCapabilities Capabilities
    {
        get
        {
            return inner.Capabilities;
        }
    }

    public BrokerDelivery Delivery
    {
        get
        {
            return inner.Delivery;
        }
    }

    public bool IsSecure
    {
        get
        {
            return inner.IsSecure;
        }
    }

    public long ReceiveBound(IReadOnlyList<string> topic)
    {
        return inner.ReceiveBound(topic);
    }

    public Task Start(BrokerStart? start = null)
    {
        return inner.Start(start);
    }

    public Task Subscribe(IReadOnlyList<string> topic, BrokerSubscription? subscription = null)
    {
        return inner.Subscribe(topic, subscription);
    }

    public Task Unsubscribe(IReadOnlyList<string> topic)
    {
        // * asked of the broker beneath, its failure observed, and said let go at once
        _ = inner.Unsubscribe(topic).ContinueWith(
            (failed) =>
            {
                _ = failed.Exception;
            },
            CancellationToken.None,
            TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        return Task.CompletedTask;
    }

    public Task<BrokerPublished> Publish(BrokerPublication publication)
    {
        return inner.Publish(publication);
    }

    public long MaximumPayloadBytes(IReadOnlyList<string> topic)
    {
        return inner.MaximumPayloadBytes(topic);
    }

    public Task Stop()
    {
        return inner.Stop();
    }
}
