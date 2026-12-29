using System.Globalization;
using System.Text.Json;

namespace Bead;

/// <summary>
/// Where a subscription to a procedure is held (spec 11.3): its connection, and the identifier of
/// the credential's session it is in, none for its connection's.
/// </summary>
internal readonly record struct SubscriptionPlace
{
    // ! a key, compared whole: a member that changes while it is held would miss every lookup

    /// <summary>Its connection.</summary>
    public required string ConnectionHandle { get; init; }

    /// <summary>Its credential's session's identifier; none for its connection's session.</summary>
    public SessionIdentifier? Identifier { get; init; }
}

/// <summary>
/// What a call presented for the credential's session it runs in (spec 13.10): that session, with its
/// own credential's data, that credential's own end, which may be sooner than the session's, and the
/// number of its request, which orders what settles in any order.
/// </summary>
/// <param name="Session">The session its call runs in, a credential's.</param>
/// <param name="OwnEnd">Its credential's own end, in whole milliseconds since the epoch; none for one that never ends.</param>
/// <param name="Number">The number its router drew as it took the request.</param>
internal readonly record struct Presented(CallSession Session, long? OwnEnd, long Number)
{
    /// <summary>Whether its connection authenticated with it (spec 13.13).</summary>
    public bool IsAuthentication { get; init; }

    /// <summary>The <c>sub</c> its connection learned first, which a later token that gives none leaves (spec 13.13).</summary>
    public string? LearnedSub { get; init; }

    /// <summary>The <c>sub</c> it claims, for a credential that names its issuer; none for another.</summary>
    public string? Sub
    {
        get
        {
            return LearnedSub is { } learned ? learned : Session.Identifier?.Sub is { } named ? named : Session is { Identifier.Issuer: not null, Data: JsonElement { ValueKind: JsonValueKind.Object } claims }
                && claims.TryGetProperty("sub", out var sub)
                && sub.ValueKind == JsonValueKind.String
                    ? sub.GetString()
                    : null;
        }
    }

    // ! the session a connection authenticated is its connection's, whatever its identifier: it bounds
    // what no call's own credential does, whenever it was subscribed (spec 13.13)

    /// <summary>The place its session is kept in on a connection.</summary>
    public SubscriptionPlace PlaceOn(string connectionHandle)
    {
        return new SubscriptionPlace
        {
            ConnectionHandle = connectionHandle,
            Identifier = IsAuthentication ? null : Session.Identifier,
        };
    }

    /// <summary>
    /// Whether <paramref name="identifier"/> names its session: one that names a <c>sub</c> names
    /// every session of that issuer and <c>sub</c>, whatever its <c>sid</c> (spec 13.10).
    /// </summary>
    public bool IsNamedBy(SessionIdentifier identifier)
    {
        return identifier is { Issuer: { } issuer, Sub: { } sub }
            ? Session.Identifier is { Issuer: { } named } && string.Equals(named, issuer, StringComparison.Ordinal) && string.Equals(Sub, sub, StringComparison.Ordinal)
            : Session.Identifier == identifier;
    }

    /// <summary>Whether two are one person's: their issuer and <c>sub</c>, or their identifier with no <c>sub</c>.</summary>
    public bool IsSamePerson(Presented other)
    {
        return Sub is { } sub && other.Sub is not null
            ? other.IsNamedBy(new SessionIdentifier { Issuer = Session.Identifier?.Issuer, Sub = sub })
            : Session.Identifier == other.Session.Identifier;
    }
}

