// ── Session manager ───────────────────────────────────────────────────────────

// dependencies

import type { TransportServerConnectionHandle } from '../../transport/server/types';
import {
  assertHeld,
  guardedClock,
  type IClock,
  PLATFORM_CLOCK,
  type TimeoutId,
} from '../../transport/shared/clock';
import { createEmitter, createTell } from '../../transport/shared/emitter';
import { ProgrammerError } from '../../transport/shared/errors';
import { gaugesOf, mergeGauges } from '../../transport/shared/gauges';
import { createEventMethods } from '../../transport/shared/lifecycle';
import { SESSION_TOKEN_BYTES } from '../shared/constants';
import { DisconnectError } from '../shared/errors';
import { drawSessionToken, isSessionToken } from '../shared/identifiers';
import type { SessionToken } from '../shared/types';
import { areSimilar } from './are-similar';
import {
  CONNECTION_INACTIVITY_TIMEOUT_CHANGED_EVENT,
  CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT,
  CREATED_EVENT,
  DATA_CHANGED_EVENT,
  DELETED_EVENT,
  FILTERED_DATA_OF,
  LAST_ACTIVITY_CHANGED_EVENT,
  REPORT_TO,
  SESSION_INACTIVITY_TIMEOUT_CHANGED_EVENT,
  SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT,
  UPDATED_EVENT,
} from './constants';
import type {
  ISession,
  ISessionManager,
  ISessionManagerOptions,
  ISessionManagerTimers,
  ISessionTimeoutIds,
  SESSION_MANAGER_EVENTS,
  SessionManagerEventMap,
} from './types';

export {
  CONNECTION_INACTIVITY_TIMEOUT_CHANGED_EVENT,
  CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT,
  CREATED_EVENT,
  DATA_CHANGED_EVENT,
  DELETED_EVENT,
  LAST_ACTIVITY_CHANGED_EVENT,
  SESSION_INACTIVITY_TIMEOUT_CHANGED_EVENT,
  SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT,
  UPDATED_EVENT,
} from './constants';
export { SESSION_TOKEN_BYTES } from '../shared/constants';
export { LONGEST_TIMER, PLATFORM_CLOCK } from '../../transport/shared/clock';
export type { IClock, TimeoutId } from '../../transport/shared/clock';
export { GenericError, ProgrammerError } from '../../transport/shared/errors';
export type { IEventIteratorOptions, IGauges } from '../../transport/shared/types';
export type { SessionToken } from '../shared/types';
export type {
  ISession,
  ISessionChange,
  ISessionManager,
  ISessionManagerOptions,
  ISessionManagerTimers,
  ISessionTimeoutIds,
  SESSION_MANAGER_EVENTS,
  SessionManagerEventMap,
  SessionManagerOnInactivityTimeoutCallback,
  SessionManagerOnSessionCallback,
} from './types';

// types

export type DEFAULTS = typeof DEFAULTS;

// a session as the manager stores it: both its timeouts held
type StoredSession<Data> = ISession<Data> & {
  connectionInactivityTimeout: number;
  sessionInactivityTimeout: number;
};

// constants

/** A session stored without its timeouts holds both without end: the application gives its own. */
export const DEFAULTS = Object.freeze({
  connectionInactivityTimeout: Infinity,
  sessionInactivityTimeout: Infinity,
});

// helpers

/**
 * An inactivity timeout as the manager stores it: held, or `fallback` when left out. One neither
 * `Infinity` nor from 1 to the longest a timer waits, 0 among them, is a {@link ProgrammerError}.
 */
const resolveTimeout = (timeout: number | undefined, fallback: number): number => {
  return timeout === undefined ? fallback : assertHeld('an inactivity timeout', timeout);
};

