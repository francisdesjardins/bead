// ── Worker transport client ───────────────────────────────────────────────────

// dependencies

import { CLOSE_EVENT, MESSAGE_EVENT, WORKER_MESSAGES } from '../transport/constants';
import { createPromise } from '../runtime/create-promise';
import {
  ConnectError,
  firstEndOf,
  toCancelError,
  GenericError,
  notOpenOf,
  ProgrammerError,
  ReadyStateError,
} from '../transport/errors';
import { createHold } from '../transport/hold';
import { noop } from '../runtime/noop';
import {
  getReadyState,
  ReadyState,
  setReadyStateClosed,
  setReadyStateConnecting,
  setReadyStateOpen,
} from '../transport/ready-state';
import { transferableOf } from '../runtime/transferable';
import type { ITransportMessage, IWorkerPortLike } from '../transport/types';
import { dispose } from '../transport/client-symbols';
import { createTransportClient } from '../transport/create-transport-client';
import { DISCONNECT_DEFAULTS } from '../transport/transport-client';
import type {
  ITransportClientConnectOptions,
  IWorkerErrorEventLike,
  IWorkerTransportClientOptions,
  WorkerTransportClient,
} from '../transport/client-types';

export { TRANSPORT_WORKER, WORKER_MESSAGES } from '../transport/constants';
export type { IWorkerMessageEventLike, IWorkerPortLike } from '../transport/types';
export type {
  IWorkerChannelLike,
  IWorkerErrorEventLike,
  IWorkerLike,
  IWorkerTransportClientOptions,
  WorkerTransportClient,
} from '../transport/client-types';

// interfaces

// one connect in flight: what settles it, and what a dispose that came under it ended it by
interface IAttempt {
  endedBy?: Error | undefined;
  reject: (reason: Error) => void;
  readonly signal: AbortSignal | undefined;
}

// constants

/** What an omitted connect option resolves to: a worker answers at once, or not at all. */
export const CONNECT_DEFAULTS = Object.freeze({
  timeout: 10_000,
} satisfies ITransportClientConnectOptions);

// helpers

// what a worker's error says, after what it erred: its message, where its script threw, each where
// given — HTML's 0 and empty string are none
const erredOf = ({ colno, filename, lineno, message }: IWorkerErrorEventLike): string => {
  const said = message ? `: ${message}` : ', saying nothing';
  const line = lineno ? `:${String(lineno)}${colno ? `:${String(colno)}` : ''}` : '';

  return filename ? `${said} (at ${filename}${line})` : said;
};

// definition

/**
 * A transport client to a server in a Web Worker: `connect` makes a `MessageChannel`, keeps one end,
 * posts the other to `worker` with `bead-connect`, and opens on the server's `bead-open`. Envelopes
 * go both ways as bytes, each copied and its buffer transferred; `disconnect` posts `bead-close`, or
 * `bead-lost` when it is not clean, and the server's own closes it, since a port does not tell its
 * close.
 *
 * A connect given up on posts `bead-close` on its end all the same, for a server that takes the port
 * later to end at once. A worker's `error` — an exception its script did not catch, or a script that
 * failed to load — fails the connect under way with a `ConnectError` at once, or ends the connection
 * of the client's own: told once on `error`, with the error's message and where it was thrown, then
 * its close, unclean, its server told `bead-lost`. A worker terminated without a word is not heard. A
 * worker carries no credential beside an envelope: one given to `send` is not carried. A port hands
 * each message as its own task, so its router's count pauses none of it; paused all the same, it
 * holds what its port brings, in order, without bound, and hands it on once resumed (spec 15.12).
 *
 * @example
 * const client = createWorkerTransportClient({ worker });
 * client.on('message', ({ data }) => {});
 * await client.connect();
 * await client.send({ data: envelope });
 * await client.disconnect();
 */