/// <summary>
/// A call that subscribes: where it is, whether its request asked it paced, and what it presented,
/// whose session bounds what it subscribes.
/// </summary>
/// <param name="CallId">Its call id.</param>
/// <param name="ConnectionHandle">Its connection.</param>
/// <param name="Paced">Whether it is paced.</param>
internal readonly record struct SubscribingCall(uint CallId, string ConnectionHandle, bool Paced)
{
    /// <summary>What it presented for its credential's session; none for its connection's.</summary>
    public Presented? Presented { get; init; }

    /// <summary>Whether its connection's session, which it runs in, ended before its answer.</summary>
    public bool IsSessionEnded { get; init; }

    /// <summary>
    /// The place of its subscription: its connection, and its session's identifier, none for its
    /// connection's, which a call presenting none or OPAQUE counts as.
    /// </summary>
    public SubscriptionPlace Place
    {
        get
        {
            return Presented is { } presented ? presented.PlaceOn(ConnectionHandle) : new SubscriptionPlace { ConnectionHandle = ConnectionHandle };
        }
    }
}

/// <summary>One subscription: which procedure, which connection, under which call id.</summary>
/// <param name="CallId">The call id it travels on.</param>
/// <param name="ConnectionHandle">Its connection.</param>
/// <param name="Procedure">The procedure it is to.</param>
internal readonly record struct Subscription(uint CallId, string ConnectionHandle, ProcedureAddress Procedure)
{
    /// <summary>Its place, whose session bounds it.</summary>
    public SubscriptionPlace Place { get; init; } = new() { ConnectionHandle = ConnectionHandle };

    /// <summary>Whether a credential's session bounds it, presented by its call or by its connection; not its connection's own.</summary>
    public bool IsBounded
    {
        get
        {
            return Place.Identifier is not null;
        }
    }
}

/// <summary>
/// Who asked to be notified of which procedure, each subscription under the call id of the request
/// that made it — two connections may each hold the same one, and two sessions of one connection
/// each their own (spec 11.3). A subscription whose request asked to be paced holds its pacing,
/// which goes with it, queue and all, however it goes. Touched on its router's scheduler alone.
/// </summary>
internal sealed class NotificationManager(PacingLimits limits)
{
    // in the order they were made, as a JavaScript map keeps them: a session's end fails them, and a
    // notification goes to them, in that order
    private readonly Dictionary<ProcedureAddress, OrderedDictionary<SubscriptionPlace, uint>> _candidates = [];
    private readonly Dictionary<string, OrderedDictionary<uint, Target>> _targets = [];

    // the limits each pacing queues to, refused as it is made when one is none
    private readonly PacingLimits _limits = limits.Validate();

    /// <summary>What hears each subscription as it goes, however it goes.</summary>
    public Action<Subscription>? OnRemove { get; set; }

    /// <summary>What hears each call as it subscribes, however it came to.</summary>
    public Action<SubscribingCall>? OnRegister { get; set; }

    /// <summary>
    /// The series a procedure's notifications count into, asked once as a subscription to it is
    /// made, so each notification reaches them through the subscription it goes under; none counts
    /// nothing.
    /// </summary>
    public Func<ProcedureAddress, NotifyingSeries?>? SeriesOf { get; set; }

    /// <summary>
    /// The connections of <paramref name="recipients"/> subscribed to <paramref name="procedure"/>,
    /// each with its call id, those it names in the order it names them; a copy.
    /// </summary>
    public List<(string ConnectionHandle, uint CallId)> Candidates(ProcedureAddress procedure, Recipients recipients)
    {
        if (!_candidates.TryGetValue(procedure, out var candidates))
        {
            return [];
        }

        // * each connection named is looked up: every subscriber is walked for no name, or one left out
        if (recipients.Only is { } only)
        {
            return [.. only.SelectMany((connectionHandle) =>
            {
                return Subscriptions(connectionHandle).Where((subscription) =>
                {
                    return subscription.Procedure == procedure;
                });
            }).Select((subscription) =>
            {
                return (subscription.ConnectionHandle, subscription.CallId);
            })];
        }

        return [.. candidates.Where((candidate) =>
        {
            return candidate.Key.ConnectionHandle != recipients.Except;
        }).Select((candidate) =>
        {
            return (candidate.Key.ConnectionHandle, candidate.Value);
        })];
    }

    /// <summary>The subscription a connection holds under <paramref name="callId"/>; none for none.</summary>
    public Subscription? SubscriptionAt(uint callId, string connectionHandle)
    {
        return _targets.TryGetValue(connectionHandle, out var targets) && targets.TryGetValue(callId, out var target)
            ? target.Subscription
            : null;
    }

