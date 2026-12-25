// ── Broker transport client ───────────────────────────────────────────────────

// dependencies

import {
  CloseCode,
  isToken,
  type IParcel,
  LEAST_RECEIVE_BOUND,
  ParcelFlag,
  REFUSE_REASONS,
} from './parcel';
import { type IBrokerParticipant } from './broker-participant';
import { type IBrokerConnection, portOf } from './participant-port';
import { BROKER_PUBLISHED, CLOSE_EVENT, MESSAGE_EVENT } from '../transport/constants';
import { createPromise } from '../runtime/create-promise';
import {
  ConnectError,
  credentialRefusal,
  firstEndOf,
  GenericError,
  notOpenOf,
  ProgrammerError,
  ReadyStateError,
  toError,
} from '../transport/errors';
import { isFieldValue } from '../transport/field-value';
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
import type { IBrokerPeer, ITransportMessage } from '../transport/types';
import { assertCount } from '../transport/server-bounds';
import { dispose } from '../transport/client-symbols';
import { createTransportClient } from '../transport/create-transport-client';
import { DISCONNECT_DEFAULTS } from '../transport/transport-client';
import type {
  BrokerTransportClient,
  IBrokerRefusal,
  IBrokerTransportClientConnectOptions,
  IBrokerTransportClientOptions,
} from '../transport/client-types';

export { TRANSPORT_BROKER } from '../transport/constants';
export type {
  BrokerTransportClient,
  IBrokerRefusal,
  IBrokerTransportClientConnectOptions,
  IBrokerTransportClientOptions,
} from '../transport/client-types';

// interfaces

// one connect, from its OPEN to the end of its connection
interface IAttempt {
  connection?: IBrokerConnection | undefined;
  /** What its connection handed on before its connect opened, heard once it has. */
  readonly early: ITransportMessage[];
  /** What ended its connection while its connect was under way: that connect's failure, built. */
  endedBy?: ConnectError | undefined;
  /** What gave its connect up, a dispose or its participant's stop: that connect's failure. */
  givenUpBy?: Error | undefined;
  isEnded: boolean;
  isEndedEarly: boolean;
  isOpen: boolean;
  release: () => void;
}

// constants

/** What an omitted connect option resolves to: an OPEN answered within 10 seconds, or not at all. */
export const CONNECT_DEFAULTS = Object.freeze({ timeout: 10_000 });

/**
 * What may wait on its connection for its broker, by default: a WebSocket's own bound, since a broker
 * carries the same router's envelopes (spec 15.12).
 */
export const MAXIMUM_UNSENT_BYTES = 184_551_424;

// definition

/**
 * A connect its server refused (spec 15.18), named as section 15.6 names a refusal: the REFUSE's
 * status and reason, a 426's layouts its server reads; or `no-subscriber`, its broker saying no
 * participant serves the name. It is the `cause` of the {@link ConnectError} the connect fails with.
 */
export class BrokerRefusedError extends GenericError {
  public override readonly name: string = 'BrokerRefusedError';

  /** The layouts a 426 names. */
  public readonly layouts: readonly number[] | undefined;
  /** `malformed`, `layout-refused`, `busy`, or `no-subscriber`. */
  public readonly reason: string;
  /** The REFUSE's status; none for `no-subscriber`. */
  public readonly status: number | undefined;

  public constructor({ layouts, reason, status }: IBrokerRefusal) {
    super(
      status === undefined
        ? `no participant serves the name: ${reason}`
        : `the server refused the connection: ${String(status)} ${reason}`
    );

    this.layouts = layouts;
    this.reason = reason;
    this.status = status;
  }
}

// a connect's failure, its refusal the cause (spec 15.18)
const refusedOf = (refusal: BrokerRefusedError): ConnectError => {
  return new ConnectError(refusal.message, { cause: refusal });
};

// a connect whose connection may still end it: neither open, nor given up, nor ended already
const isUnderWay = ({ isEnded, isEndedEarly, isOpen }: IAttempt): boolean => {
  return !isOpen && !isEnded && !isEndedEarly;
};

