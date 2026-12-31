// ── Memory transport client ───────────────────────────────────────────────────

// dependencies

import {
  clientAddressTextOf,
  heldClientAddressOf,
  ipAddressTextOf,
} from '../transport/client-address';
import { CLOSE_EVENT, MESSAGE_EVENT } from '../transport/constants';
import { createPromise } from '../runtime/create-promise';
import {
  ConnectError,
  credentialRefusal,
  firstEndOf,
  toCancelError,
  notOpenOf,
  ProgrammerError,
  ReadyStateError,
  toError,
} from '../transport/errors';
import { isFieldValue } from '../transport/field-value';
import { createHold } from '../transport/hold';
import {
  getReadyState,
  ReadyState,
  setReadyStateClosed,
  setReadyStateConnecting,
  setReadyStateOpen,
} from '../transport/ready-state';
import { transferableOf } from '../runtime/transferable';
import type {
  IMemoryEndLike,
  IMemoryPeerLike,
  IMemoryTransportServerLike,
  ITransportMessage,
} from '../transport/types';
import { dispose } from '../transport/client-symbols';
import { createTransportClient } from '../transport/create-transport-client';
import { DISCONNECT_DEFAULTS } from '../transport/transport-client';
import type {
  IMemoryTransportClientConnectOptions,
  IMemoryTransportClientOptions,
  MemoryTransportClient,
} from '../transport/client-types';

export { TRANSPORT_MEMORY } from '../transport/constants';
export type {
  ClientAddress,
  IMemoryAcceptOptions,
  IMemoryEndLike,
  IMemoryPeerLike,
  IMemoryTransportServerLike,
} from '../transport/types';
export type {
  IMemoryTransportClientConnectOptions,
  IMemoryTransportClientOptions,
  MemoryTransportClient,
} from '../transport/client-types';

// constants

/** What an omitted connect option resolves to: a server of the process answers at once, or not at all. */
export const CONNECT_DEFAULTS = Object.freeze({
  timeout: 10_000,
} satisfies Omit<IMemoryTransportClientConnectOptions, 'server'>);

// what a handle can name: visible ASCII but `;`, which ends a handle's part
const HANDLE_PART = /^[!-:<-~]+$/u;

// definition

/**
 * A transport client to an in-memory transport server of the same process (spec 15.13): `connect`
 * hands the server it is given an end of its own, with the client's address and the port it is given, and opens
 * once the server drew the connection; a reconnection connects to that server again, as every
 * transport connects again where its last connect went. Each envelope crosses as a copy, whole,
 * once and in order, in a later turn than its send, with the credential a request presents beside
 * it, any field value; nothing the server sends carries one.
 *
 * It never leaves the process, so it is secure; it holds no bound or heartbeat of its own, and a
 * connect's timeout alone. Paused by its router, it holds what its server sends, in order, without
 * bound, and hands it on once resumed (spec 15.12). `disconnect` closes the connection, its server told in a later turn,
 * clean as the close said; a server that closes it is heard as a `close`, not clean at this end.
 *
 * @example
 * const client = createMemoryTransportClient();
 * client.on('message', ({ data }) => {});
 * await client.connect({ clientAddress: { address: '192.0.2.7', kind: 'ip' }, server });
 * await client.send({ credential: 'Bearer token', data: envelope });
 * await client.disconnect();
 */