    /// <summary>Forgets every subscription of a connection.</summary>
    public void Clean(string connectionHandle)
    {
        if (!_targets.TryGetValue(connectionHandle, out var targets))
        {
            return;
        }

        foreach (var target in targets.Values.ToList())
        {
            Remove(target);
        }
    }

    /// <summary>Forgets every subscription.</summary>
    public void CleanAll()
    {
        _candidates.Clear();
        _targets.Clear();
    }

    /// <summary>
    /// What it holds: the subscriptions it notifies and their connections, and what the paced ones
    /// queue — all together, and the fullest, which says how near its limits they are.
    /// </summary>
    public Gauges Gauges()
    {
        var counts = new Dictionary<string, long>
        {
            ["largestQueuedNotificationBytes"] = 0,
            ["largestQueuedNotifications"] = 0,
            ["pausedSubscriptions"] = 0,
            ["queuedNotificationBytes"] = 0,
            ["queuedNotifications"] = 0,
            ["notifiedSubscriptions"] = 0,
        };

        foreach (var targets in _targets.Values)
        {
            counts["notifiedSubscriptions"] += targets.Count;

            foreach (var pacing in targets.Values.Select((target) =>
            {
                return target.Pacing;
            }).OfType<NotificationPacing>())
            {
                counts["largestQueuedNotificationBytes"] = Math.Max(counts["largestQueuedNotificationBytes"], pacing.QueuedNotificationBytes);
                counts["largestQueuedNotifications"] = Math.Max(counts["largestQueuedNotifications"], pacing.QueuedNotifications);
                counts["pausedSubscriptions"] += pacing.IsPaused ? 1 : 0;
                counts["queuedNotificationBytes"] += pacing.QueuedNotificationBytes;
                counts["queuedNotifications"] += pacing.QueuedNotifications;
            }
        }

        // a subscription queues up to its limits, so the fullest one says how near they are
        return Bead.Gauges.Of(counts, _targets.Keys) with
        {
            Ceilings = new Dictionary<string, long>
            {
                ["largestQueuedNotificationBytes"] = _limits.MaximumQueuedNotificationBytes,
                ["largestQueuedNotifications"] = _limits.MaximumQueuedNotifications,
            },
        };
    }

    /// <summary>Whether a connection holds a subscription under <paramref name="callId"/>.</summary>
    public bool Has(uint callId, string connectionHandle)
    {
        return _targets.TryGetValue(connectionHandle, out var targets) && targets.ContainsKey(callId);
    }

    /// <summary>
    /// The subscription under <paramref name="callId"/>, as a notification goes under it: its pacing,
    /// when it is paced, and the series it counts into; none of either for none.
    /// </summary>
    public (NotificationPacing? Pacing, NotifyingSeries? Series) TargetOf(uint callId, string connectionHandle)
    {
        return _targets.TryGetValue(connectionHandle, out var targets) && targets.TryGetValue(callId, out var target)
            ? (target.Pacing, target.Series)
            : (null, null);
    }

    /// <summary>
    /// What the call of the subscription under <paramref name="callId"/> presented; none for its
    /// connection's session, or for no subscription.
    /// </summary>
    public Presented? PresentedOf(uint callId, string connectionHandle)
    {
        return _targets.TryGetValue(connectionHandle, out var targets) && targets.TryGetValue(callId, out var target)
            ? target.Presented
            : null;
    }

    /// <summary>The pacing of the subscription under <paramref name="callId"/>, when it is paced.</summary>
    public NotificationPacing? PacingOf(uint callId, string connectionHandle)
    {
        return _targets.TryGetValue(connectionHandle, out var targets) && targets.TryGetValue(callId, out var target)
            ? target.Pacing
            : null;
    }

