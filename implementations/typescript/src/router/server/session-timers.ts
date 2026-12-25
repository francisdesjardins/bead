// ── Session timers ────────────────────────────────────────────────────────────

// dependencies

import type { TransportServerConnectionHandle } from '../../transport/server/types';
import type { IClock } from '../../transport/shared/clock';
import { gaugesOf } from '../../transport/shared/gauges';
import type { ISessionManagerTimers, ISessionTimeoutIds } from './types';

// definition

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