/** Each connection's two timers, on `clock`, in a record made on the first one set. */
export const createTimers = (clock: IClock): ISessionManagerTimers => {
  const timeoutIdsByConnection = new Map<TransportServerConnectionHandle, ISessionTimeoutIds>();

  const timeoutIdsOf = (connectionHandle: TransportServerConnectionHandle): ISessionTimeoutIds => {
    let timeoutIds = timeoutIdsByConnection.get(connectionHandle);

    if (timeoutIds === undefined) {
      timeoutIds = { connectionTimeoutId: undefined, sessionTimeoutId: undefined };
      timeoutIdsByConnection.set(connectionHandle, timeoutIds);
    }

    return timeoutIds;
  };

  const clearConnectionInactivityTimeout = (
    connectionHandle: TransportServerConnectionHandle
  ): void => {
    clock.clearTimeout(timeoutIdsByConnection.get(connectionHandle)?.connectionTimeoutId);
  };
  const clearSessionInactivityTimeout = (
    connectionHandle: TransportServerConnectionHandle
  ): void => {
    clock.clearTimeout(timeoutIdsByConnection.get(connectionHandle)?.sessionTimeoutId);
  };
  const clearInactivityTimeout = (connectionHandle: TransportServerConnectionHandle): void => {
    clearConnectionInactivityTimeout(connectionHandle);
    clearSessionInactivityTimeout(connectionHandle);
  };

  return {
    clearConnectionInactivityTimeout,
    clearInactivityTimeout,
    clearSessionInactivityTimeout,
    create: (connectionHandle) => {
      clearInactivityTimeout(connectionHandle);
      timeoutIdsByConnection.set(connectionHandle, {
        connectionTimeoutId: undefined,
        sessionTimeoutId: undefined,
      });
    },
    gauges: () => {
      return gaugesOf({
        connectionHandles: timeoutIdsByConnection.keys(),
        counts: { timedConnections: timeoutIdsByConnection.size },
      });
    },
    delete: (connectionHandle) => {
      if (!timeoutIdsByConnection.has(connectionHandle)) {
        return false;
      }

      // stop the timers first, then forget them
      clearInactivityTimeout(connectionHandle);

      return timeoutIdsByConnection.delete(connectionHandle);
    },
    setConnectionInactivityTimeout: (timeoutId, connectionHandle) => {
      const timeoutIds = timeoutIdsOf(connectionHandle);

      clock.clearTimeout(timeoutIds.connectionTimeoutId);
      timeoutIds.connectionTimeoutId = timeoutId;
    },
    setSessionInactivityTimeout: (timeoutId, connectionHandle) => {
      const timeoutIds = timeoutIdsOf(connectionHandle);

      clock.clearTimeout(timeoutIds.sessionTimeoutId);
      timeoutIds.sessionTimeoutId = timeoutId;
    },
    [Symbol.dispose]: () => {
      for (const connectionHandle of timeoutIdsByConnection.keys()) {
        clearInactivityTimeout(connectionHandle);
      }

      timeoutIdsByConnection.clear();
    },
  };
};

// definition

/**
 * The sessions of a router server, by connection: each one's token, which the router announces to
 * its connection when it changes, its data, and the two inactivity timers that tell the router when
 * to drop it.
 *
 * Nothing handed in or out is shared with what is stored: `data` must be structured-cloneable. Its
 * timers run on its `clock`, which reads its activity too: a timeout is held rounded to the nearest
 * whole millisecond, one that is not from 1 to the longest a timer waits, 0 among them, is a
 * {@link ProgrammerError}, and never is `Infinity`.
 *
 * What a listener throws is reported by the server that holds the manager. It is unseen with no
 * server, or when what the server's builder gives calls the manager method by method: a copy made
 * by a spread keeps the report. A manager written by hand handles its own listeners' throws.
 *
 * @example
 * import { createSessionManager } from '@francisdesjardins/bead/session-manager';
 *
 * using sessions = createSessionManager<{ username: string }>();
 *
 * sessions.on('sessionInactivityTimeoutReached', (session) => {
 *   sessions.delete(session.connectionHandle);
 * });
 *
 * const session = sessions.getOrElseSet('type=WS;ip=127.0.0.1;port=50000;ordinal=1');
 *
 * session.data = { username: 'guest' };
 * session.sessionInactivityTimeout = 10_000;
 *
 * sessions.updateData(session);
 * sessions.updateSessionInactivityTimeout(session);
 */