/**
 * A client's transport over a broker participant (spec 15.18 to 15.22): `connect` publishes an OPEN
 * to the server's name, its half drawn anew, and takes the first ACCEPT naming it, sending at once
 * the PING of its third leg; any other ACCEPT is reset by its participant, and a REFUSE fails the
 * connect, a {@link ConnectError} whose `cause` is a {@link BrokerRefusedError}, as does a broker
 * that says nothing serves the name. Its broker's refusal of its OPEN, and what ends its connection
 * as it opens, fail it too, named by what ended it (spec 15.21). Each
 * envelope crosses in DATA parcels, in parts past its server's bound, with the credential a request
 * presents, any field value; a server's DATA that carries one closes the connection with 1002. It is
 * secure while its participant's leg and its server's are; a reconnection opens a new connection
 * through the same name, possibly to another participant. Paused by its router, whole, a pause that
 * outlasts its connection, its participant holds what comes on it, in order, to
 * `maximumHeldEnvelopeBytes`, and never pauses its link (spec 15.12, 15.23). As its participant
 * stops, a connect under way fails at once, stopped as it connected, and a reconnection under way
 * ends, cancelled, the stop its cause; once that stop settled, a connect or a reconnect links it
 * anew. Once its participant is disposed, a connect or a reconnect is a {@link ProgrammerError}, its
 * state and its target kept (spec 15.21).
 *
 * @example
 * const client = participant.client();
 * client.on('message', ({ data }) => {});
 * await client.connect({ server: 'interop' });
 * await client.send({ credential: 'Bearer token', data: envelope });
 */
