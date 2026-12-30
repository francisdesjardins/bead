// ── Server ────────────────────────────────────────────────────────────────────

// dependencies

import {
  CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT,
  CONNECTION_SESSION_ENDED,
  CONNECTION_SESSION_OF,
  CREATED_EVENT,
  DELETED_EVENT,
  DISPOSE_FAILURE,
  FILTERED_DATA_OF,
  HAS_AUTHENTICATED,
  HAS_SESSION_ENDED,
  IS_ACTIVITY_HEARD,
  REPORT_TO,
  SESSION_CAME_IN,
  SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT,
  TELLING,
  UPDATED_EVENT,
} from './router/server-constants';
import {
  createRouterServer,
  requireCredential,
  requireSession,
  shareLegBSession,
} from './router/router-server';
import { createSessionManager } from './credentials/session-manager';
import type { SESSION_MANAGER_EVENTS } from './router/server-types';
import type { ICallSession, SessionCameIn } from './router/types';
import { connectionSessionOf } from './credentials/call-session';
import { createServiceManager } from './service/service-manager';
import { createTelling } from './router/telling';
import type {
  TransportServerConnectionHandle,
  TransportServerEventMap,
} from './transport/server-types';
import { assertHeld, clockOf, guardedClock, runEach, type TimeoutId } from './runtime/clock';
import { CLOSE_EVENT, CONNECTION_EVENT, LISTEN_EVENT, MESSAGE_EVENT } from './transport/constants';
import { ProgrammerError, toError } from './transport/errors';
import { gaugesOf } from './transport/gauges';
import type { ITransportMessage } from './transport/types';
import { healthOf, layerGaugesOf, type ServerGauges } from './health';
import type {
  IServer,
  IServerLayers,
  IServerLayersInternal,
  IServerOptions,
  IServerTransportLike,
} from './server-types';

export { attachReporter, reporterOf } from './failures/reports';
export type { IPartReport } from './failures/reports';
export {
  CLIENT_FAILURES,
  createMetricsRegistry,
  CredentialScheme,
  DisconnectError,
  errorLineOf,
  escapedOf,
  FailureError,
  FailureScope,
  INTAKE_DEFAULTS,
  LIMIT_DEFAULTS,
  METRICS_CONTENT_TYPE,
  METRICS_REGISTRY_DEFAULTS,
  PACING_DEFAULTS,
  ProtocolCode,
  requireCredential,
  requireSession,
  SERVER_FAILURES,
  shareLegBSession,
} from './router/router-server';
export { LONGEST_TIMER, PLATFORM_CLOCK } from './runtime/clock';
export type { IClock, TimeoutId } from './runtime/clock';
export { CancelError, GenericError, ProgrammerError, TimeoutError } from './transport/errors';
export type {
  AccessRefusalStage,
  AdmissionFailure,
  IAccessRefusal,
  IAdmissionRequest,
  IBeforeRequest,
  ICallSession,
  IConnectionTarget,
  ICredentials,
  IDestination,
  IDestinationOptions,
  IDestinationRegistration,
  IIntakeLimits,
  IMetricFamily,
  IMetricFamilyOptions,
  IMetricReading,
  IMetricSample,
  IMetricsExposition,
  IMetricsRegistry,
  IMetricsRegistryOptions,
  IntakeLimitsOptions,
  IPacingLimits,
  IRelayOptions,
  IRouterLimits,
  IRouterServerOptions,
  ISessionRequest,
  NotificationKey,
  PacingLimitsOptions,
  RelayTarget,
  RequestCredential,
  RouterLimitsOptions,
  SessionIdentifier,
  SessionOf,
  TransportServerConnectionHandle,
} from './router/router-server';
export type { ISession, ISessionManager } from './router/server-types';
export type { ITransportServerConnection } from './transport/server-types';
export type { IGauges } from './transport/types';
export type { IServer, IServerLayers, IServerOptions, IServerTransportLike } from './server-types';
export { WARNING_RATIO } from './health';
export type { HealthStatus, IHealth, IHealthCheck, ILayerGauges, ServerGauges } from './health';

// interfaces

// how long a connection's session lasts, which each call that runs in it reads as it is answered
interface ILife {
  isEnded: boolean;
}

// what the server reads of the session an event tells: its connection
interface ITold {
  connectionHandle: TransportServerConnectionHandle;
}

// definition

