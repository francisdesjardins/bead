// ── Transport client ──────────────────────────────────────────────────────────

// dependencies

import { assertHeld, PLATFORM_CLOCK } from '../shared/clock';
import { CLOSE_EVENT, type ERROR_EVENT, RECONNECT_EVENT } from '../shared/constants';
import { createEmitter, tellError } from '../shared/emitter';
import { CancelError, DisconnectError, ProgrammerError, toError } from '../shared/errors';
import { createEventMethods, createReadyStateMethods } from '../shared/lifecycle';
import { noop } from '../shared/noop';
import {
  getReadyStateName,
  setReadyStateClosed,
  setReadyStateReconnecting,
} from '../shared/ready-state';
import {
  assertHeldReconnection,
  attemptReconnection,
  reconnectionCancelOf,
} from '../shared/reconnection';
import { dispose } from './symbols';
import type {
  ITransportClient,
  ITransportClientConnectOptions,
  ITransportClientDisconnectOptions,
  ITransportClientImplementation,
  ITransportClientInternal,
  ITransportClientDefineOptions,
  ITransportClientOptions,
  ITransportClientReconnectOptions,
  TRANSPORT_CLIENT_EVENTS,
  TransportClientEventMap,
} from './types';

export { LONGEST_TIMER, PLATFORM_CLOCK } from '../shared/clock';
export type { IClock, TimeoutId } from '../shared/clock';
export { CLOSE_EVENT, ERROR_EVENT, MESSAGE_EVENT } from '../shared/constants';
export {
  CancelError,
  ConnectError,
  DisconnectError,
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
export type { Data, IEventIteratorOptions, ITransportMessage } from '../shared/types';
export { dispose } from './symbols';
export type {
  ConnectParameters,
  ITransportClient,
  ITransportClientAddressOptions,
  ITransportClientConnectOptions,
  ITransportClientDisconnectOptions,
  ITransportClientImplementation,
  ITransportClientInternal,
  ITransportClientDefineOptions,
  ITransportClientOptions,
  ITransportClientReconnectOptions,
  TRANSPORT_CLIENT_EVENTS,
  TransportClientEventMap,
  TransportClientOnCloseCallback,
  TransportClientOnErrorCallback,
  TransportClientOnMessageCallback,
  TransportClientReconnectDelay,
  TransportClientReconnectDelayResolver,
  TransportClientReconnectTapCallback,
  TransportClientToldEvent,
} from './types';

// types

export type DEFAULTS = typeof DEFAULTS;
export type DISCONNECT_DEFAULTS = typeof DISCONNECT_DEFAULTS;
export type RECONNECT_DEFAULTS = typeof RECONNECT_DEFAULTS;

// constants

/**
 * What an omitted transport option resolves to: none of its own, its `clock` its transport's
 * platform clock, which each transport resolves where it starts.
 */
export const DEFAULTS = (): ITransportClientOptions => {
  return {};
};

/** What an omitted disconnect option resolves to. */
export const DISCONNECT_DEFAULTS = Object.freeze({
  isClean: true,
  isQuick: false,
} satisfies ITransportClientDisconnectOptions);

/** What an omitted reconnect option resolves to. */
export const RECONNECT_DEFAULTS = Object.freeze({
  delay: 1_000,
  maximumAttempts: 5,
} satisfies ITransportClientReconnectOptions);

// a field's value, and so a credential an `Authorization` carries (RFC 9110 §5.5): visible ASCII,
// spaces and tabs alone, none first or last, which a field cannot keep
const FIELD_VALUE = /^(?:[!-~](?:[\t -~]*[!-~])?)?$/u;

// helpers

/**
 * Whether `value` is a field value (RFC 9110 §5.5), as a credential every client writes must be
 * (spec 15.5): visible ASCII, spaces and tabs alone, none first or last, which a field cannot keep
 * and a server would read trimmed.
 */
export const isFieldValue = (value: string): boolean => {
  return FIELD_VALUE.test(value);
};

// what a connect its signal ended rejects with, whatever its transport, its reason the cause
const connectCancelOf = (signal: AbortSignal): CancelError => {
  return new CancelError('the connect was cancelled', { cause: signal.reason });
};

// definition

/**
 * The shared half of every transport client: the events, the ready state around `reconnect` and
 * `[dispose]`, and `reconnect` itself, which waits between its attempts on the clock its transport
 * runs on. A `[dispose]` that drops a disconnect still waiting on its server hands its close to
 * `dropped`; the client's dispose tells it.
 *
 * `define` receives the client being built and the `tell` its transport calls its listeners by
 * (spec 15.1), and returns what only its transport knows — its clock, `connect`, `disconnect`,
 * `send` and `[dispose]`. Those are reached through the client, never captured, so `reconnect` calls
 * whatever `client.connect` is at the time, as a subclass override would; a replacement must call
 * the original before its first `await`, which is when `reconnect` lets it past the state guard.
 *
 * @example
 * const client = createTransportClient((client) => {
 *   return {
 *     connect: () => {
 *       client.socket = { open: true };
 *       setReadyStateOpen(client);
 *       return Promise.resolve();
 *     },
 *     disconnect: () => {
 *       setReadyStateClosed(client);
 *       client.emit('close', true, false);
 *       return Promise.resolve();
 *     },
 *     pause: noop,
 *     resume: noop,
 *     send: () => Promise.resolve(),
 *     [dispose]: () => {
 *       client.socket = null;
 *     },
 *   };
 * });
 */
export const createTransportClient = <
  Socket extends object,
  ConnectOptions extends ITransportClientConnectOptions,
>(
  define: (
    client: ITransportClientInternal<Socket, ConnectOptions>,
    options: ITransportClientDefineOptions
  ) => ITransportClientImplementation<ConnectOptions>
): ITransportClient<Socket, ConnectOptions> => {
  const emitter = createEmitter<TransportClientEventMap>();

  // true only while `reconnect` calls `client.connect`, which the state guard then lets through
  let isAttempting = false;
  let lastConnectOptions: ConnectOptions | undefined;
  // the signal of the reconnection whose attempt was the last connect let through; none for another
  let attemptedBy: AbortSignal | undefined;
  // ! its dispose is final (spec 15.15): aborted by it, which ends a reconnection under way as its
  // signal does; what the dispose gives is kept for a later one
  const disposal = new AbortController();
  let disposed: Promise<void> | undefined;
  const refuseDisposed = (): ProgrammerError | undefined => {
    return disposal.signal.aborted
      ? new ProgrammerError('the transport client is disposed')
      : undefined;
  };

  // each listener within a guard (spec 15.1): what one throws is reported, what a listener of
  // `error` throws dropped, and the transport goes on as if it returned; the transport tells its
  // `error`, its `message` and its `close` by these, and the client its `reconnect`
  const report = (error: Error): boolean => {
    return tellError(emitter, [error]);
  };
  const tell = <K extends Exclude<TRANSPORT_CLIENT_EVENTS, ERROR_EVENT>>(
    event: K,
    params: TransportClientEventMap[K]
  ): boolean => {
    return emitter.emitEach(event, {
      onError: (error) => {
        report(toError(error));
      },
      params,
    });
  };
  // the close a drop hands back, kept only while the dispose runs it: a drop by itself tells none
  let isDroppingForDispose = false;
  let droppedClose: TransportClientEventMap[CLOSE_EVENT] | undefined;
  const defineOptions: ITransportClientDefineOptions = {
    dropped: (wasClean, wasQuick) => {
      if (isDroppingForDispose) {
        droppedClose = [wasClean, wasQuick];
      }
    },
    report,
    tell,
  };

  const client: ITransportClientInternal<Socket, ConnectOptions> = {
    socket: null,

    ...createEventMethods(emitter, () => {
      return client;
    }),
    ...createReadyStateMethods(() => {
      return client;
    }),

    get clock() {
      return implementation.clock ?? PLATFORM_CLOCK;
    },
    get isSecure() {
      return implementation.isSecure === true;
    },

    carries: (credential) => {
      return implementation.carries?.(credential) === true;
    },
    connect: (...[maybe]) => {
      // ! read once and cleared: a connect made within this one is no reconnection's attempt
      const isAttempt = isAttempting;

      isAttempting = false;

      // * refused once disposed, before anything moves, ahead of what its transport refuses
      const refusal = refuseDisposed();

      if (refusal !== undefined) {
        return Promise.reject(refusal);
      }

      // ! none given only where every member is optional, which the type of its parameters holds
      const given = maybe ?? ({} as ConnectOptions);
      // held here, so by every transport, before anything moves or is kept for a reconnection, which
      // connects again with the timeout held; and what its transport refuses of the options alike
      let options: ConnectOptions;

      try {
        options =
          given.timeout === undefined
            ? given
            : { ...given, timeout: assertHeld("a connect's timeout", given.timeout) };
        implementation.assertConnect?.(options);
      } catch (reason) {
        return Promise.reject(toError(reason));
      }

      if (!isAttempt && !client.isUninitialized() && !client.isClosed()) {
        return Promise.reject(
          new ProgrammerError(`the transport client is already ${getReadyStateName(client)}`)
        );
      }

      // an aborted signal is honoured here, so by every transport, whatever it does with the signal
      if (options.signal?.aborted) {
        return Promise.reject(connectCancelOf(options.signal));
      }

      // without its signal: a reconnection brings its own, and this one may be long aborted
      lastConnectOptions = { ...options, signal: undefined };
      attemptedBy = isAttempt ? options.signal : undefined;

      const connecting = implementation.connect(options);

      // ! disposed within that call, by its application's clock say: the drop came before the connect
      // had anything to let go of, so it is let go of now
      if (disposal.signal.aborted) {
        implementation[dispose]();
        setReadyStateClosed(client);
      }

      return connecting.catch((reason: unknown) => {
        throw reason instanceof CancelError && options.signal?.aborted === true
          ? connectCancelOf(options.signal)
          : reason;
      });
    },
    disconnect: (options) => {
      return implementation.disconnect(options);
    },
    pause: () => {
      implementation.pause();
    },
    resume: () => {
      implementation.resume();
    },
    send: (message) => {
      return implementation.send(message);
    },
    [dispose]: () => {
      const wasOpen = client.isOpen();

      implementation[dispose]();

      if (wasOpen) {
        setReadyStateClosed(client);
      }
    },
    [Symbol.asyncDispose]: () => {
      if (disposed !== undefined) {
        return disposed;
      }

      // * kept before anything moves, so a dispose made meanwhile settles with this one; then a
      // reconnection under way cancelled, an open client closed cleanly, and what it holds let go
      const { promise, reject, resolve } = Promise.withResolvers<void>();
      const wasOpen = client.isOpen();

      disposed = promise;
      disposal.abort(new DisconnectError('the transport client was disposed'));

      const closing = async (): Promise<void> => {
        try {
          if (wasOpen) {
            await client.disconnect();
          }
        } finally {
          isDroppingForDispose = true;

          try {
            client[dispose]();
          } finally {
            // * closed once its dispose settles, whatever its state before it, its drop thrown or
            // not; then the close its drop handed back, told before it settles
            setReadyStateClosed(client);
            isDroppingForDispose = false;

            const close = droppedClose;

            droppedClose = undefined;

            if (close !== undefined) {
              tell(CLOSE_EVENT, close);
            }
          }
        }
      };

      closing().then(resolve, reject);

      return promise;
    },

    reconnect: async (options) => {
      const {
        delay = RECONNECT_DEFAULTS.delay,
        maximumAttempts = RECONNECT_DEFAULTS.maximumAttempts,
        signal,
        tap,
      } = options ?? {};

      // * refused once disposed, before anything moves or is told
      const refusal = refuseDisposed();

      if (refusal !== undefined) {
        throw refusal;
      }

      if (client.isReconnecting()) {
        throw new ProgrammerError('the transport client is already reconnecting');
      }

      if (lastConnectOptions === undefined) {
        throw new ProgrammerError('the transport client was never connected');
      }

      if (client.isConnecting() || client.isClosing()) {
        throw new ProgrammerError(
          `the transport client cannot reconnect while ${getReadyStateName(client)}`
        );
      }

      // * its target held again as it is called, before anything moves: what its transport's owner
      // refuses since, as a participant disposed, is a misuse
      implementation.assertConnect?.(lastConnectOptions);

      // * held as it is called, before anything moves: a fixed delay out of bounds among it
      assertHeldReconnection({ delay, maximumAttempts });

      // its own signal joined to its dispose and its transport's lifetime, which end it as its
      // owner ends
      const { lifetime } = implementation;
      const ending = AbortSignal.any(
        [signal, disposal.signal, lifetime].filter((given) => {
          return given !== undefined;
        })
      );

      // before the dispose below, so its own signal aborted already leaves an open connection alone,
      // told nothing; a lifetime ended already ends it once told, before any attempt, cancelled
      if (signal?.aborted) {
        throw reconnectionCancelOf(signal);
      }

      const target = lastConnectOptions;
      const wasOpen = client.isOpen();

      // ! before it is told, so what a listener asks there is judged by it (spec 15.15)
      setReadyStateReconnecting(client);

      try {
        tell(RECONNECT_EVENT, []);

        if (wasOpen) {
          // dropped without a handshake, so no `close` reaches the listeners for a connection replaced
          client[dispose]();
        }

        await attemptReconnection(
          (attempting) => {
            isAttempting = true;

            try {
              return client.connect({ ...target, signal: attempting });
            } finally {
              isAttempting = false;
            }
          },
          { clock: client.clock, delay, maximumAttempts, signal: ending, tap }
        );
      } catch (reason) {
        setReadyStateClosed(client);

        throw reason;
      }

      // ! an attempt opened: the state is its connection's from here on, and what is closed is that
      // connection alone, never one its client opened since (spec 15.15)
      if (ending.aborted) {
        if (client.isOpen() && attemptedBy === ending) {
          await client.disconnect().catch(noop);
        }

        throw reconnectionCancelOf(ending);
      }
    },
  };

  // after `client` exists, since `define` closes over it; the methods above only read this when called
  const implementation = define(client, defineOptions);

  return client;
};
