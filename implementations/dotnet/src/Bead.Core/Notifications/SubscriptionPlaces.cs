namespace Bead;

/// <summary>
/// The subscription places of a server's connections. A place is the one subscription a connection
/// holds to a procedure for one session of its calls (spec 11.3) — its connection's, or a
/// credential's — and the first call of that session to take it keeps it. A call in a place is in flight, from
/// its subscribe until its answer goes out; established, once its answer went out; or waiting, when
/// it was answered while another call, still in flight, held the place: the first one answered
/// waits, and takes the place should the holder fall — its answer a failure, its answer not gone
/// out, or its call cancelled — while its connection is open and holds none. Touched on its router's
/// scheduler alone.
/// </summary>
internal sealed class SubscriptionPlaces(NotificationManager notifications, Func<string, bool> isConnected)
{
    // by connection, the calls subscribed that their answer still has to settle
    private readonly Dictionary<string, HashSet<uint>> _inFlight = [];

    // by connection, for each holder in flight, the first call answered meanwhile for its place, in
    // the order they came
    private readonly Dictionary<string, OrderedDictionary<uint, Waiting>> _waiting = [];

    /// <summary>
    /// The place's holder cancelled: its subscription goes, it waits for no place any more, and the
    /// call that waited on it takes the place.
    /// </summary>
    public void Cancel(CallAddress call)
    {
        TakeInFlight(call);
        notifications.Unregister(call.CallId, call.ConnectionHandle);
        LeaveWaiting(call);
        HandOver(TakeWaiting(call), call.ConnectionHandle);
    }

    /// <summary>
    /// An answered call ended, its session ended before its answer: whether that answer subscribed it,
    /// waiting for a place among them. The call that waited on it takes its place.
    /// </summary>
    public bool End(CallAddress call)
    {
        var isWaiting = LeaveWaiting(call);
        var isSubscribed = notifications.Unregister(call.CallId, call.ConnectionHandle) is not null;

        HandOver(TakeWaiting(call), call.ConnectionHandle);

        return isSubscribed || isWaiting;
    }

    /// <summary>
    /// The calls the end of a connection's session ends on its connection: each established
    /// subscription that no credential's session bounds, and each call waiting, which no longer
    /// waits. A call in flight is left to its own answer.
    /// </summary>
    public List<(uint CallId, ProcedureAddress Procedure)> Drop(string connectionHandle)
    {
        return Drop(new SubscriptionPlace { ConnectionHandle = connectionHandle });
    }

    /// <summary>
    /// The calls a session's end ends on a connection, the session of <paramref name="place"/>: each
    /// established subscription it bounds, and each call waiting, which no longer waits. A call in
    /// flight is left to its own answer.
    /// </summary>
    public List<(uint CallId, ProcedureAddress Procedure)> Drop(SubscriptionPlace place)
    {
        var connectionHandle = place.ConnectionHandle;

        // a call waiting on one in flight already believes it is subscribed: it ends as one that is
        List<Waiting> successors = [];

        if (_waiting.TryGetValue(connectionHandle, out var waiting))
        {
            foreach (var (holder, successor) in waiting.ToList())
            {
                if ((successor.Presented?.PlaceOn(connectionHandle) ?? new SubscriptionPlace { ConnectionHandle = connectionHandle }) == place)
                {
                    waiting.Remove(holder);
                    successors.Add(successor);
                }
            }

            if (waiting.Count == 0)
            {
                _waiting.Remove(connectionHandle);
            }
        }

        return
        [
            .. notifications.Subscriptions(connectionHandle).Where((subscription) =>
            {
                return subscription.Place == place && !IsInFlight(new CallAddress(subscription.CallId, connectionHandle));
            }).Select((subscription) =>
            {
                return (subscription.CallId, subscription.Procedure);
            }),
            .. successors.Select((successor) =>
            {
                return (successor.CallId, successor.Procedure);
            }),
        ];
    }