export const createBrokerTransportClient = (
  participant: IBrokerParticipant,
  options?: IBrokerTransportClientOptions
): BrokerTransportClient => {
  const port = portOf(participant);
  const { maximumUnsentBytes = MAXIMUM_UNSENT_BYTES } = options ?? {};

  assertCount('maximumUnsentBytes', { value: maximumUnsentBytes });

  return createTransportClient<IBrokerPeer, IBrokerTransportClientConnectOptions>(
    (client, { report, tell }) => {
      let current: IAttempt | undefined;
      // the attempt its connect returned open last, whose connection a refusal is told of
      let lastOpened: IAttempt | undefined;
      // the connect in flight, given up on so that a dispose under it cannot leave it pending
      let connecting:
        | { giveUp: (reason: Error) => void; signal: AbortSignal | undefined }
        | undefined;
      let isPeerSecure = false;
      // * paused whole by its router, a pause outlasting its connection: its participant holds what
      // comes on the connection, never its link; what came before its connect returned is held here
      // behind its pause, in order (spec 15.12, 15.23)
      const hold = createHold((message: ITransportMessage) => {
        tell(MESSAGE_EVENT, [message]);
      });

      const drop = (): IAttempt | undefined => {
        const attempt = current;

        current = undefined;
        client.socket = null;
        hold.drop();

        return attempt;
      };

      // the connection a connect's ACCEPT opens, told what befalls it once its connect opened
      const connectionOf = (
        attempt: IAttempt,
        { accepted, opener }: { accepted: IParcel; opener: Uint8Array }
      ) => {
        const peer: IBrokerPeer = Object.freeze({
          bound: accepted.bound ?? LEAST_RECEIVE_BOUND,
          id: accepted.id ?? '',
          incarnation: accepted.incarnation ?? new Uint8Array(),
          isSecure: ((accepted.flags ?? 0) & ParcelFlag.SECURE) !== 0,
        });

        return port.connect(
          { acceptor: accepted.acceptor, isOpener: true, opener, peer },
          {
            maximumUnsentBytes,
            owner: {
              envelope: ({ data }) => {
                const message = { data };

                if (current === attempt && attempt.isOpen) {
                  return (hold.offer(message), undefined);
                }

                if (!attempt.isEnded) {
                  attempt.early.push(message);
                }

                return undefined;
              },
              // its server closed it, or it was lost: CLOSED, clean by a CLOSE of 1000 alone; ended as
              // its connect is under way, that connect fails with what ended it, where it was told
              end: (wasClean, why) => {
                if (current !== attempt) {
                  if (isUnderWay(attempt)) {
                    attempt.endedBy ??= why;
                  }

                  attempt.isEndedEarly = true;

                  return;
                }

                drop();

                if (!client.isReconnecting()) {
                  setReadyStateClosed(client);
                  tell(CLOSE_EVENT, [wasClean, false]);
                }
              },
              // * told of the connection its connect returned open last, held or let go; what ends one
              // while its connect is under way fails that connect, its cause, and one whose connect
              // never opened, or that a later one's opening replaced, is reported nowhere (spec 15.15,
              // 15.21)
              report: (error) => {
                if (lastOpened === attempt) {
                  report(error);

                  return true;
                }

                if (isUnderWay(attempt)) {
                  attempt.endedBy ??= new ConnectError(error.message, { cause: error });
                }

                return false;
              },
              subject: () => {
                return `the connection to ${peer.id}`;
              },
            },
          }
        );
      };

      return {
        clock: port.clock,
        get isSecure() {
          return port.isSecure && isPeerSecure;
        },

        // ! its participant outranks it: once disposed, a connect or a reconnect over it is a misuse,
        // refused before its state moves or its target is kept (spec 15.21)
        assertConnect: ({ server }) => {
          if (typeof server !== 'string' || !isToken(server)) {
            throw new ProgrammerError(
              `a server's name is a token of base64url's alphabet, 1 to 64 characters, not ${JSON.stringify(server)}`
            );
          }

          if (port.isDisposed) {
            throw new ProgrammerError(`the participant ${port.id} is disposed`);
          }
        },
        carries: isFieldValue,
        // * read as a reconnection is called: one under way, or called while its participant's stop
        // is, ends as that stop is called, cancelled; one called once it settled reads the next
        get lifetime() {
          return port.stopped;
        },

        connect: async ({ server, signal, timeout = CONNECT_DEFAULTS.timeout }) => {
          const attempt: IAttempt = {
            early: [],
            isEnded: false,
            isEndedEarly: false,
            isOpen: false,
            release: noop,
          };

          if (!client.isReconnecting()) {
            setReadyStateConnecting(client);
          }

          // * its participant's stop current at its call: one called before it settled fails it at
          // once, whether it awaits its participant's link or its answer (spec 15.21)
          const { stopped } = port;
          // its time from its start: its OPEN lives in its broker what is left of it (spec 15.18)
          const startedAt = port.clock.performance.now();
          const timeLeft = (): number | undefined => {
            const left = timeout - (port.clock.performance.now() - startedAt);

            return Number.isFinite(left) ? Math.max(1, Math.ceil(left)) : undefined;
          };

          const overtaken = (): void => {
            connecting?.giveUp(
              new ConnectError(`the participant ${port.id} stopped as it connected`)
            );
          };

          try {
            await createPromise(
              (resolve, reject) => {
                // ! ended at once: a link that comes up after it sends no OPEN
                connecting = {
                  giveUp: (reason) => {
                    attempt.isEnded = true;
                    attempt.givenUpBy ??= reason;
                    reject(reason);
                  },
                  signal,
                };

                stopped.addEventListener('abort', overtaken, { once: true });

                // * its link up first, within its time (spec 15.15); then its OPEN, its half drawn
                // anew, and the first answer naming that half
                const opening = async (): Promise<void> => {
                  // ! without its signal, which would end the link its participant shares
                  await port.linked();

                  if (attempt.isEnded || signal?.aborted === true) {
                    return;
                  }

                  const opener = port.drawHalf();

                  attempt.release = port.awaitAnswers(opener, {
                    accept: (accepted) => {
                      attempt.release();
                      attempt.connection = connectionOf(attempt, { accepted, opener });

                      if (hold.isPaused) {
                        attempt.connection.pause();
                      }

                      resolve();
                    },
                    fail: (error) => {
                      attempt.release();
                      reject(error);
                    },
                    refuse: ({ layouts, status = 0 }) => {
                      attempt.release();
                      reject(
                        refusedOf(
                          new BrokerRefusedError({
                            layouts,
                            reason: REFUSE_REASONS[status] ?? String(status),
                            status,
                          })
                        )
                      );
                    },
                  });

                  // * its OPEN's word that fails is judged by its participant, its refusal or what
                  // ended its link, a ConnectError that fails it as it is
                  const published = await port.open(server, {
                    expiresAfter: timeLeft(),
                    opener,
                  });

                  if (published === BROKER_PUBLISHED.NO_SUBSCRIBER) {
                    attempt.release();
                    reject(
                      refusedOf(new BrokerRefusedError({ reason: BROKER_PUBLISHED.NO_SUBSCRIBER }))
                    );
                  }
                };

                opening().catch((reason: unknown) => {
                  reject(toError(reason));
                });
              },
              { clock: port.clock, signal, timeout }
            );

            // ! given up on after its ACCEPT and before this continuation ran: it fails all the same,
            // and never opens past its dispose or its participant's stop (spec 15.15, 15.21)
            if (attempt.givenUpBy !== undefined) {
              throw attempt.givenUpBy;
            }

            // * what ended it as it opened names the connect's failure: its participant's stop; a
            // refusal or a loss of its own, its cause; its link's loss or takeover; or else its
            // server's CLOSE or RESET, its peer's GONE, or a parcel no subscriber took (spec 15.21)
            if (attempt.isEndedEarly || attempt.connection === undefined) {
              if (stopped.aborted) {
                throw new ConnectError(`the participant ${port.id} stopped as it connected`);
              }

              throw (
                attempt.endedBy ?? new ConnectError('the server closed the connection as it opened')
              );
            }
          } catch (reason) {
            // ! what the connect drew as it ended is let go: a later ACCEPT is reset, one taken is
            attempt.isEnded = true;
            attempt.release();
            attempt.connection?.reset();

            if (!client.isReconnecting()) {
              setReadyStateClosed(client);
            }

            throw toError(reason);
          } finally {
            stopped.removeEventListener('abort', overtaken);
            connecting = undefined;
          }

          current = attempt;
          lastOpened = attempt;
          attempt.isOpen = true;
          isPeerSecure = attempt.connection.peer.isSecure;
          client.socket = attempt.connection.peer;
          setReadyStateOpen(client);

          for (const message of attempt.early.splice(0)) {
            if (current === attempt) {
              hold.offer(message);
            }
          }
        },

        // a clean close by a CLOSE of 1000; any other by a RESET, at once
        disconnect: (disconnectOptions) => {
          const { isClean = DISCONNECT_DEFAULTS.isClean, isQuick = DISCONNECT_DEFAULTS.isQuick } =
            disconnectOptions ?? {};

          if (!client.isOpen() || current === undefined) {
            return Promise.reject(new ReadyStateError(getReadyState(client), ReadyState.OPEN));
          }

          setReadyStateClosed(client);

          const connection = drop()?.connection;

          if (isClean) {
            connection?.close(CloseCode.NORMAL_CLOSURE);
          } else {
            connection?.reset();
          }

          tell(CLOSE_EVENT, [isClean, isQuick]);

          return Promise.resolve();
        },

        pause: () => {
          hold.pause();
          current?.connection?.pause();
        },
        // what it held here first, then what its participant held, each from a microtask in turn
        resume: () => {
          hold.resume();
          current?.connection?.resume();
        },

        send: ({ credential, data }) => {
          const connection = current?.connection;

          if (!client.isOpen() || connection === undefined) {
            return Promise.reject(notOpenOf(getReadyState(client)));
          }

          const bytes = transferableOf(data);

          if (bytes === undefined) {
            return Promise.reject(
              new ProgrammerError('a broker connection carries envelopes, as bytes')
            );
          }

          // refused before it goes, the connection kept: a field could not carry it as it is
          if (credential !== undefined && !isFieldValue(credential)) {
            return Promise.reject(credentialRefusal());
          }

          // an empty credential carries none, as an empty field does
          return connection.send(new Uint8Array(bytes), {
            credential: credential === '' ? undefined : credential,
          });
        },

        [dispose]: () => {
          connecting?.giveUp(
            firstEndOf(
              connecting.signal,
              new ConnectError('the transport client was disposed as it connected')
            )
          );
          drop()?.connection?.reset();
        },
      };
    }
  );
};