/**
 * A server from its layers, bottom up: the transport server, the router built on it, the services
 * built on the router, and the sessions whose tokens the router announces to their connections as
 * they change. The sessions are this package's unless others are given.
 *
 * A session is made by a request: the resolver of the procedure that opens one — with credentials,
 * say — stores it with `sessions.set`, and the others take `requireSession` as their
 * `beforeRequest`, which refuses a call in none with SESSION_REQUIRED. A request runs in its
 * connection's session, its data the call's, when it presents none, or that session's token as
 * `OPAQUE`, compared in constant time; one presenting another token is refused with
 * SESSION_REQUIRED, whatever its procedure requires (spec 13.5). One presenting a `JWT` or an
 * `ELSEWHERE` runs in the credential's session its options' `credentials` resolve it to, never its
 * connection's. A procedure that closes a session calls
 * `sessions.delete` before it answers, so the next answer to go out announces the end: its own, or
 * the failure that ends one of the connection's subscriptions. Each message from a connection is
 * activity for it. When the connection timeout of a session passes, its connection is closed; when
 * its session timeout passes, the session ends and the connection stays, its idleness counted
 * afresh against the server's own connection timeout, and none of the notifications it subscribed
 * to stay: each subscription is ended with SESSION_REQUIRED. A listen held over HTTP is no
 * silence: no connection timeout runs while one is, and each counts anew from its end; a session
 * timeout counts messages alone (spec 13.7). A connection that closes takes its session with it,
 * and a session stored for a connection already closed goes at once.
 *
 * Every layer runs on the transport's clock: the router is built with it, and the builder of the
 * sessions is given it. A clock its options give that differs from the transport's, or a layer
 * built on another, is a {@link ProgrammerError}.
 *
 * @example
 * import { createServer } from '@francisdesjardins/bead/server';
 * import { createWebSocketTransportServer } from '@francisdesjardins/bead/websocket-transport-server';
 *
 * const server = createServer({ transport: createWebSocketTransportServer({ WebSocketServer }) });
 *
 * server.router.on('error', (error, connectionHandle) => {
 *   console.error(connectionHandle, error);
 * });
 * await server.transport.start({ port });
 */