    /// <summary>
    /// The subscriptions a close ends — a connection's alone, when given: each established, never one
    /// in flight, which its call's own end counts, and each call waiting, which believes it is
    /// subscribed; each by its procedure.
    /// </summary>
    public List<(CallAddress Call, ProcedureAddress Procedure)> Established(string? connectionHandle)
    {
        var subscriptions = connectionHandle is null ? notifications.Subscriptions() : notifications.Subscriptions(connectionHandle);

        return
        [
            .. subscriptions.Where((subscription) =>
            {
                return !IsInFlight(new CallAddress(subscription.CallId, subscription.ConnectionHandle));
            }).Select((subscription) =>
            {
                return (new CallAddress(subscription.CallId, subscription.ConnectionHandle), subscription.Procedure);
            }),
            .. _waiting.Where((waiting) =>
            {
                return connectionHandle is null || waiting.Key == connectionHandle;
            }).SelectMany((waiting) =>
            {
                return waiting.Value.Values.Select((successor) =>
                {
                    return (new CallAddress(successor.CallId, waiting.Key), successor.Procedure);
                });
            }),
        ];
    }

    /// <summary>Forgets every call in flight and every call waiting — a connection's alone, when given.</summary>
    public void Clear(string? connectionHandle = null)
    {
        if (connectionHandle is null)
        {
            _inFlight.Clear();
            _waiting.Clear();

            return;
        }

        _inFlight.Remove(connectionHandle);
        _waiting.Remove(connectionHandle);
    }

    /// <summary>What it holds: the subscribing calls in flight, those waiting for a place, and their connections.</summary>
    public Gauges Gauges()
    {
        // a call waits only on a holder in flight on its own connection
        return Bead.Gauges.Of(
            new Dictionary<string, long>
            {
                ["subscriptionsInFlight"] = _inFlight.Values.Sum((calls) =>
                {
                    return (long)calls.Count;
                }),
                ["subscriptionsWaiting"] = _waiting.Values.Sum((calls) =>
                {
                    return (long)calls.Count;
                }),
            },
            _inFlight.Keys);
    }

    /// <summary>
    /// An answer about to go out for a call: a failure takes away what the call subscribed, and hands
    /// its place over; a success subscribes the call — paced, when it asked — when it
    /// <paramref name="answer"/> notifies and its connection holds no place for the procedure, or
    /// has it wait on a holder still in flight. What it returns undoes the success, should the answer
    /// not go out.
    /// </summary>
    public Action? Settle(SubscribingCall call, (bool IsFailure, bool Notifies, ProcedureAddress Procedure) answer)
    {
        var (callId, connectionHandle, paced) = call;
        var address = new CallAddress(callId, connectionHandle);
        var isSubscribed = TakeInFlight(address);

        // a failure subscribes nobody, whatever its resolver did before it, and leaves its place to
        // the call that waited on it
        if (answer.IsFailure)
        {
            if (isSubscribed)
            {
                notifications.Unregister(callId, connectionHandle);
                HandOver(TakeWaiting(address), connectionHandle);
            }

            return null;
        }

        var holder = answer.Notifies ? notifications.SubscriptionOf(answer.Procedure, call.Place) : null;

        // a notification's successful answer subscribes the connection under the request's call id,
        // before it goes out, so no notification sent once the requester has its answer can miss it
        if (answer.Notifies && holder is null)
        {
            notifications.Register(answer.Procedure, call);
            isSubscribed = true;
        }

        // answered while another call, still in flight, holds the place: the first answered waits
        if (holder is { } held
            && held != callId
            && IsInFlight(new CallAddress(held, connectionHandle))
            && !(_waiting.TryGetValue(connectionHandle, out var calls) && calls.ContainsKey(held)))
        {
            if (!_waiting.TryGetValue(connectionHandle, out var waiting))
            {
                waiting = [];
                _waiting[connectionHandle] = waiting;
            }

            waiting[held] = new Waiting(callId, paced, answer.Procedure) { Presented = call.Presented };
        }

        if (!isSubscribed)
        {
            return null;
        }

        // its session ended: its end, right behind its answer, hands its place over
        if (call.IsSessionEnded)
        {
            return () =>
            {
                End(address);
            };
        }

        // answered, the call keeps its place: what waited on it waits no more, unless the answer does
        // not go out, which takes away what it subscribed and hands the place over
        var successor = TakeWaiting(address);

        return () =>
        {
            notifications.Unregister(callId, connectionHandle);
            HandOver(successor, connectionHandle);
        };
    }

