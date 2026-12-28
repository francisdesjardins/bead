// ── Credential sessions ───────────────────────────────────────────────────────

// dependencies

import { type IClock, LONGEST_TIMER, type TimeoutId } from '../runtime/clock';
import { entriesOf, gaugesOf } from '../transport/gauges';
import type { IGauges } from '../transport/types';
import { isNamedBy, sessionKeyOf } from './call-session';
import type { TransportServerConnectionHandle } from '../transport/server-types';
import type { CallId, ICallSession, ICredentialSession, SessionIdentifier } from '../router/types';
import type {
  INotificationManager,
  IPresented,
  ISubscribingCall,
  ISubscription,
  ISubscriptionPlace,
} from '../router/server-types';

// interfaces

/**
 * A credential's session a connection keeps (spec 13.10): its identifier, its end, the later of
 * those its calls resolved to — none for one without — what the call that gives it its data
 * presented, the timer toward its end, how many times it was timed, which an end reached and taken in
 * a later turn holds to, and the subscriptions it holds, by call id.
 */
interface IKept {
  readonly calls: Set<CallId>;
  readonly connectionHandle: TransportServerConnectionHandle;
  end: number | undefined;
  presented: IPresented;
  timer: TimeoutId | undefined;
  timing: number;
}

/** The credentials' sessions of a server's connections, kept while they hold a subscription. */
export interface ICredentialSessions {
  /**
   * The notifications, tracked: a credential's session is kept, on its connection, from the first
   * subscription it holds there to its last, and timed meanwhile.
   */
  readonly notifications: INotificationManager;

  /** Forgets what the connection keeps — its sessions and their timers — as it closes. */
  clear(connectionHandle: TransportServerConnectionHandle): void;
  /**
   * Ends the credential's session `identifier` names on every connection that keeps it, and
   * settles once each ended what it bounded; one no connection keeps ends nothing.
   */
  end(identifier: SessionIdentifier): Promise<void>;
  /** Ends the session the connection authenticated, should its end have come and its timer not yet. */
  endPast(connectionHandle: TransportServerConnectionHandle): void;
  /**
   * Ends every `JWT`'s session whose identifier's issuer is `issuer`, octet for octet, its `sid`'s
   * and its `sub`'s alike, on every connection that keeps one, and settles once each ended what it
   * bounded; an `ELSEWHERE`'s names no issuer, and one no connection keeps ends nothing.
   */
  endSessionsOf(issuer: string): Promise<void>;
  /** The sessions kept and their timers, counted, and their connections. */
  gauges(): IGauges<TransportServerConnectionHandle>;
  /**
   * A subscribing call answered, its subscription held: its session kept, should it have ended
   * while the call was in flight — and ended in a turn of its own, should its end have been reached.
   */
  held(
    call: Pick<ISubscribingCall, 'callId' | 'connectionHandle'> & { presented: IPresented }
  ): void;
  /**
   * What a filter reads of the credential's session `subscription` is in: the one its connection
   * keeps or, for a call in flight whose session is kept no more, the call's own. It has no data once
   * the credential that gave it has ended.
   */
  readBy(subscription: ISubscription): ICallSession | undefined;
  /**
   * What a call presented, its credential resolved to `session` and its request the `number`th its
   * router took. A session the connection keeps under that identifier takes the later of the two
   * ends, timed anew, and the data by the rules of section 13.10; the call then runs with the end
   * kept, and otherwise with its own.
   */
  resolved(
    session: ICredentialSession,
    call: Pick<IPresented, 'by' | 'number' | 'sub'> & {
      connectionHandle: TransportServerConnectionHandle;
    }
  ): IPresented;
  /** Stops every timer and forgets every session, as the router is disposed. */
  [Symbol.dispose](): void;
}

// helpers

/** The later of two ends, none — a session without one — the later of any. */
const laterOf = (first: number | undefined, second: number | undefined): number | undefined => {
  return first === undefined || second === undefined ? undefined : Math.max(first, second);
};

/** Whether its credential is a token of an issuer's, a `JWT` or an access token, which states its end. */
const statesItsEnd = ({ session: { identifier } }: IPresented): boolean => {
  return 'issuer' in identifier;
};

