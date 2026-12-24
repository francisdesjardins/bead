// ── Transport server ──────────────────────────────────────────────────────────

// dependencies

import { PLATFORM_CLOCK } from '../shared/clock';
import type { TRANSPORTS } from '../shared/constants';
import { createEmitter, tellError } from '../shared/emitter';
import { ProgrammerError, toError } from '../shared/errors';
import { gaugesOf, mergeGauges } from '../shared/gauges';
import { createEventMethods, createReadyStateMethods } from '../shared/lifecycle';
import {
  getReadyStateName,
  setReadyStateClosed,
  setReadyStateClosing,
  setReadyStateConnecting,
  setReadyStateOpen,
} from '../shared/ready-state';
import { isLoopbackHost } from '../shared/secure';
import type {
  ITransportServer,
  ITransportServerHandleInfo,
  ITransportServerImplementation,
  ITransportServerDefineOptions,
  TransportServerConnectionHandle,
  TransportServerConnections,
  TransportServerEventMap,
  TransportServerResolvedStartOptions,
  TransportServerToldEvent,
} from './types';

export type { IProcedureAddress } from '../../router/shared/types';
export { LONGEST_TIMER, PLATFORM_CLOCK } from '../shared/clock';
export type { IClock, TimeoutId } from '../shared/clock';
export {
  CLOSE_EVENT,
  CONNECTION_EVENT,
  ERROR_EVENT,
  LISTEN_EVENT,
  MESSAGE_EVENT,
  REFUSAL_EVENT,
  TRANSPORT_HTTP,
  TRANSPORT_WEBSOCKET,
} from '../shared/constants';
export type { TRANSPORTS } from '../shared/constants';
export {
  CancelError,
  ConnectError,
  GenericError,
  ProgrammerError,
  ReadyStateError,
  ReconnectError,
  TimeoutError,
} from '../shared/errors';
export {
  getReadyState,
  isReadyStateClosed,
  isReadyStateClosing,
  isReadyStateConnecting,
  isReadyStateOpen,
  isReadyStateReconnecting,
  isReadyStateUninitialized,
  READY_STATE_NAMES,
  ReadyState,
  setReadyStateClosed,
  setReadyStateClosing,
  setReadyStateConnecting,
  setReadyStateOpen,
  setReadyStateReconnecting,
  setReadyStateUninitialized,
} from '../shared/ready-state';
export type { Data, IEventIteratorOptions, IGauges, ITransportMessage } from '../shared/types';
export type {
  ITransportServer,
  ITransportServerAddress,
  ITransportServerClient,
  ITransportServerClientAware,
  ITransportServerConnection,
  ITransportServerHandleInfo,
  ITransportServerImplementation,
  ITransportServerDefineOptions,
  ITransportServerOptions,
  ITransportServerRefusal,
  ITransportServerStartOptions,
  TRANSPORT_SERVER_EVENTS,
  TransportServerConnectionHandle,
  TransportServerConnections,
  TransportServerEventMap,
  TransportServerOnCloseCallback,
  TransportServerOnConnectionCallback,
  TransportServerOnErrorCallback,
  TransportServerOnMessageCallback,
  TransportServerOnRefusalCallback,
  TransportServerResolvedStartOptions,
  TransportServerToldEvent,
} from './types';

// constants

// what a send refuses a text message with, by its transport, in its client's words (spec 15.1)
const TEXT_REFUSALS: Readonly<Record<TRANSPORTS, string>> = Object.freeze({
  AMQP: 'a broker connection carries envelopes, as bytes',
  BROKER: 'a broker connection carries envelopes, as bytes',
  HTTP: 'an HTTP exchange carries one envelope, as bytes',
  MEMORY: 'an in-memory connection carries envelopes, as bytes',
  MQTT: 'a broker connection carries envelopes, as bytes',
  WORKER: 'a worker connection carries envelopes, as bytes',
  WS: 'a WebSocket connection carries envelopes, as bytes',
});

// helpers

/**
 * `type=WS;ip=127.0.0.1;port=50000;ordinal=3`: one connection, named by who it came from, its peer's
 * port when it has a socket of its own, and the rank its transport took it at, which no other
 * connection of that transport shares (spec 15.1); `type=HTTP;ip=127.0.0.1;ordinal=7` without a port.
 */
export const generateHandle = ({
  ip,
  ordinal,
  port,
  type,
}: ITransportServerHandleInfo): TransportServerConnectionHandle => {
  return port === undefined
    ? `type=${type};ip=${ip};ordinal=${ordinal}`
    : `type=${type};ip=${ip};port=${port};ordinal=${ordinal}`;
};

/**
 * What a transport bound on one address, as {@link listenOn} asks it of `bind`: the port it took,
 * and how to let it go, which a start that does not keep it calls.
 */
export interface ITransportServerBound {
  readonly port: number;
  close(): void;
}

/** The address a server listens on by default, both loopbacks (spec 15.12): never resolved. */
export const LOCALHOST = 'localhost';