export const createSessionManager = <Data>(
  options?: ISessionManagerOptions
): ISessionManager<Data> => {
  const clock = options?.clock ?? PLATFORM_CLOCK;
  const defaultConnectionInactivityTimeout = assertHeld(
    'connectionInactivityTimeout',
    options?.connectionInactivityTimeout ?? DEFAULTS.connectionInactivityTimeout
  );
  const defaultSessionInactivityTimeout = assertHeld(
    'sessionInactivityTimeout',
    options?.sessionInactivityTimeout ?? DEFAULTS.sessionInactivityTimeout
  );

  const emitter = createEmitter<SessionManagerEventMap<Data>>();
  // by token, so a draw or a check costs nothing however many sessions there are, and by
  // connection through the token each one holds
  const sessions = new Map<SessionToken, StoredSession<Data>>();
  const tokens = new Map<TransportServerConnectionHandle, SessionToken>();

  // `emit` stays in here: only the manager says what happened to its sessions
  // oxlint-disable-next-line typescript/unbound-method -- `createEventMethods` returns arrow functions, which have no `this` to lose
  const { emit: _emit, ...eventMethods } = createEventMethods(emitter, () => {
    return manager;
  });

  const copyOf = <Session extends ISession<Data>>(session: Session): Session => {
    return structuredClone(session);
  };

  // where its server reports a listener's throw, given through its port; none with no server
  let report:
    | ((error: Error, connectionHandle?: TransportServerConnectionHandle) => void)
    | undefined;
  // ! each of its timers is armed and cleared on this one, never on `clock`: one armed there would
  // fire once its clear failed (decision 0011)
  const timing = guardedClock(clock, (reason) => {
    report?.(reason);
  });
  const timers = createTimers(timing);
  const tell = createTell<SessionManagerEventMap<Data>, TransportServerConnectionHandle>(
    emitter,
    (error, connectionHandle) => {
      if (connectionHandle !== undefined) {
        report?.(error, connectionHandle);
      }
    }
  );

  // an event's copies are made only when someone will receive them: activity comes with every message
  const tellIfHeard = <K extends SESSION_MANAGER_EVENTS>(
    event: K,
    {
      connectionHandle,
      params,
    }: {
      connectionHandle: TransportServerConnectionHandle;
      params: () => SessionManagerEventMap<Data>[K];
    }
  ): void => {
    if (emitter.listenerCount(event) > 0) {
      tell(event, params(), { connectionHandle });
    }
  };

  const storedOf = (
    connectionHandle: TransportServerConnectionHandle
  ): StoredSession<Data> | undefined => {
    const token = tokens.get(connectionHandle);

    return token === undefined ? undefined : sessions.get(token);
  };

  // a token given to `set` is one the wire can carry, and no other connection holds it
  const assertSessionToken = (
    sessionToken: unknown,
    connectionHandle: TransportServerConnectionHandle
  ): void => {
    if (!isSessionToken(sessionToken)) {
      throw new ProgrammerError(
        `a session token is ${String(SESSION_TOKEN_BYTES)} bytes in unpadded base64url, not all zero`
      );
    }

    const holder = sessions.get(sessionToken);

    if (holder !== undefined && holder.connectionHandle !== connectionHandle) {
      throw new ProgrammerError('this session token belongs to another connection');
    }
  };

  // what fires is the session as it is then, not as it was when the timer was set
  const reach = (
    event: CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT | SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT,
    connectionHandle: TransportServerConnectionHandle
  ): void => {
    const session = storedOf(connectionHandle);

    if (session !== undefined) {
      tellIfHeard(event, {
        connectionHandle,
        params: () => {
          return [copyOf(session)];
        },
      });
    }
  };

  // ! a timer is armed before anything it replaces is touched: a clock that refuses it throws here,
  // and leaves the manager as it was (decision 0011). None for a timeout without end
  const armOf = (
    event: CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT | SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT,
    {
      connectionHandle,
      timeout,
    }: { connectionHandle: TransportServerConnectionHandle; timeout: number }
  ): TimeoutId | undefined => {
    return Number.isFinite(timeout)
      ? timing.setTimeout(() => {
          reach(event, connectionHandle);
        }, timeout)
      : undefined;
  };

  // a timer armed by `armOf` in place of the one it replaces, which stops; none stops it alone
  const swap = (
    event: CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT | SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT,
    {
      connectionHandle,
      timeoutId,
    }: { connectionHandle: TransportServerConnectionHandle; timeoutId: TimeoutId | undefined }
  ): void => {
    const isConnection = event === CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT;

    if (timeoutId === undefined) {
      if (isConnection) {
        timers.clearConnectionInactivityTimeout(connectionHandle);
      } else {
        timers.clearSessionInactivityTimeout(connectionHandle);
      }
    } else if (isConnection) {
      timers.setConnectionInactivityTimeout(timeoutId, connectionHandle);
    } else {
      timers.setSessionInactivityTimeout(timeoutId, connectionHandle);
    }
  };

  // the copy of its data each stored session gives notifications' filters, which goes with it
  const filteredData = new WeakMap<StoredSession<Data>, { readonly data: Data | undefined }>();

  let isDisposed = false;

  // stamps a session's activity now and restarts both its timers; the stored session, not a copy
  const stamp = (
    connectionHandle: TransportServerConnectionHandle
  ): StoredSession<Data> | undefined => {
    const storedSession = storedOf(connectionHandle);

    if (storedSession === undefined) {
      return undefined;
    }

    const newActivity = clock.Date.now();
    const oldActivity = storedSession.lastActivity;

    storedSession.lastActivity = newActivity;

    // activity restarts both timers, even within the same millisecond
    manager.resetConnectionInactivityTimeout(
      storedSession,
      storedSession.connectionInactivityTimeout
    );
    manager.resetSessionInactivityTimeout(storedSession, storedSession.sessionInactivityTimeout);

    if (newActivity !== oldActivity) {
      tellIfHeard(LAST_ACTIVITY_CHANGED_EVENT, {
        connectionHandle,
        params: () => {
          return [{ newValue: newActivity, oldValue: oldActivity, session: copyOf(storedSession) }];
        },
      });
    }

    return storedSession;
  };

  const manager: ISessionManager<Data> = {
    ...eventMethods,

    get clock() {
      return clock;
    },
    get timers() {
      return timers;
    },

    connectionHandles: () => {
      return [...tokens.keys()];
    },
    create: (connectionHandle) => {
      return {
        connectionHandle,
        connectionInactivityTimeout: Infinity,
        data: undefined,
        lastActivity: clock.Date.now(),
        sessionInactivityTimeout: Infinity,
        sessionToken: undefined,
      };
    },
    delete: (connectionHandle) => {
      const session = storedOf(connectionHandle);

      if (session === undefined) {
        return false;
      }

      tokens.delete(connectionHandle);

      if (session.sessionToken !== undefined) {
        sessions.delete(session.sessionToken);
      }

      timers.delete(connectionHandle);

      tellIfHeard(DELETED_EVENT, {
        connectionHandle,
        params: () => {
          return [copyOf(session)];
        },
      });

      return true;
    },
    gauges: () => {
      const timed = timers.gauges();
      let untied = 0;

      for (const connectionHandle of timed.connectionHandles) {
        untied += tokens.has(connectionHandle) ? 0 : 1;
      }

      return mergeGauges([
        gaugesOf({
          anomalies:
            untied === 0 ? [] : [`${String(untied)} connections keep timers with no session`],
          connectionHandles: tokens.keys(),
          counts: { sessions: sessions.size },
        }),
        timed,
      ]);
    },
    get: (connectionHandle) => {
      const session = storedOf(connectionHandle);

      return session === undefined ? undefined : copyOf(session);
    },
    getAll: () => {
      return sessions
        .values()
        .map((session) => {
          return copyOf(session);
        })
        .toArray();
    },
    getOrElseSet: (connectionHandle) => {
      return manager.get(connectionHandle) ?? manager.set(manager.create(connectionHandle));
    },
    has: (connectionHandle) => {
      return tokens.has(connectionHandle);
    },
    resetConnectionInactivityTimeout: ({ connectionHandle }, given) => {
      const timeout = assertHeld('a connection inactivity timeout', given);

      // the successor first, then swapped in: a refusal leaves the live timer running
      swap(CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT, {
        connectionHandle,
        timeoutId: tokens.has(connectionHandle)
          ? armOf(CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT, { connectionHandle, timeout })
          : undefined,
      });
    },
    resetSessionInactivityTimeout: ({ connectionHandle }, given) => {
      const timeout = assertHeld('a session inactivity timeout', given);

      // the successor first, then swapped in: a refusal leaves the live timer running
      swap(SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT, {
        connectionHandle,
        timeoutId: tokens.has(connectionHandle)
          ? armOf(SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT, { connectionHandle, timeout })
          : undefined,
      });
    },
    set: (session) => {
      // a resolver that finishes once its server is gone has nowhere left to store a session
      if (isDisposed) {
        throw new DisconnectError('the sessions were disposed');
      }

      const { connectionHandle } = session;
      const storedSession = storedOf(connectionHandle);
      const isNew = session.sessionToken === undefined;

      // everything that can throw runs before anything is stored, so a throw leaves the manager as
      // it was
      if (!isNew) {
        assertSessionToken(session.sessionToken, connectionHandle);
      }

      const sessionToken =
        session.sessionToken ??
        drawSessionToken((token) => {
          return sessions.has(token);
        });
      const nextSession = copyOf({
        ...session,
        connectionInactivityTimeout: resolveTimeout(
          session.connectionInactivityTimeout,
          defaultConnectionInactivityTimeout
        ),
        sessionInactivityTimeout: resolveTimeout(
          session.sessionInactivityTimeout,
          defaultSessionInactivityTimeout
        ),
        sessionToken,
      });
      const isSimilar = storedSession !== undefined && areSimilar(storedSession, nextSession);
      // the timers follow what is stored: a new session, or one where none was, starts over with no
      // timer, and a timeout that changed restarts its own
      const isFresh = isNew || storedSession === undefined;
      const restartsConnection =
        isFresh ||
        storedSession.connectionInactivityTimeout !== nextSession.connectionInactivityTimeout;
      const restartsSession =
        isFresh || storedSession.sessionInactivityTimeout !== nextSession.sessionInactivityTimeout;
      // ! prepared before the commit: a timer the clock refuses stops the one prepared before it,
      // and nothing is stored
      const connectionTimeoutId = restartsConnection
        ? armOf(CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT, {
            connectionHandle,
            timeout: nextSession.connectionInactivityTimeout,
          })
        : undefined;
      let sessionTimeoutId: TimeoutId | undefined;

      try {
        sessionTimeoutId = restartsSession
          ? armOf(SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT, {
              connectionHandle,
              timeout: nextSession.sessionInactivityTimeout,
            })
          : undefined;
      } catch (reason) {
        timing.clearTimeout(connectionTimeoutId);

        throw reason;
      }

      if (storedSession?.sessionToken !== undefined) {
        sessions.delete(storedSession.sessionToken);
      }

      sessions.set(sessionToken, nextSession);
      tokens.set(connectionHandle, sessionToken);

      if (isFresh) {
        timers.create(connectionHandle);
      }

      if (restartsConnection) {
        swap(CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT, {
          connectionHandle,
          timeoutId: connectionTimeoutId,
        });
      }

      if (restartsSession) {
        swap(SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT, {
          connectionHandle,
          timeoutId: sessionTimeoutId,
        });
      }

      if (storedSession === undefined) {
        tellIfHeard(CREATED_EVENT, {
          connectionHandle,
          params: () => {
            return [copyOf(nextSession)];
          },
        });
      } else if (!isSimilar) {
        tellIfHeard(UPDATED_EVENT, {
          connectionHandle,
          params: () => {
            return [copyOf(nextSession)];
          },
        });
      }

      return copyOf(nextSession);
    },
    updateConnectionInactivityTimeout: (session) => {
      const storedSession = storedOf(session.connectionHandle);

      if (storedSession === undefined) {
        return undefined;
      }

      const newTimeout = resolveTimeout(
        session.connectionInactivityTimeout,
        defaultConnectionInactivityTimeout
      );
      const oldTimeout = storedSession.connectionInactivityTimeout;

      if (newTimeout !== oldTimeout) {
        // armed before it is stored: a refusal keeps the stored timeout and its live timer
        const timeoutId = armOf(CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT, {
          connectionHandle: storedSession.connectionHandle,
          timeout: newTimeout,
        });

        storedSession.connectionInactivityTimeout = newTimeout;
        swap(CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT, {
          connectionHandle: storedSession.connectionHandle,
          timeoutId,
        });
        tellIfHeard(CONNECTION_INACTIVITY_TIMEOUT_CHANGED_EVENT, {
          connectionHandle: storedSession.connectionHandle,
          params: () => {
            return [{ newValue: newTimeout, oldValue: oldTimeout, session: copyOf(storedSession) }];
          },
        });
      }

      return copyOf(storedSession);
    },
    updateData: (session) => {
      const storedSession = storedOf(session.connectionHandle);

      if (storedSession === undefined) {
        return undefined;
      }

      const newData = structuredClone(session.data);
      const oldData = storedSession.data;
      // compared before anything is stored, so a throw leaves the manager as it was
      const isSimilar = areSimilar(newData, oldData);

      storedSession.data = newData;
      filteredData.delete(storedSession);

      if (!isSimilar) {
        tellIfHeard(DATA_CHANGED_EVENT, {
          connectionHandle: storedSession.connectionHandle,
          params: () => {
            return [
              {
                newValue: structuredClone(newData),
                oldValue: oldData,
                session: copyOf(storedSession),
              },
            ];
          },
        });
      }

      return copyOf(storedSession);
    },
    sessionTokenOf: (connectionHandle) => {
      return tokens.get(connectionHandle);
    },
    touch: (connectionHandle) => {
      return stamp(connectionHandle) !== undefined;
    },
    updateLastActivity: (session) => {
      const storedSession = stamp(session.connectionHandle);

      return storedSession === undefined ? undefined : copyOf(storedSession);
    },
    updateSessionInactivityTimeout: (session) => {
      const storedSession = storedOf(session.connectionHandle);

      if (storedSession === undefined) {
        return undefined;
      }

      const newTimeout = resolveTimeout(
        session.sessionInactivityTimeout,
        defaultSessionInactivityTimeout
      );
      const oldTimeout = storedSession.sessionInactivityTimeout;

      if (newTimeout !== oldTimeout) {
        // armed before it is stored: a refusal keeps the stored timeout and its live timer
        const timeoutId = armOf(SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT, {
          connectionHandle: storedSession.connectionHandle,
          timeout: newTimeout,
        });

        storedSession.sessionInactivityTimeout = newTimeout;
        swap(SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT, {
          connectionHandle: storedSession.connectionHandle,
          timeoutId,
        });
        tellIfHeard(SESSION_INACTIVITY_TIMEOUT_CHANGED_EVENT, {
          connectionHandle: storedSession.connectionHandle,
          params: () => {
            return [{ newValue: newTimeout, oldValue: oldTimeout, session: copyOf(storedSession) }];
          },
        });
      }

      return copyOf(storedSession);
    },
    [FILTERED_DATA_OF]: (connectionHandle) => {
      const session = storedOf(connectionHandle);

      if (session === undefined) {
        return undefined;
      }

      const copy = filteredData.get(session) ?? { data: structuredClone(session.data) };

      filteredData.set(session, copy);

      return copy.data;
    },
    // ! a function the server calls, never a value it sets: a wrapper made by a spread copies the
    // function, which reaches this manager's own state
    [REPORT_TO]: (given) => {
      report = given;
    },
    [Symbol.dispose]: () => {
      isDisposed = true;
      timers[Symbol.dispose]();
      sessions.clear();
      tokens.clear();
    },
  };

  return manager;
};