/**
 * Whether `next` gives a session its data in place of `held`, both of its identifier: of two tokens
 * of an issuer's, the one that ends last, and the one taken last of two that end together; of two
 * others, the one taken last (spec 13.10).
 */
const isDataOf = (next: IPresented, held: IPresented): boolean => {
  return !statesItsEnd(next) || next.ownEnd === held.ownEnd
    ? next.number > held.number
    : laterOf(next.ownEnd, held.ownEnd) === next.ownEnd;
};

// definition

/**
 * The credentials' sessions a server's connections keep, on `clock`: each from the first
 * subscription it holds on its connection to its last, its end timed by reading the wall clock again
 * as it comes to be kept, as a renewal moves it, and at each due — a timer of the time left, at most
 * the longest one holds, in place of the one before — so a wall clock set by hand takes effect at the
 * next due. An end reached as it is read is taken in a turn of its own, past the answer of the call
 * that kept it. At its end, by its identifier or its issuer, `onEnd` ends what it bounds on its
 * connection. A timer the clock refuses is told to `onUnarmed`: a renewal then moves nothing, and a
 * session no timer bounds ends as one whose end is reached.
 */
export const createCredentialSessions = ({
  clock,
  notifications,
  onEnd,
  onUnarmed,
}: {
  clock: IClock;
  notifications: INotificationManager;
  /** Ends what a credential's session bounds on its connection: it ended. */
  onEnd: (place: ISubscriptionPlace) => Promise<void>;
  /** Hears what the clock refused a session's timer with. */
  onUnarmed: (reason: unknown, connectionHandle: TransportServerConnectionHandle) => void;
}): ICredentialSessions => {
  // by connection, then by the key the identifier gives
  const kept = new Map<TransportServerConnectionHandle, Map<string, IKept>>();

  const keptOf = (
    { identifier }: Omit<ISubscriptionPlace, 'connectionHandle'>,
    connectionHandle: TransportServerConnectionHandle
  ): IKept | undefined => {
    return kept.get(connectionHandle)?.get(sessionKeyOf(identifier));
  };

  // ! the session a connection authenticated is its connection's, whatever its identifier: it bounds
  // what no call's own credential does, whenever it was subscribed (spec 13.13, item 5)
  const placeOf = ({ by, session }: IPresented): Omit<ISubscriptionPlace, 'connectionHandle'> => {
    return by === 'authentication' ? {} : { identifier: session.identifier };
  };

  const keyOf = (presented: IPresented): string => {
    return sessionKeyOf(placeOf(presented).identifier);
  };

  const forget = (session: IKept): void => {
    const sessions = kept.get(session.connectionHandle);

    clock.clearTimeout(session.timer);
    session.timer = undefined;
    sessions?.delete(keyOf(session.presented));

    if (sessions?.size === 0) {
      kept.delete(session.connectionHandle);
    }
  };

  // ends a session kept: forgotten first, so what its end takes away finds nothing to release
  const end = (session: IKept): Promise<void> => {
    const { connectionHandle } = session;

    forget(session);

    return onEnd({ connectionHandle, ...placeOf(session.presented) });
  };

  // * the wall clock read again, never counted down: the time left to `next` ends the session, or
  // arms the timer toward it. Gives whether the session took that end: a renewal whose timer the
  // clock refuses does not
  const time = (session: IKept, next: number | undefined): boolean => {
    const remaining = next === undefined ? undefined : next - Math.floor(clock.Date.now());
    const timing = session.timing + 1;
    // whether it is kept still, and was not timed again
    const isCurrent = (): boolean => {
      return (
        session.timing === timing &&
        keptOf(placeOf(session.presented), session.connectionHandle) === session
      );
    };
    let timer: TimeoutId | undefined;

    if (remaining !== undefined && remaining > 0) {
      // ! armed before the one it replaces is let go of (decision 0011)
      try {
        timer = clock.setTimeout(
          () => {
            if (isCurrent()) {
              session.timer = undefined;
              time(session, session.end);
            }
          },
          Math.min(remaining, LONGEST_TIMER)
        );
      } catch (reason) {
        onUnarmed(reason, session.connectionHandle);

        // ! an authentication's sooner end is never left to the timer of the later one
        if (
          next !== session.end &&
          !(session.presented.by === 'authentication' && (next ?? 0) < (session.end ?? Infinity))
        ) {
          return false;
        }
      }
    }

    clock.clearTimeout(session.timer);
    session.end = next;
    session.timer = timer;
    session.timing = timing;

    // ! ended in a turn of its own, no timer armed: a session kept by a subscribing call — its
    // resolver's, or its answer's, which reaches its transport in the turn it goes — ends past that
    // answer, never on a call still owed one; one timed again or forgotten meanwhile ends nothing
    if (next !== undefined && timer === undefined) {
      queueMicrotask(() => {
        if (isCurrent()) {
          void end(session);
        }
      });
    }

    return true;
  };

  // what a call presented, brought to the session kept, whatever the order resolutions settle in
  const bring = (session: IKept, presented: IPresented): void => {
    // * an authentication's session is its last one's, end and data (spec 13.13)
    if (presented.by === 'authentication') {
      if (presented.number > session.presented.number && time(session, presented.ownEnd)) {
        session.presented = presented;
      } else {
        session.presented = { ...session.presented, sub: presented.sub };
      }

      return;
    }

    const moved = laterOf(session.end, presented.ownEnd);
    const isTaken = moved === session.end || time(session, moved);

    // ! a `JWT`'s data is that of the token whose end the session keeps (spec 13.10): one whose end
    // it did not take gives it none
    if (isDataOf(presented, session.presented) && (isTaken || !statesItsEnd(presented))) {
      session.presented = presented;
    }
  };

  // a subscription of a session, kept from its first. ! It opens at its credential's own end: the end
  // its call ran with may be that of a session kept before, and ended since
  // * an authentication's is kept from the turn it is taken, whatever it holds: `callId` is none
  const keep = ({
    callId,
    connectionHandle,
    presented,
  }: Omit<Parameters<ICredentialSessions['held']>[0], 'callId'> & {
    callId?: CallId;
  }): void => {
    const calls = callId === undefined ? [] : [callId];
    const session = keptOf(placeOf(presented), connectionHandle);

    if (session !== undefined) {
      for (const each of calls) {
        session.calls.add(each);
      }

      bring(session, presented);

      return;
    }

    const sessions = kept.get(connectionHandle) ?? new Map<string, IKept>();
    const created: IKept = {
      calls: new Set(calls),
      connectionHandle,
      end: presented.ownEnd,
      presented,
      timer: undefined,
      timing: 0,
    };

    sessions.set(keyOf(presented), created);
    kept.set(connectionHandle, sessions);
    time(created, created.end);
  };

  // a subscription gone: its session, once it holds none, is kept no more
  const release = (
    { callId, ...place }: Omit<ISubscriptionPlace, 'connectionHandle'> & { callId: CallId },
    connectionHandle: TransportServerConnectionHandle
  ): void => {
    const session = keptOf(place, connectionHandle);

    session?.calls.delete(callId);

    if (session?.calls.size === 0 && session.presented.by !== 'authentication') {
      forget(session);
    }
  };

  const tracked: INotificationManager = {
    get notifications() {
      return notifications.notifications;
    },

    candidates: (procedureAddress, recipients) => {
      return notifications.candidates(procedureAddress, recipients);
    },
    clean: (connectionHandle) => {
      notifications.clean(connectionHandle);

      for (const session of kept.get(connectionHandle)?.values() ?? []) {
        forget(session);
      }
    },
    gauges: () => {
      return notifications.gauges();
    },
    has: (callId, connectionHandle) => {
      return notifications.has(callId, connectionHandle);
    },
    pacingOf: (callId, connectionHandle) => {
      return notifications.pacingOf(callId, connectionHandle);
    },
    presentedOf: (callId, connectionHandle) => {
      return notifications.presentedOf(callId, connectionHandle);
    },
    seriesOf: (callId, connectionHandle) => {
      return notifications.seriesOf(callId, connectionHandle);
    },
    register: (procedureAddress, subscription) => {
      const callId = notifications.register(procedureAddress, subscription);
      const { connectionHandle, presented } = subscription;

      if (presented !== undefined) {
        keep({ callId, connectionHandle, presented });
      }

      return callId;
    },
    subscriptionOf: (procedureAddress, place) => {
      return notifications.subscriptionOf(procedureAddress, place);
    },
    subscriptions: (connectionHandle) => {
      return notifications.subscriptions(connectionHandle);
    },
    unregister: (callId, connectionHandle) => {
      const subscription = notifications.subscriptions(connectionHandle).find((held) => {
        return held.callId === callId;
      });
      const unregistered = notifications.unregister(callId, connectionHandle);

      if (subscription !== undefined) {
        release(subscription, connectionHandle);
      }

      return unregistered;
    },
  };

  return {
    notifications: tracked,

    clear: (connectionHandle) => {
      for (const session of kept.get(connectionHandle)?.values() ?? []) {
        forget(session);
      }
    },
    end: async (identifier) => {
      const ending = kept
        .values()
        .flatMap((sessions) => {
          return sessions.values();
        })
        .filter(({ presented }) => {
          return isNamedBy(presented, identifier);
        })
        .toArray();

      await Promise.all(ending.map(end));
    },
    endPast: (connectionHandle) => {
      const session = keptOf({}, connectionHandle);

      if (session?.end !== undefined && session.end <= Math.floor(clock.Date.now())) {
        void end(session);
      }
    },
    endSessionsOf: async (issuer) => {
      const ending = kept
        .values()
        .flatMap((sessions) => {
          return sessions.values();
        })
        .filter(
          ({
            presented: {
              session: { identifier },
            },
          }) => {
            return 'issuer' in identifier && identifier.issuer === issuer;
          }
        )
        .toArray();

      await Promise.all(ending.map(end));
    },
    held: (call) => {
      const { callId, connectionHandle } = call;
      const subscription = notifications.subscriptions(connectionHandle).find((each) => {
        return each.callId === callId;
      });

      // a call whose answer did not go out, or that holds no subscription of that session, keeps
      // nothing
      if (
        subscription === undefined ||
        sessionKeyOf(subscription.identifier) !== keyOf(call.presented) ||
        keptOf(placeOf(call.presented), connectionHandle)?.calls.has(callId) === true
      ) {
        return;
      }

      keep(call);
    },
    gauges: () => {
      let authenticated = 0;
      let timed = 0;

      for (const sessions of kept.values()) {
        for (const { presented, timer } of sessions.values()) {
          if (presented.by === 'authentication') {
            authenticated += 1;
          } else {
            timed += timer === undefined ? 0 : 1;
          }
        }
      }

      return gaugesOf({
        connectionHandles: kept.keys(),
        counts: {
          authenticatedSessions: authenticated,
          credentialSessions: entriesOf(kept) - authenticated,
          timedCredentialSessions: timed,
        },
      });
    },
    readBy: (subscription) => {
      const { callId, connectionHandle } = subscription;
      const session = keptOf(subscription, connectionHandle);
      const presented = session?.presented ?? notifications.presentedOf(callId, connectionHandle);

      if (presented === undefined) {
        return undefined;
      }

      const { ownEnd, session: read } = presented;
      const isPast = ownEnd !== undefined && ownEnd <= Math.floor(clock.Date.now());

      return Object.freeze({
        data: isPast ? undefined : read.data,
        end: session === undefined ? ownEnd : session.end,
        identifier: read.identifier,
      });
    },
    resolved: (session, { by, connectionHandle, number, sub }) => {
      const presented = { by, number, ownEnd: session.end, session, sub };

      if (by === 'authentication') {
        keep({ connectionHandle, presented });

        return presented;
      }

      const held = keptOf(placeOf(presented), connectionHandle);

      if (held === undefined) {
        return presented;
      }

      bring(held, presented);

      return { ...presented, session: Object.freeze({ ...session, end: held.end }) };
    },
    [Symbol.dispose]: () => {
      for (const sessions of kept.values()) {
        for (const session of sessions.values()) {
          clock.clearTimeout(session.timer);
        }
      }

      kept.clear();
    },
  };
};