/** How many times a server on {@link LOCALHOST} draws its port, the IPv6 loopback holding it. */
export const LOCALHOST_DRAWS = 8;

// what a bind on the IPv6 loopback fails with where that loopback is absent: its address, or its
// family
const IPV6_ABSENT: ReadonlySet<unknown> = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);

const codeOf = (reason: unknown): unknown => {
  return typeof reason === 'object' && reason !== null && 'code' in reason
    ? reason.code
    : undefined;
};

/**
 * Listens on `address` by `bind`, which binds one IP address and port (spec 15.12): an IP address
 * alone, on `port` or, with `findOpenPort`, on one the system draws; {@link LOCALHOST}, both
 * loopbacks, `127.0.0.1` first, on `port` or one drawn there, then `::1` on that port. A port
 * another socket holds on `::1` fails the start, `127.0.0.1` let go, unless it was drawn: then it
 * is drawn again, {@link LOCALHOST_DRAWS} times at most. Where the IPv6 loopback is absent, its
 * bind refused for want of the address or of the family, it listens on `127.0.0.1` alone, and
 * reports it. Resolves with the address it listens on and its port; checks `signal` before each
 * bind, so an abort starts none.
 */
export const listenOn = async (
  bind: (address: string, port: number) => Promise<ITransportServerBound>,
  options: {
    address: string;
    findOpenPort: boolean;
    port: number;
    signal?: AbortSignal | undefined;
  }
): Promise<{ address: string; port: number }> => {
  const { address, findOpenPort, port, signal } = options;
  const isDrawn = findOpenPort || port === 0;

  signal?.throwIfAborted();

  if (address !== LOCALHOST) {
    const bound = await bind(address, findOpenPort ? 0 : port);

    return { address, port: bound.port };
  }

  for (let draw = 1; ; draw += 1) {
    const ipv4 = await bind('127.0.0.1', isDrawn ? 0 : port);

    try {
      signal?.throwIfAborted();
      await bind('::1', ipv4.port);

      return { address: LOCALHOST, port: ipv4.port };
    } catch (reason) {
      // ! no process can take `::1` where it is absent; a port held there is the capture itself
      if (IPV6_ABSENT.has(codeOf(reason))) {
        return { address: '127.0.0.1', port: ipv4.port };
      }

      ipv4.close();

      if (!isDrawn || codeOf(reason) !== 'EADDRINUSE' || draw >= LOCALHOST_DRAWS) {
        throw reason;
      }
    }

    signal?.throwIfAborted();
  }
};

// definition

/**
 * The shared half of every transport server: the events, the ready state, the connection registry,
 * `clients`, and the guards around `start` and `stop`.
 *
 * `define` receives the server being built, the registry its transport fills, and the `tell` its
 * transport calls its listeners by, and returns what only that transport knows — the clock it
 * runs on, how to listen, stop, close one connection and send to one.
 *
 * @example
 * const server = createTransportServer((server, connections) => {
 *   return {
 *     defaults: { address: '127.0.0.1', findOpenPort: false, port: 80 },
 *     type: 'WS',
 *     close: () => Promise.resolve(),
 *     pause: noop,
 *     resume: noop,
 *     send: () => Promise.resolve(),
 *     start: ({ address, port }) => Promise.resolve({ address, port }),
 *     stop: () => Promise.resolve(),
 *   };
 * });
 */