    /// <summary>
    /// Subscribes a call to a procedure — paced, when it asked — in flight until its answer settles
    /// it, and gives its call id; a connection that holds the place already gives the holder's.
    /// </summary>
    public uint Subscribe(SubscribingCall call, ProcedureAddress procedure)
    {
        if (notifications.SubscriptionOf(procedure, call.Place) is { } holder)
        {
            return holder;
        }

        notifications.Register(procedure, call);

        if (!_inFlight.TryGetValue(call.ConnectionHandle, out var calls))
        {
            calls = [];
            _inFlight[call.ConnectionHandle] = calls;
        }

        calls.Add(call.CallId);

        return call.CallId;
    }

    /// <summary>Takes a subscription away, as its requester asks; whether the connection held it.</summary>
    public bool Unsubscribe(CallAddress call)
    {
        LeaveWaiting(call);

        return notifications.Unregister(call.CallId, call.ConnectionHandle) is not null;
    }

    private bool IsInFlight(CallAddress call)
    {
        return _inFlight.TryGetValue(call.ConnectionHandle, out var calls) && calls.Contains(call.CallId);
    }

    private bool TakeInFlight(CallAddress call)
    {
        if (!_inFlight.TryGetValue(call.ConnectionHandle, out var calls) || !calls.Remove(call.CallId))
        {
            return false;
        }

        if (calls.Count == 0)
        {
            _inFlight.Remove(call.ConnectionHandle);
        }

        return true;
    }

    // takes out the call waiting on the place `holder` holds
    private Waiting? TakeWaiting(CallAddress holder)
    {
        if (!_waiting.TryGetValue(holder.ConnectionHandle, out var calls) || !calls.Remove(holder.CallId, out var successor))
        {
            return null;
        }

        if (calls.Count == 0)
        {
            _waiting.Remove(holder.ConnectionHandle);
        }

        return successor;
    }

    // a call that leaves before the place it waits for is free waits no more: whether it waited
    private bool LeaveWaiting(CallAddress call)
    {
        if (!_waiting.TryGetValue(call.ConnectionHandle, out var calls))
        {
            return false;
        }

        var holders = calls.Where((entry) =>
        {
            return entry.Value.CallId == call.CallId;
        }).Select((entry) =>
        {
            return entry.Key;
        }).ToList();

        foreach (var holder in holders)
        {
            calls.Remove(holder);
        }

        if (calls.Count == 0)
        {
            _waiting.Remove(call.ConnectionHandle);
        }

        return holders.Count > 0;
    }

    // the place goes to the call that waited on it, while its connection is open and holds none
    private void HandOver(Waiting? successor, string connectionHandle)
    {
        if (successor is not { } waiting || !isConnected(connectionHandle))
        {
            return;
        }

        var call = new SubscribingCall(waiting.CallId, connectionHandle, waiting.Paced) { Presented = waiting.Presented };

        if (notifications.SubscriptionOf(waiting.Procedure, call.Place) is null)
        {
            notifications.Register(waiting.Procedure, call);
        }
    }

    // a call answered while another holds its place, the procedure, whether it asked to be paced,
    // and what it presented for the session of its place
    private sealed record Waiting(uint CallId, bool Paced, ProcedureAddress Procedure)
    {
        public Presented? Presented { get; init; }
    }
}