export const createServer = <Transport extends IServerTransportLike, Data = unknown>(
  layers: IServerLayers<Transport, Data>,
  options?: IServerOptions
): IServer<Transport, Data> => {
  const {
    router: createRouter = createRouterServer,
    services: createServices = createServiceManager,
    sessions: createSessions,
    transport,
  }: IServerLayersInternal<Transport, Data> = layers;
  const clock = clockOf(
    { beneath: transport.clock, given: options?.clock },
    { below: 'its transport', layer: 'a server' }
  );

  // ! never passed over: the defaults would reach none of the sessions the layer builds
  if (createSessions !== undefined && options?.sessions !== undefined) {
    throw new ProgrammerError("a server's sessions are its layer's or its options', not both");
  }

  // held as it is built, as a transfer's inactivity is, rather than refused as a timer is armed
  const connectionInactivityTimeout = assertHeld(
    "a connection's inactivity timeout",
    options?.connectionInactivityTimeout ?? Infinity
  );

  // its router's too: what its sessions tell of a message and of a close is told within it
  // (spec 9.0; decision 0045)
  const telling = createTelling();
  const sessions =
    createSessions === undefined
      ? createSessionManager<Data>({ ...options?.sessions, clock })
      : createSessions({ clock });

  // sessions a builder made on another clock come apart, refused
  try {
    clockOf(
      { beneath: clock, given: sessions.clock },
      { below: 'its server', layer: "a server's session manager" }
    );
  } catch (reason) {
    sessions[Symbol.dispose]();

    throw reason;
  }

  // the connections the transport holds: only these keep a session. The router keeps its own; this
  // one hears of a connection before the router and forgets it first, so a session a close ends
  // finds its connection gone, and asks the router for nothing on it
  const connections = new Set<TransportServerConnectionHandle>();
  // the connections being closed, so each is asked to close once
  const closing = new Set<TransportServerConnectionHandle>();
  // the connections with no session, each with the timer that closes it once silent, when one runs
  const idle = new Map<TransportServerConnectionHandle, TimeoutId | undefined>();
  // the listens each connection holds: a second comes before the first it replaces ends
  const listens = new Map<TransportServerConnectionHandle, number>();
  // what its dispose gives, kept for a later one; set, it marks the server disposed
  let disposed: Promise<void> | undefined;

  // ! each of its timers is armed and cleared on this one, never on `clock`: one armed there would
  // fire once its clear failed (decision 0011)
  const timing = guardedClock(clock, (reason) => {
    router.report(reason);
  });

  const stopWaiting = (connectionHandle: TransportServerConnectionHandle): void => {
    timing.clearTimeout(idle.get(connectionHandle));
    idle.delete(connectionHandle);
  };

  // a connection that was never opened or is gone keeps nothing
  const forgetConnection = (connectionHandle: TransportServerConnectionHandle): void => {
    connections.delete(connectionHandle);
    listens.delete(connectionHandle);
    stopWaiting(connectionHandle);

    if (sessions.has(connectionHandle)) {
      sessions.delete(connectionHandle);
    }
  };

  // a close that fails is the router's to report, with the connection; one the transport no longer
  // holds tells no `close`, so what it left goes now
  const close = (connectionHandle: TransportServerConnectionHandle): void => {
    if (closing.has(connectionHandle)) {
      return;
    }

    closing.add(connectionHandle);
    transport
      .close(connectionHandle)
      .then(
        (isClosed) => {
          if (!isClosed) {
            forgetConnection(connectionHandle);
          }
        },
        (reason: unknown) => {
          router.report(toError(reason), connectionHandle);
        }
      )
      .finally(() => {
        closing.delete(connectionHandle);
      });
  };

  // ! in a later turn: a transport may tell its close within the call that asks for it, and the
  // event that met the refusal has yet to reach the router, which would keep a connection gone
  const closeLater = (connectionHandle: TransportServerConnectionHandle): void => {
    queueMicrotask(() => {
      close(connectionHandle);
    });
  };

  // a connection without a session is closed once silent for the server's own timeout, counted
  // afresh; ! none runs while a listen is held, whose end arms it
  const wait = (connectionHandle: TransportServerConnectionHandle): void => {
    if (disposed !== undefined) {
      return;
    }

    const replaced = idle.get(connectionHandle);
    let timeoutId: TimeoutId | undefined;

    // armed before the one it replaces stops: refused, that one still bounds the silence, and with
    // none to bound it the connection is closed (spec 13.7; decision 0011)
    try {
      timeoutId =
        Number.isFinite(connectionInactivityTimeout) && !listens.has(connectionHandle)
          ? timing.setTimeout(() => {
              close(connectionHandle);
            }, connectionInactivityTimeout)
          : undefined;
    } catch (reason) {
      router.report(toError(reason), connectionHandle);

      if (replaced === undefined) {
        closeLater(connectionHandle);
      }

      return;
    }

    timing.clearTimeout(replaced);
    idle.set(connectionHandle, timeoutId);
  };

  // a session's connection timer, stopped while a listen is held; its session timer runs on
  const holdSession = (connectionHandle: TransportServerConnectionHandle): void => {
    sessions.resetConnectionInactivityTimeout({ connectionHandle }, Infinity);
  };

  // before the router's own: a resolver that stores a session as the router reads the envelope finds
  // its connection open already
  const onConnection = (
    ...[, connectionHandle]: TransportServerEventMap[CONNECTION_EVENT]
  ): void => {
    if (disposed !== undefined) {
      return;
    }

    connections.add(connectionHandle);
    wait(connectionHandle);
  };

  // how long each connection's session lasts, for the calls that run in it, and each call's own
  const lives = new Map<TransportServerConnectionHandle, ILife>();
  const lifeOfCall = new WeakMap<ICallSession, ILife>();

  const lifeOf = (connectionHandle: TransportServerConnectionHandle): ILife => {
    const known = lives.get(connectionHandle);

    if (known !== undefined) {
      return known;
    }

    const life: ILife = { isEnded: false };

    lives.set(connectionHandle, life);

    return life;
  };

  const lasting = (life: ILife, session: ICallSession | undefined): ICallSession | undefined => {
    if (session !== undefined) {
      lifeOfCall.set(session, life);
    }

    return session;
  };

  // the session the message being heard came in, which the router, told of it next, takes with it
  let sessionCameIn: SessionCameIn | undefined;

  const cameInOf = (
    connectionHandle: TransportServerConnectionHandle
  ): SessionCameIn | undefined => {
    // * nothing comes between a message and its calls but a listener of its activity, or the
    // telling it is handed within: otherwise its router reads the session itself
    if (!telling.isTelling() && sessions[IS_ACTIVITY_HEARD]?.() === false) {
      return undefined;
    }

    const token = sessions.sessionTokenOf(connectionHandle);

    if (token === undefined) {
      return undefined;
    }

    const data = sessions.get(connectionHandle)?.data;
    const life = lifeOf(connectionHandle);

    return (credential) => {
      return lasting(
        life,
        connectionSessionOf(credential, {
          dataOf: () => {
            return data;
          },
          token,
        })
      );
    };
  };

  // each message is activity, whatever it is and whatever the router makes of it; a connection that
  // speaks is open, even one opened before the server was built
  const onMessage = (
    _: ITransportMessage,
    connectionHandle: TransportServerConnectionHandle
  ): void => {
    if (disposed !== undefined) {
      return;
    }

    connections.add(connectionHandle);

    // * read ahead of its activity's listeners, which may end it: its calls run in it (spec 9.0)
    const cameIn = cameInOf(connectionHandle);
    let isTouched = true;

    // refused, the session's timers before it run on: the connection stays, its session with it
    try {
      isTouched = telling.heard(() => {
        return sessions.touch(connectionHandle);
      });
    } catch (reason) {
      router.report(toError(reason), connectionHandle);
    }

    // ! set once they returned: a message one of them handed the side took its own
    sessionCameIn = cameIn;

    if (!isTouched) {
      wait(connectionHandle);
    } else if (listens.has(connectionHandle)) {
      holdSession(connectionHandle);
    }
  };

  // the end of the last listen held: the connection's silence counts anew from it
  const resume = (connectionHandle: TransportServerConnectionHandle): void => {
    const session = sessions.get(connectionHandle);

    if (session === undefined) {
      return (wait(connectionHandle), undefined);
    }

    // the listen stopped the connection's timer: refused another, nothing bounds its silence
    try {
      sessions.resetConnectionInactivityTimeout(
        session,
        session.connectionInactivityTimeout ?? Infinity
      );
    } catch (reason) {
      router.report(toError(reason), connectionHandle);
      closeLater(connectionHandle);
    }
  };

  // the first listen held stops the connection's timers, and the end of the last arms them afresh;
  // a listen of a connection the server does not hold counts nothing
  const onListen = (isHeld: boolean, connectionHandle: TransportServerConnectionHandle): void => {
    const before = listens.get(connectionHandle) ?? 0;
    const after = before + (isHeld ? 1 : -1);

    if (!connections.has(connectionHandle) || after < 0) {
      return;
    }

    if (after === 0) {
      listens.delete(connectionHandle);

      return (resume(connectionHandle), undefined);
    }

    listens.set(connectionHandle, after);

    if (before === 0 && idle.has(connectionHandle)) {
      wait(connectionHandle);
    } else if (before === 0) {
      holdSession(connectionHandle);
    }
  };

  const onClose = (_: boolean, connectionHandle: TransportServerConnectionHandle): void => {
    telling.heard(() => {
      forgetConnection(connectionHandle);
    });
  };

  // what the server hears of its transport, and lets go of as it comes apart
  const release = (): void => {
    runEach([
      () => {
        transport.off(CONNECTION_EVENT, onConnection);
      },
      () => {
        transport.off(MESSAGE_EVENT, onMessage);
      },
      () => {
        transport.off(LISTEN_EVENT, onListen);
      },
      () => {
        transport.off(CLOSE_EVENT, onClose);
      },
    ]);
  };

  transport.on(CONNECTION_EVENT, onConnection);
  transport.on(MESSAGE_EVENT, onMessage);
  transport.on(LISTEN_EVENT, onListen);
  transport.on(CLOSE_EVENT, onClose);

  let router: ReturnType<typeof createRouter>;

  // limits that do not hold together refuse the router: the server lets go of its transport
  try {
    router = createRouter(transport, {
      [TELLING]: telling,
      clock,
      intake: options?.intake,
      limits: options?.limits,
      metricsRegistry: options?.metricsRegistry,
      pacing: options?.pacing,
      credentials: options?.credentials,
      // a server's relay admits by default a credential it forwards, for its destination to
      // verify, and no session of leg A's
      relay: {
        ...options?.relay,
        beforeRoute: options?.relay?.beforeRoute ?? requireCredential,
      },
      // the connection's session, its data a copy the call keeps, whatever befalls the session
      sessionOf: ({ connectionHandle, header }) => {
        const token = sessions.sessionTokenOf(connectionHandle);

        if (token === undefined) {
          return undefined;
        }

        return lasting(
          lifeOf(connectionHandle),
          connectionSessionOf(header.credential, {
            dataOf: () => {
              return sessions.get(connectionHandle)?.data;
            },
            token,
          })
        );
      },
      [HAS_SESSION_ENDED]: (session) => {
        return lifeOfCall.get(session)?.isEnded === true;
      },
      [SESSION_CAME_IN]: () => {
        return sessionCameIn;
      },
      [CONNECTION_SESSION_OF]: (connectionHandle) => {
        const token = sessions.sessionTokenOf(connectionHandle);
        const dataOf =
          sessions[FILTERED_DATA_OF]?.(connectionHandle) ??
          (() => {
            return sessions.get(connectionHandle)?.data;
          });

        return () => {
          return connectionSessionOf(undefined, { dataOf, token });
        };
      },
      sessionTokenOf: (connectionHandle) => {
        return sessions.sessionTokenOf(connectionHandle);
      },
    });
  } catch (reason) {
    release();

    throw reason;
  }

  // so does a router a builder made on another clock, which comes apart first
  try {
    clockOf(
      { beneath: clock, given: router.clock },
      { below: 'its server', layer: "a server's router" }
    );
  } catch (reason) {
    router[Symbol.dispose]();
    release();

    throw reason;
  }

  const services = createServices(router, {
    closeConnection: close,
    defaults: { closeOnTimeout: options?.closeOnCommandTimeout },
  });

  // a session stored anew restarts its connection timer, which a listen held keeps stopped
  const onSessionStored = ({ connectionHandle }: ITold): void => {
    if (listens.has(connectionHandle)) {
      holdSession(connectionHandle);
    }
  };

  // a session stored once its connection was gone would outlive it, for a later connection of the
  // same handle to take over; the session's own timers take over from the idle one
  const onSessionCreated = ({ connectionHandle }: ITold): void => {
    if (!connections.has(connectionHandle)) {
      return (sessions.delete(connectionHandle), undefined);
    }

    stopWaiting(connectionHandle);
    onSessionStored({ connectionHandle });
  };

  // a session that ended takes with it what its connection subscribed to, which the session let it
  // have — each subscription ends with SESSION_REQUIRED, which a client that only listens hears —
  // and leaves the connection the server's own timeout, counted from the end
  const onSessionDeleted = ({ connectionHandle }: ITold): void => {
    const life = lives.get(connectionHandle);

    // * read by each call still unanswered, as it is answered
    if (life !== undefined) {
      life.isEnded = true;
      lives.delete(connectionHandle);
    }

    if (connections.has(connectionHandle)) {
      void router.dropSubscriptions(connectionHandle, {
        ...router.failures.sessionRequired,
        detail: CONNECTION_SESSION_ENDED,
      });
      wait(connectionHandle);
    }
  };

  // a connection silent for too long is gone: closing it ends its session too. ! One whose listen
  // is held is not silent, whatever armed its timer meanwhile — the listen's end arms it afresh
  const onConnectionInactive = ({ connectionHandle }: ITold): void => {
    if (!listens.has(connectionHandle)) {
      close(connectionHandle);
    }
  };

  // a session unused for too long ends; its connection stays, to open another
  const onSessionInactive = ({ connectionHandle }: ITold): void => {
    sessions.delete(connectionHandle);
  };

  // each layer's, set against the connections the transport holds — the server's own, when it counts
  // nothing; one being closed is counted, and stands for no connection until its close ends
  const gauges = (): ServerGauges => {
    const held = transport.gauges?.() ?? gaugesOf({ connectionHandles: connections, counts: {} });

    return Object.freeze({
      router: layerGaugesOf(router.gauges(), held.connectionHandles),
      server: layerGaugesOf(
        gaugesOf({
          connectionHandles: [...connections, ...idle.keys(), ...listens.keys()],
          counts: {
            closing: closing.size,
            connections: connections.size,
            idle: idle.size,
            listening: listens.size,
          },
        }),
        held.connectionHandles
      ),
      sessions: layerGaugesOf(sessions.gauges(), held.connectionHandles),
      transport: layerGaugesOf(held, held.connectionHandles),
    });
  };

  sessions[HAS_AUTHENTICATED]?.((connectionHandle) => {
    return router[HAS_AUTHENTICATED]?.(connectionHandle) === true;
  });

  // what the server does of its sessions' events, each as it happens
  const reactions = Object.freeze({
    [CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT]: onConnectionInactive,
    [CREATED_EVENT]: onSessionCreated,
    [DELETED_EVENT]: onSessionDeleted,
    [SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT]: onSessionInactive,
    [UPDATED_EVENT]: onSessionStored,
  });

  const isReacted = (event: SESSION_MANAGER_EVENTS): event is keyof typeof reactions => {
    return event in reactions;
  };

  let isFollowing = true;

  const react = (
    event: SESSION_MANAGER_EVENTS,
    connectionHandle: TransportServerConnectionHandle
  ): void => {
    if (!isFollowing || !isReacted(event)) {
      return;
    }

    try {
      reactions[event]({ connectionHandle });
    } catch (reason) {
      router.report(toError(reason), connectionHandle);
    }
  };

  // what a listener of a session's event throws is the router's to report; a manager without the port
  // reports nowhere, and tells the server as any listener
  if (sessions[REPORT_TO] === undefined) {
    sessions.on(CREATED_EVENT, onSessionCreated);
    sessions.on(UPDATED_EVENT, onSessionStored);
    sessions.on(DELETED_EVENT, onSessionDeleted);
    sessions.on(CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT, onConnectionInactive);
    sessions.on(SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT, onSessionInactive);
  } else {
    sessions[REPORT_TO]((error, connectionHandle) => {
      router.report(error, connectionHandle);
    }, react);
  }

  // what it hears of its sessions, let go of as it comes apart
  const releaseSessions = (): void => {
    isFollowing = false;
    sessions.off(CREATED_EVENT, onSessionCreated);
    sessions.off(UPDATED_EVENT, onSessionStored);
    sessions.off(DELETED_EVENT, onSessionDeleted);
    sessions.off(CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT, onConnectionInactive);
    sessions.off(SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT, onSessionInactive);
  };

  const forgetAll = (): void => {
    for (const timeoutId of idle.values()) {
      timing.clearTimeout(timeoutId);
    }

    idle.clear();
    listens.clear();
    connections.clear();
    lives.clear();
    // the closes still under way settle on their own: the server asks nothing more of them
    closing.clear();
  };

  // each step runs whatever one before it threw, since no later dispose runs it, and the first
  // failure is what the dispose gives; the services hold nothing of their own
  const dispose = async (): Promise<void> => {
    const failures: unknown[] = [];
    // ! async: one that throws as it is asked fails a turn later, once a router's dispose that made
    // this one threw
    const disposeTransport = async (): Promise<void> => {
      await (Symbol.asyncDispose in transport
        ? (transport as unknown as AsyncDisposable)[Symbol.asyncDispose]()
        : transport.stop());
    };

    try {
      // ! the router first: marked before any code of the application's runs, so a call made once a
      // dispose returned fails unsent, a second one's too
      // ! nothing awaited between them: all have run once the first dispose returns
      runEach([
        () => {
          router[Symbol.dispose]();
        },
        release,
        releaseSessions,
        forgetAll,
        () => {
          sessions[Symbol.dispose]();
        },
      ]);
    } catch (reason) {
      failures.push(reason);
    }

    try {
      await disposeTransport();
    } catch (reason) {
      failures.push(reason);
    }

    // ! read last: a router disposed already threw to its own caller, and one whose dispose made
    // this one may have thrown since
    const kept = router[DISPOSE_FAILURE]?.();

    if (kept !== undefined) {
      throw kept;
    }

    if (failures.length > 0) {
      throw failures[0];
    }
  };

  return {
    router,
    services,
    sessions,
    transport,

    gauges,
    health: () => {
      return healthOf(gauges());
    },
    requireCredential,
    requireSession,
    shareLegBSession,
    [Symbol.asyncDispose]: () => {
      // kept before anything moves, so a dispose made meanwhile settles with this one
      if (disposed === undefined) {
        const { promise, reject, resolve } = Promise.withResolvers<void>();

        disposed = promise;
        dispose().then(resolve, reject);
      }

      return disposed;
    },
  };
};