    /// <summary>
    /// Subscribes a call to a procedure — paced, when it asked — and gives its call id. A connection
    /// that holds the procedure already, or the call id, is an <see cref="InvalidOperationException"/>:
    /// the first subscription wins.
    /// </summary>
    public uint Register(ProcedureAddress procedure, SubscribingCall call)
    {
        if (SubscriptionOf(procedure, call.Place) is { } holder)
        {
            throw new InvalidOperationException(
                string.Create(CultureInfo.InvariantCulture, $"{call.ConnectionHandle} is subscribed to {procedure.ServiceId}/{procedure.ProcedureId} in that session under call {holder} already"));
        }

        if (Has(call.CallId, call.ConnectionHandle))
        {
            throw new InvalidOperationException(string.Create(CultureInfo.InvariantCulture, $"{call.ConnectionHandle} holds call {call.CallId} already"));
        }

        if (!_candidates.TryGetValue(procedure, out var candidates))
        {
            candidates = [];
            _candidates[procedure] = candidates;
        }

        if (!_targets.TryGetValue(call.ConnectionHandle, out var targets))
        {
            targets = [];
            _targets[call.ConnectionHandle] = targets;
        }

        candidates[call.Place] = call.CallId;
        targets[call.CallId] = new Target(
            new Subscription(call.CallId, call.ConnectionHandle, procedure) { Place = call.Place },
            call.Paced ? new NotificationPacing(_limits) : null)
        {
            Presented = call.Presented,
            Series = SeriesOf?.Invoke(procedure),
        };
        OnRegister?.Invoke(call);

        return call.CallId;
    }

    /// <summary>
    /// The call id a connection holds its subscription to <paramref name="procedure"/> under, for its
    /// connection's session.
    /// </summary>
    public uint? SubscriptionOf(ProcedureAddress procedure, string connectionHandle)
    {
        return SubscriptionOf(procedure, new SubscriptionPlace { ConnectionHandle = connectionHandle });
    }

    /// <summary>The call id a place holds its subscription to <paramref name="procedure"/> under.</summary>
    public uint? SubscriptionOf(ProcedureAddress procedure, SubscriptionPlace place)
    {
        return _candidates.TryGetValue(procedure, out var candidates) && candidates.TryGetValue(place, out var callId)
            ? callId
            : null;
    }

    /// <summary>Every subscription, of every connection.</summary>
    public List<Subscription> Subscriptions()
    {
        return [.. _targets.Values.SelectMany((targets) =>
        {
            return targets.Values.Select((target) =>
            {
                return target.Subscription;
            });
        })];
    }

    /// <summary>The subscriptions a connection holds.</summary>
    public List<Subscription> Subscriptions(string connectionHandle)
    {
        return _targets.TryGetValue(connectionHandle, out var targets)
            ? [.. targets.Values.Select((target) =>
            {
                return target.Subscription;
            })]
            : [];
    }

    /// <summary>Takes a subscription away, and gives its call id; none for one not held.</summary>
    public uint? Unregister(uint callId, string connectionHandle)
    {
        if (!_targets.TryGetValue(connectionHandle, out var targets) || !targets.TryGetValue(callId, out var target))
        {
            return null;
        }

        Remove(target);

        return callId;
    }

    private void Remove(Target target)
    {
        var (callId, connectionHandle, procedure) = target.Subscription;
        var place = target.Subscription.Place;

        if (_targets.TryGetValue(connectionHandle, out var targets))
        {
            targets.Remove(callId);

            if (targets.Count == 0)
            {
                _targets.Remove(connectionHandle);
            }
        }

        if (_candidates.TryGetValue(procedure, out var candidates))
        {
            candidates.Remove(place);

            if (candidates.Count == 0)
            {
                _candidates.Remove(procedure);
            }
        }

        OnRemove?.Invoke(target.Subscription);
    }

    // one subscription, its pacing when its request asked for one, what its call presented, and the
    // series its notifications count into
    private sealed record Target(Subscription Subscription, NotificationPacing? Pacing)
    {
        public Presented? Presented { get; init; }

        public NotifyingSeries? Series { get; init; }
    }
}