export const createMemoryTransportClient = ({
  clock,
}: IMemoryTransportClientOptions = {}): MemoryTransportClient => {
  return createTransportClient<IMemoryEndLike, IMemoryTransportClientConnectOptions>(
    (client, { tell }) => {
      // the open connection: this client's end, and its server's
      let current: { end: IMemoryEndLike; peer: IMemoryPeerLike } | undefined;
      // gives up on the connect in flight, so a dispose under it cannot leave it pending, nor let it
      // open once its connection was drawn
      let giveUp: ((reason: Error) => void) | undefined;
      // what its router paused it for, held in order without bound, its peer its application's own
      // code; what a connection holds goes with it, its pause outlasting it (spec 15.12, 15.13)
      const hold = createHold((message: ITransportMessage) => {
        tell(MESSAGE_EVENT, [message]);
      });

      const drop = (): IMemoryEndLike | undefined => {
        const end = current?.end;

        current = undefined;
        client.socket = null;
        hold.drop();

        return end;
      };

      return {
        clock,
        isSecure: true,

        assertConnect: ({ clientAddress, port, server }) => {
          // what its type requires, and a caller in JavaScript may still leave out
          if (typeof (server as IMemoryTransportServerLike | undefined)?.accept !== 'function') {
            throw new ProgrammerError(
              "an in-memory connect's server is an in-memory transport server"
            );
          }

          const named = clientAddress && clientAddressTextOf(clientAddress);

          if (
            clientAddress !== undefined &&
            (typeof named !== 'string' || !HANDLE_PART.test(named))
          ) {
            throw new ProgrammerError(
              "an in-memory connect's client address is visible ASCII but ';', at least one character"
            );
          }

          if (
            clientAddress?.kind === 'ip' &&
            ipAddressTextOf(clientAddress.address) === undefined
          ) {
            throw new ProgrammerError(
              "an in-memory connect's client IP address must be a bare IP address"
            );
          }

          if (port !== undefined && !(Number.isInteger(port) && port >= 0 && port <= 65_535)) {
            throw new ProgrammerError(
              "an in-memory connect's port is a whole number from 0 to 65535"
            );
          }
        },
        carries: isFieldValue,

        connect: async ({
          clientAddress,
          port,
          server,
          signal,
          timeout = CONNECT_DEFAULTS.timeout,
        }) => {
          // what the server sent before this end opened, heard once it has, in its order
          const early: ITransportMessage[] = [];
          // held in an object, which its ends' calls change behind the narrowing of a `let`
          const attempt: {
            accepted?: IMemoryEndLike | undefined;
            endedBy?: Error | undefined;
            isClosedEarly: boolean;
            isGivenUp: boolean;
            isOpened: boolean;
          } = { isClosedEarly: false, isGivenUp: false, isOpened: false };
          // aborted as the connect is given up on, so its server draws no connection for it
          const givenUp = new AbortController();
          const isCurrent = (): boolean => {
            return current?.peer === peer;
          };

          const held = heldClientAddressOf(clientAddress);
          const peer: IMemoryPeerLike = {
            clientAddress: held?.kind === 'broker' ? Object.freeze({ ...held }) : held,
            port,

            // the server closed it: CLOSED, as a socket the peer closed, not clean at this end
            close: () => {
              if (isCurrent()) {
                drop();

                if (!client.isReconnecting()) {
                  setReadyStateClosed(client);
                  tell(CLOSE_EVENT, [false, false]);
                }
              } else {
                attempt.isClosedEarly = true;
              }
            },
            receive: (message) => {
              if (isCurrent()) {
                return (hold.offer(message), undefined);
              }

              // what comes once this end closed is dropped, as a socket's would be
              if (!attempt.isGivenUp && !attempt.isClosedEarly && !attempt.isOpened) {
                early.push(message);
              }
            },
          };

          let end: IMemoryEndLike;

          try {
            end = await createPromise<IMemoryEndLike>(
              (resolve, reject) => {
                if (!client.isReconnecting()) {
                  setReadyStateConnecting(client);
                }

                giveUp = (reason) => {
                  attempt.isGivenUp = true;
                  attempt.endedBy = firstEndOf(signal, reason);
                  givenUp.abort(attempt.endedBy);
                  reject(attempt.endedBy);
                };
                server
                  .accept(peer, {
                    signal:
                      signal === undefined
                        ? givenUp.signal
                        : AbortSignal.any([signal, givenUp.signal]),
                  })
                  .then(
                    (accepted) => {
                      // a connection drawn once its connect was given up on is closed at once;
                      // otherwise held, for a give-up that comes before its connect settled
                      if (attempt.isGivenUp) {
                        queueMicrotask(() => {
                          accepted.close(false);
                        });
                      } else {
                        attempt.accepted = accepted;
                      }

                      resolve(accepted);
                    },
                    (reason: unknown) => {
                      reject(toError(reason));
                    }
                  );
              },
              { clock: client.clock, signal, timeout }
            );

            // given up on as its connection was drawn, which the catch below closes; or closed by
            // its server
            if (signal?.aborted === true) {
              attempt.endedBy ??= toCancelError(signal);
            }

            if (attempt.endedBy !== undefined) {
              throw attempt.endedBy;
            }

            if (attempt.isClosedEarly) {
              throw new ConnectError(
                'the in-memory transport server closed the connection as it opened'
              );
            }
          } catch (reason) {
            const { accepted } = attempt;

            attempt.isGivenUp = true;
            attempt.accepted = undefined;
            givenUp.abort(reason);

            // ! a connection its server drew as the connect was given up on, its signal, its
            // clock or a dispose, before it settled: closed at once, unclean
            if (accepted !== undefined) {
              queueMicrotask(() => {
                accepted.close(false);
              });
            }

            if (!client.isReconnecting()) {
              setReadyStateClosed(client);
            }

            throw reason;
          } finally {
            giveUp = undefined;
          }

          current = { end, peer };
          attempt.isOpened = true;
          client.socket = end;
          setReadyStateOpen(client);

          for (const message of early) {
            if (isCurrent()) {
              hold.offer(message);
            }
          }
        },

        disconnect: (disconnectOptions) => {
          const { isClean = DISCONNECT_DEFAULTS.isClean, isQuick = DISCONNECT_DEFAULTS.isQuick } =
            disconnectOptions ?? {};

          if (!client.isOpen() || current === undefined) {
            return Promise.reject(new ReadyStateError(getReadyState(client), ReadyState.OPEN));
          }

          setReadyStateClosed(client);

          const end = drop();

          // its server told in a later turn, clean as this end's close says
          queueMicrotask(() => {
            end?.close(isClean);
          });
          tell(CLOSE_EVENT, [isClean, isQuick]);

          return Promise.resolve();
        },

        pause: () => {
          hold.pause();
        },
        resume: () => {
          hold.resume();
        },

        // ! the bytes copied now, so a sender that reuses its buffer changes nothing on its way
        send: ({ credential, data }) => {
          const end = current?.end;

          if (!client.isOpen() || end === undefined) {
            return Promise.reject(notOpenOf(getReadyState(client)));
          }

          const bytes = transferableOf(data);

          if (bytes === undefined) {
            return Promise.reject(
              new ProgrammerError('an in-memory connection carries envelopes, as bytes')
            );
          }

          // refused before it goes, the connection kept: a field could not carry it as it is
          if (credential !== undefined && !isFieldValue(credential)) {
            return Promise.reject(credentialRefusal());
          }

          // an empty credential carries none, as an empty field does
          const carried = credential === '' ? undefined : credential;

          queueMicrotask(() => {
            end.receive({ credential: carried, data: bytes });
          });

          return Promise.resolve();
        },

        [dispose]: () => {
          giveUp?.(new ConnectError('the transport client was disposed as it connected'));

          const end = drop();

          // the server told, as a connection dropped
          if (end !== undefined) {
            queueMicrotask(() => {
              end.close(false);
            });
          }
        },
      };
    }
  );
};