export const createWorkerTransportClient = ({
  clock,
  MessageChannel: Channel = globalThis.MessageChannel,
  worker,
}: IWorkerTransportClientOptions): WorkerTransportClient => {
  return createTransportClient<IWorkerPortLike, ITransportClientConnectOptions>(
    (client, { report, tell }) => {
      let port: IWorkerPortLike | undefined;
      // ! the connect in flight, which a dispose settles so it never stays pending. The mark is the
      // attempt's, never the client's: a reconnection drops its open connection before it connects
      let connecting: IAttempt | undefined;
      // what its router paused it for, held in order without bound, its peer its application's own
      // script; what a connection holds goes with it, its pause outlasting it (spec 15.12)
      const hold = createHold((message: ITransportMessage) => {
        tell(MESSAGE_EVENT, [message]);
      });

      // ended at the other end, or by its worker's error, which may leave it running: its server
      // told all the same, the error before the close, whatever `error` throws (spec 15.1); unclean
      // either way, as every client tells a close it did not ask for
      const lose = (lost: IWorkerPortLike, failure?: GenericError): void => {
        if (port !== lost) {
          return;
        }

        port = undefined;
        client.socket = null;
        hold.drop();
        lost.postMessage(failure === undefined ? WORKER_MESSAGES.CLOSE : WORKER_MESSAGES.LOST);
        lost.close();
        worker.removeEventListener?.('error', onError);

        if (!client.isReconnecting()) {
          setReadyStateClosed(client);

          if (failure !== undefined) {
            report(failure);
          }

          tell(CLOSE_EVENT, [false, false]);
        }
      };

      // heard from the connect on: one under way fails, an open connection ends
      const onError = (event: IWorkerErrorEventLike): void => {
        if (connecting !== undefined) {
          connecting.reject(
            new ConnectError(`its worker erred before the connection opened${erredOf(event)}`)
          );
        } else if (port !== undefined) {
          lose(port, new GenericError(`its worker erred${erredOf(event)}`));
        }
      };

      return {
        clock,
        isSecure: true,

        connect: async ({ signal, timeout = CONNECT_DEFAULTS.timeout }) => {
          const channel = new Channel();
          const opened = channel.port1;
          const attempt: IAttempt = { reject: noop, signal };

          opened.addEventListener('message', ({ data }) => {
            if (data instanceof ArrayBuffer) {
              const isHeard = port === opened;

              return (isHeard ? hold.offer({ credential: undefined, data }) : undefined, undefined);
            }

            if (data === WORKER_MESSAGES.CLOSE) {
              lose(opened);
            }
          });

          try {
            await createPromise(
              (resolve, reject) => {
                if (!client.isReconnecting()) {
                  setReadyStateConnecting(client);
                }

                attempt.reject = reject;
                connecting = attempt;
                opened.addEventListener('message', ({ data }) => {
                  if (data === WORKER_MESSAGES.OPEN) {
                    resolve();
                  }
                });
                opened.start();
                worker.addEventListener?.('error', onError);
                worker.postMessage(WORKER_MESSAGES.CONNECT, [channel.port2]);
              },
              { clock: client.clock, signal, timeout }
            );

            // ! disposed after its bead-open and before this continuation ran: it fails all the
            // same, and never opens past its dispose (spec 15.15)
            if (signal?.aborted === true) {
              attempt.endedBy ??= toCancelError(signal);
            }

            if (attempt.endedBy !== undefined) {
              throw attempt.endedBy;
            }
          } catch (reason) {
            // given up on — timed out, cancelled, disposed, its worker erred: a server that takes the
            // port later ends it
            opened.postMessage(WORKER_MESSAGES.CLOSE);
            opened.close();
            worker.removeEventListener?.('error', onError);

            if (!client.isReconnecting()) {
              setReadyStateClosed(client);
            }

            throw reason;
          } finally {
            connecting = undefined;
          }

          port = opened;
          client.socket = opened;
          setReadyStateOpen(client);
        },

        disconnect: (disconnectOptions) => {
          const { isClean = DISCONNECT_DEFAULTS.isClean, isQuick = DISCONNECT_DEFAULTS.isQuick } =
            disconnectOptions ?? {};
          const closing = port;

          if (!client.isOpen() || closing === undefined) {
            return Promise.reject(new ReadyStateError(getReadyState(client), ReadyState.OPEN));
          }

          setReadyStateClosed(client);
          port = undefined;
          client.socket = null;
          hold.drop();
          // its server hears the close as clean as it is
          closing.postMessage(isClean ? WORKER_MESSAGES.CLOSE : WORKER_MESSAGES.LOST);
          closing.close();
          worker.removeEventListener?.('error', onError);
          tell(CLOSE_EVENT, [isClean, isQuick]);

          return Promise.resolve();
        },

        // * a port has no pause: what it brings while paused is held, in order, and handed on from
        // a microtask once resumed
        pause: () => {
          hold.pause();
        },
        resume: () => {
          hold.resume();
        },

        // a credential given here is not carried: the client fails a call that presents one its
        // transport cannot carry before it goes, DESTINATION_UNREACHABLE (decision 0010)
        send: ({ data }) => {
          const open = port;

          if (!client.isOpen() || open === undefined) {
            return Promise.reject(notOpenOf(getReadyState(client)));
          }

          const bytes = transferableOf(data);

          if (bytes === undefined) {
            return Promise.reject(
              new ProgrammerError('a worker connection carries envelopes, as bytes')
            );
          }

          open.postMessage(bytes, [bytes]);

          return Promise.resolve();
        },

        [dispose]: () => {
          const dropped = port;

          if (connecting !== undefined) {
            connecting.endedBy = firstEndOf(
              connecting.signal,
              new ConnectError('the transport client was disposed as it connected')
            );
            connecting.reject(connecting.endedBy);
          }

          port = undefined;
          client.socket = null;
          hold.drop();
          worker.removeEventListener?.('error', onError);

          // the server told, since a port does not tell its close
          if (dropped !== undefined) {
            dropped.postMessage(WORKER_MESSAGES.CLOSE);
            dropped.close();
          }
        },
      };
    }
  );
};