export const createTransportServer = <Socket extends object, Request>(
  define: (
    server: ITransportServer<Socket, Request>,
    connections: TransportServerConnections<Socket>,
    options: ITransportServerDefineOptions<Socket, Request>
  ) => ITransportServerImplementation<Socket>
): ITransportServer<Socket, Request> => {
  const emitter = createEmitter<TransportServerEventMap<Socket, Request>>();
  const connections: TransportServerConnections<Socket> = new Map();

  // a placeholder until `define` returns its transport's defaults, since a transport may read
  // `server.address` while it is being built
  let startOptions: TransportServerResolvedStartOptions = {
    address: '',
    findOpenPort: false,
    port: 0,
  };
  let stopping: Promise<void> | undefined;
  // ! its dispose, final: a start since is its application's misuse; later disposes share it
  let disposed: Promise<void> | undefined;
  let hasStarted = false;

  // each listener within a guard (spec 15.1): what one throws is reported with the connection it
  // was told of, what a listener of `error` throws dropped, and the transport goes on as if it
  // returned
  const report = (
    error: Error,
    connectionHandle: TransportServerConnectionHandle | undefined
  ): boolean => {
    return tellError(emitter, [error, connectionHandle]);
  };
  const defineOptions: ITransportServerDefineOptions<Socket, Request> = {
    isHeard: (event) => {
      return emitter.listenerCount(event) > 0;
    },
    report,
    tell: <K extends TransportServerToldEvent>(
      event: K,
      params: TransportServerEventMap<Socket, Request>[K]
    ) => {
      // ! every event but `error` and `refusal` carries its connection's handle last; a refusal
      // names none, so what its listener throws is reported with none
      const last: unknown = params.at(-1);
      const connectionHandle =
        typeof last === 'string' ? (last as TransportServerConnectionHandle) : undefined;

      return emitter.emitEach(event, {
        onError: (error) => {
          report(toError(error), connectionHandle);
        },
        params,
      });
    },
  };

  const server: ITransportServer<Socket, Request> = {
    ...createEventMethods(emitter, () => {
      return server;
    }),
    ...createReadyStateMethods(() => {
      return server;
    }),

    get address() {
      return startOptions.address;
    },
    get clients() {
      return connections
        .values()
        .map(({ address, connectionHandle, lastActivity, port, type }) => {
          return { address, connectionHandle, lastActivity, port, type };
        })
        .toArray();
    },
    get clock() {
      return implementation.clock ?? PLATFORM_CLOCK;
    },
    get port() {
      return startOptions.port;
    },
    get type() {
      return implementation.type;
    },

    // none carries one toward its client: an answer, a batch, a message or a worker's alike
    carriesCredential: () => {
      return false;
    },
    close: async (connectionHandle) => {
      const connection = connections.get(connectionHandle);

      if (connection === undefined) {
        return false;
      }

      await implementation.close(connection);

      return true;
    },
    // what its application says stands in front of it is believed first, whatever it listens on;
    // before its first start, no bound address makes it secure
    isSecure: () => {
      return (
        implementation.secure ??
        (implementation.isSecure === true || (hasStarted && isLoopbackHost(startOptions.address)))
      );
    },
    gauges: () => {
      return mergeGauges([
        gaugesOf({
          connectionHandles: connections.keys(),
          counts: { connections: connections.size },
        }),
        ...(implementation.gauges === undefined ? [] : [implementation.gauges()]),
      ]);
    },
    // * a connection it holds, by its handle: one gone, or unknown, is let be, its hold gone with it
    pause: (connectionHandle) => {
      const connection = connections.get(connectionHandle);

      if (connection !== undefined) {
        implementation.pause(connection);
      }
    },
    resume: (connectionHandle) => {
      const connection = connections.get(connectionHandle);

      if (connection !== undefined) {
        implementation.resume(connection);
      }
    },
    send: async (message, connectionHandle) => {
      // ! before the handle is looked for: a misuse is told whether or not its peer is gone
      if (typeof message.data === 'string') {
        throw new ProgrammerError(TEXT_REFUSALS[implementation.type]);
      }

      const connection = connections.get(connectionHandle);

      if (connection !== undefined) {
        await implementation.send(message, connection);
      }
    },
    start: async (options) => {
      // ! disposed: final, refused before anything moves (decision 0003)
      if (disposed !== undefined) {
        throw new ProgrammerError('the transport server is disposed');
      }

      // * what its transport's owner forbids first, as a connect's options are held first
      implementation.assertStart?.();

      if (!server.isUninitialized() && !server.isClosed()) {
        throw new ProgrammerError(`the transport server is already ${getReadyStateName(server)}`);
      }

      const { defaults } = implementation;
      const {
        address = defaults.address,
        findOpenPort = defaults.findOpenPort,
        port = defaults.port,
        signal,
      } = options ?? {};

      startOptions = { address, findOpenPort, port };

      setReadyStateConnecting(server);

      try {
        const boundAddress = await implementation.start({ ...startOptions, signal });

        startOptions = { ...startOptions, ...boundAddress };
        hasStarted = true;

        setReadyStateOpen(server);

        return boundAddress;
      } catch (reason) {
        setReadyStateClosed(server);

        throw reason;
      }
    },
    stop: () => {
      if (server.isUninitialized() || server.isClosed()) {
        return Promise.resolve();
      }

      if (stopping !== undefined) {
        return stopping;
      }

      if (server.isConnecting()) {
        return Promise.reject(new ProgrammerError('the transport server is starting'));
      }

      setReadyStateClosing(server);

      // entered from a settled promise, so a throw becomes a rejection and a stop re-entered from a
      // `close` listener shares this one
      stopping = Promise.resolve()
        .then(() => {
          return implementation.stop();
        })
        .finally(() => {
          connections.clear();
          setReadyStateClosed(server);
          stopping = undefined;
        });

      return stopping;
    },
    // * stopped, then done for good: a later dispose settles with the first
    [Symbol.asyncDispose]: () => {
      disposed ??= server.stop();

      return disposed;
    },
  };

  // after `server` exists, since `define` closes over it; the methods above only read this when called
  const implementation = define(server, connections, defineOptions);

  startOptions = implementation.defaults;

  // * present only on a transport given procedures, so a router over one given none never asks
  // (spec 9.11)
  const takesProcedure = implementation.takesProcedure?.bind(implementation);

  if (takesProcedure !== undefined) {
    server.takesProcedure = takesProcedure;
  }

  return server;
};
