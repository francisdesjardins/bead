// ── Broker transport server ───────────────────────────────────────────────────

// dependencies

import {
  isToken,
  type IParcel,
  LEAST_RECEIVE_BOUND,
  PARCEL_LAYOUT,
  ParcelFlag,
  REFUSE_REASONS,
  CloseCode,
} from './parcel';
import { type IBrokerParticipant } from './broker-participant';
import { type IBrokerConnection, type IBrokerServing, portOf } from './participant-port';
import { assertHeldFinite, type TimeoutId } from '../runtime/clock';
import {
  CLOSE_EVENT,
  CONNECTION_EVENT,
  MESSAGE_EVENT,
  REFUSAL_EVENT,
} from '../transport/constants';
import { createPromise } from '../runtime/create-promise';
import { ProgrammerError } from '../transport/errors';
import { gaugesOf } from '../transport/gauges';
import { transferableOf } from '../runtime/transferable';
import type { IBrokerPeer } from '../transport/types';
import {
  assertCount,
  MAXIMUM_CONNECTIONS,
  MAXIMUM_CONNECTIONS_PER_ADDRESS,
} from '../transport/server-bounds';
import type { IProcedureAddress } from '../router/types';
import { type IProceduresTaken, proceduresTakenOf } from '../transport/procedures-taken';
import { createTransportServer } from '../transport/create-transport-server';
import type {
  BrokerTransportServer,
  IBrokerTransportServerOptions,
  ITransportServerClientAware,
  TransportServerConnectionHandle,
} from '../transport/server-types';

export type { IProcedureAddress } from '../router/types';
export { TRANSPORT_BROKER } from '../transport/constants';
export { MAXIMUM_CONNECTIONS, MAXIMUM_CONNECTIONS_PER_ADDRESS } from '../transport/server-bounds';
export type {
  BrokerTransportServer,
  IBrokerTransportServerOptions,
} from '../transport/server-types';

// interfaces

// a connection this transport holds, half-open until its third leg draws its handle, or an OPEN it
// holds unanswered until its participant's link is up, and the name its OPEN reached
interface IHeld {
  connection?: IBrokerConnection | undefined;
  handle?: TransportServerConnectionHandle | undefined;
  readonly key: string;
  readonly name: string;
  /** Its OPEN, held unanswered while its participant's link is not up. */
  readonly open?: IParcel | undefined;
  readonly peer: IBrokerPeer;
  timer?: TimeoutId | undefined;
}

// constants

// how a refusal of what it takes names it
const TRANSPORT = "a broker's server transport";

/** How long a half-open connection waits for its client's first parcel, by default (spec 15.23). */
export const ACCEPT_TIMEOUT = 30_000;

/**
 * What may wait on one connection for its broker, by default: a WebSocket's own bound, since a
 * broker carries the same router's envelopes (spec 15.12).
 */
export const MAXIMUM_UNSENT_BYTES = 184_551_424;

// helpers

const hexOf = (bytes: Uint8Array): string => {
  return Array.from(bytes, (byte) => {
    return byte.toString(16).padStart(2, '0');
  }).join('');
};

const openerOf = (open: IParcel): IBrokerPeer => {
  return Object.freeze({
    bound: open.bound ?? LEAST_RECEIVE_BOUND,
    id: open.id ?? '',
    incarnation: open.incarnation ?? new Uint8Array(),
    isSecure: ((open.flags ?? 0) & ParcelFlag.SECURE) !== 0,
  });
};

/** The first name `names` gives a second time, if any. */
const twiceOf = (names: readonly string[]): string | undefined => {
  return names.find((name, index) => {
    return names.indexOf(name) !== index;
  });
};

/**
 * What each name served takes (spec 9.11), checked as the transport is built (9.12): a name it does
 * not serve, or an address out of 16.2's ranges, is a {@link ProgrammerError}.
 */
const takenByNameOf = (
  proceduresByName: IBrokerTransportServerOptions['proceduresByName'],
  names: readonly string[]
): ReadonlyMap<string, IProceduresTaken> => {
  // a caller without types may give anything
  const given: unknown = proceduresByName;

  if (given === undefined) {
    return new Map();
  }

  if (typeof given !== 'object' || given === null || Array.isArray(given)) {
    throw new ProgrammerError(`${TRANSPORT} takes its procedures by name as a record of lists`);
  }

  const taken = new Map<string, IProceduresTaken>();

  for (const [name, procedures] of Object.entries(
    given as Readonly<Record<string, readonly IProcedureAddress[] | undefined>>
  )) {
    if (!names.includes(name)) {
      throw new ProgrammerError(
        `${TRANSPORT} takes procedures for ${name}, a name it does not serve (spec 9.12)`
      );
    }

    const listed = proceduresTakenOf(procedures, TRANSPORT);

    if (listed !== undefined) {
      taken.set(name, listed);
    }
  }

  return taken;
};

// definition

/**
 * A server's transport over a broker participant (spec 15.18 to 15.23), serving `names`: each OPEN
 * to one of them judged, in its order — a layout to come refused 426, a receive bound under 1,024
 * refused 400, a copy of one it holds dropped, one its server is not open to take, never started, its
 * start not settled, or its stop or its participant's begun, 503, whether its participant's link is
 * up or not, each refusal told, its address the id the OPEN claims; past
 * `maximumConnectionsPerAddress`, an OPEN takes the place of its id's oldest half-open connection,
 * and past `maximumConnections` of the oldest it holds, refused 503 where there is none — and any
 * other answered by an ACCEPT, half-open until the opener's first parcel naming both halves, which
 * draws its handle, its adapter's type first, `type=MQTT;participant=<id>;ordinal=n`, and tells its
 * router. A half-open connection whose third leg does not come within `acceptTimeout`, or whose
 * place an OPEN takes, is forgotten,
 * telling nothing, the second with a RESET to its peer before that OPEN's ACCEPT. While its
 * participant's link is not up, an OPEN it would answer is held unanswered, a half-open connection
 * in those bounds, one whose place an OPEN takes refused 503 `busy`; each is answered once that link
 * is up, in the order it came, its `acceptTimeout` running from that ACCEPT. Its stop or its
 * participant's refuses each 503 `busy` while its participant's adapter is up and forgets it
 * otherwise; a takeover, or the end of its participant's reconnection, forgets each. In a group, it
 * lets its names go while it holds `maximumConnections` open connections, never counting a
 * half-open one. It carries no credential toward its client, and a connection is secure
 * while its own leg and its peer's are, its own as `secure` says where given, its ACCEPT marked so.
 * Its start fails at the first of its names refused, letting go of each, one its broker grants late
 * among them. Its stop takes no OPEN, lets go of its names and closes each connection with 1001, its
 * names' unsubscriptions handed first, and settles once its broker let each go; its participant's
 * link is kept. Its participant's stop keeps it open, its names wanted and served again at its next
 * link; its start once its participant is disposed is a {@link ProgrammerError}, its state kept
 * (spec 15.21). A
 * connection its router paused is held by its participant, in order, its CLOSE behind what it
 * holds, to `maximumHeldEnvelopeBytes`, past which that connection alone is lost: nothing of a pause
 * reaches its peer over a broker, whose link carries other connections (spec 15.12, 15.23). Each
 * connection takes the procedures `proceduresByName` gives the name its OPEN reached, else
 * `procedures`, else every one (spec 9.11).
 *
 * @example
 * const transport = createBrokerTransportServer(participant, { names: ['interop'] });
 * transport.on('message', ({ address, credential, data }, connectionHandle) => {});
 * await transport.start();
 */
export const createBrokerTransportServer = (
  participant: IBrokerParticipant,
  options: IBrokerTransportServerOptions
): BrokerTransportServer => {
  const port = portOf(participant);
  const {
    isInGroup = false,
    maximumConnections = MAXIMUM_CONNECTIONS,
    maximumConnectionsPerAddress = MAXIMUM_CONNECTIONS_PER_ADDRESS,
    maximumUnsentBytes = MAXIMUM_UNSENT_BYTES,
    names,
    procedures,
    proceduresByName,
    secure,
  } = options;
  const acceptTimeout = assertHeldFinite('acceptTimeout', options.acceptTimeout ?? ACCEPT_TIMEOUT);

  assertCount('maximumConnections', { value: maximumConnections });
  assertCount('maximumConnectionsPerAddress', { value: maximumConnectionsPerAddress });
  assertCount('maximumUnsentBytes', { value: maximumUnsentBytes });

  if (
    !Array.isArray(names) ||
    names.length === 0 ||
    !names.every((name) => {
      return typeof name === 'string' && isToken(name);
    })
  ) {
    throw new ProgrammerError(
      "a broker's server transport serves one name at least, each a token of base64url's alphabet, 1 to 64 characters"
    );
  }

  // * a name given twice, refused once its names are tokens, before any is reserved (spec 15.16)
  const twice = twiceOf(names);

  if (twice !== undefined) {
    throw new ProgrammerError(`the name ${twice} is given twice`);
  }

  if (isInGroup && port.adapter.capabilities.groups !== true) {
    throw new ProgrammerError(
      `a name served in a group needs an adapter that offers groups, and the adapter of ${port.id} does not`
    );
  }

  // * what it takes, refused before its names are reserved (spec 9.12)
  const taken = proceduresTakenOf(procedures, TRANSPORT);
  const takenByName = takenByNameOf(proceduresByName, names);

  const giveBack = port.reserve(names);
  let isGivenBack = false;
  let unlisten = (): void => {};

  const served: ReadonlySet<string> = new Set(names);
  // * its own leg, as its application says of its own, or its participant's (spec 15.22)
  const isOwnLegSecure = secure ?? port.isSecure;
  // the peer of a connection the transport holds, which only `define` reaches: replaced by it, which
  // `createTransportServer` calls before it returns
  let peerOf = (_handle: TransportServerConnectionHandle): IBrokerPeer | undefined => {
    return undefined;
  };

  const transport = createTransportServer<IBrokerPeer, undefined>(
    (server, connections, { report, tell }) => {
      const { clock } = port;

      peerOf = (handle) => {
        return connections.get(handle)?.socket;
      };

      // * what its participant reports of its own names no connection: a message that is no parcel
      const hear = (error: Error): void => {
        report(error, undefined);
      };

      unlisten = port.relay(hear);

      // every connection it holds, half-open ones among them, by its opener's id and half
      const held = new Map<string, IHeld>();
      let ordinal = 0;
      let isServing = false;
      // in a group, whether it held `maximumConnections` open connections at its last change
      let isFull = false;

      const countOf = (id: string): number => {
        let count = 0;

        for (const { peer } of held.values()) {
          count += peer.id === id ? 1 : 0;
        }

        return count;
      };

      // the connections its third leg opened, never a half-open one
      const openCount = (): number => {
        let count = 0;

        for (const { handle } of held.values()) {
          count += handle === undefined ? 0 : 1;
        }

        return count;
      };

      // * in a group, its capacity is its broker's placement: its names let go while it holds
      // `maximumConnections` open, so that a flood of OPENs never lets them go (spec 15.18); settles
      // once its broker holds each, or let each go
      const wantOf = (name: string): Promise<void> => {
        return port.want(name, {
          group: isInGroup ? name : undefined,
          isWanted: isServing && (!isInGroup || openCount() < maximumConnections),
        });
      };

      const place = async (): Promise<void> => {
        await Promise.all([...served].map(wantOf));
      };

      // * only a change of its group's fullness asks its names or lets them go: a name left unheld
      // stays so until its server's next start, its group's next return under its bound, or a later
      // link (spec 15.21)
      const replace = (): void => {
        const wasFull = isFull;

        isFull = isInGroup && openCount() >= maximumConnections;

        if (!isServing || wasFull === isFull) {
          return;
        }

        for (const name of served) {
          wantOf(name).catch((reason: unknown) => {
            port.unserved(name, reason);
          });
        }
      };

      const refuse = (open: IParcel, status: number): void => {
        port.refuse(open, status);
        tell(REFUSAL_EVENT, [
          {
            address: open.id,
            authority: undefined,
            origin: undefined,
            port: 0,
            reason: REFUSE_REASONS[status] ?? String(status),
            status,
          },
        ]);
      };

      // ! one held until its participant's link was up keeps its place in their order
      const accept = (open: IParcel, { key, name }: { key: string; name: string }): void => {
        const peer = openerOf(open);
        const { id } = peer;
        const entry: IHeld = { key, name, peer };

        held.set(key, entry);
        entry.connection = port.connect(
          { acceptor: port.drawHalf(), isOpener: false, opener: open.opener, peer },
          {
            isSecure: isOwnLegSecure,
            maximumUnsentBytes,
            name,
            owner: {
              connectionHandle: () => {
                return entry.handle;
              },
              // * its third leg: the opener proved it reads the inbox it named; its handle drawn now
              opened: () => {
                clock.clearTimeout(entry.timer);
                entry.timer = undefined;
                ordinal += 1;

                const handle: TransportServerConnectionHandle = `type=${port.adapter.type};participant=${id};ordinal=${ordinal}`;
                const registered: ITransportServerClientAware<IBrokerPeer> = {
                  address: id,
                  connectionHandle: handle,
                  lastActivity: undefined,
                  port: 0,
                  socket: peer,
                  type: port.adapter.type,
                };

                entry.handle = handle;
                connections.set(handle, registered);
                tell(CONNECTION_EVENT, [
                  Object.freeze({ request: undefined, socket: peer }),
                  handle,
                ]);
                replace();
              },
              envelope: ({ credential, data }) => {
                const { handle } = entry;
                const registered = handle === undefined ? undefined : connections.get(handle);

                if (handle === undefined || registered === undefined) {
                  return;
                }

                registered.lastActivity = clock.Date.now();
                tell(MESSAGE_EVENT, [
                  {
                    address: id,
                    callerAddress: { kind: 'broker', participant: id, binding: port.adapter.type },
                    credential,
                    data,
                  },
                  handle,
                ]);
              },
              end: (wasClean) => {
                const { handle } = entry;

                clock.clearTimeout(entry.timer);
                held.delete(key);

                if (handle !== undefined) {
                  connections.delete(handle);
                  tell(CLOSE_EVENT, [wasClean, handle]);
                }

                replace();
              },
              // told always, with its handle once drawn
              report: (error) => {
                report(error, entry.handle);

                return true;
              },
              subject: () => {
                return entry.handle ?? `a half-open connection of ${id}`;
              },
            },
          }
        );
        // ! a half-open connection never waits without end: forgotten, nothing told, nothing sent
        entry.timer = clock.setTimeout(() => {
          entry.timer = undefined;
          entry.connection?.forget();
        }, acceptTimeout);
        // a browser's timer has no `unref`
        (entry.timer as { unref?: () => unknown }).unref?.();
      };

      // whether it waits for its third leg, or its participant's link's up
      const isHalfOpen = ({ connection, open }: IHeld): boolean => {
        return open !== undefined || connection?.isHalfOpen === true;
      };

      // the oldest half-open connection it holds, an OPEN it holds among them, of `id` where given:
      // the first its order of OPENs meets
      const oldestHalfOpenOf = (id: string | undefined): IHeld | undefined => {
        return held.values().find((entry) => {
          return isHalfOpen(entry) && (id === undefined || entry.peer.id === id);
        });
      };

      // * a place taken: the half-open connection forgotten, telling nothing, then a RESET of its
      // pair to the inbox its OPEN named, before the ACCEPT of the OPEN that takes it, so that its
      // client learns at once (spec 15.18, after RFC 4987 §3.4)
      const takePlaceOf = ({ connection, key, open }: IHeld): void => {
        // * an OPEN held is refused 503 `busy`, which asks no let-go
        if (open !== undefined) {
          held.delete(key);
          refuse(open, 503);
        } else if (connection !== undefined) {
          connection.forget();
          port.reset(connection);
        }
      };

      // * past a bound, the oldest half-open connection's place taken, of the OPEN's id first, then
      // of every id: whether a place is left to the OPEN
      const placeFor = (id: string): boolean => {
        // ! each bound read as it is reached: a place its id's bound took leaves the second
        const bounds = [
          {
            isPast: () => {
              return countOf(id) >= maximumConnectionsPerAddress;
            },
            of: id,
          },
          {
            isPast: () => {
              return held.size >= maximumConnections;
            },
            of: undefined,
          },
        ];

        for (const { isPast, of } of bounds) {
          if (isPast()) {
            const oldest = oldestHalfOpenOf(of);

            if (oldest === undefined) {
              return false;
            }

            takePlaceOf(oldest);
          }
        }

        return true;
      };

      // * an OPEN to `name` judged in its order (spec 15.18): its layout, its bound, a copy, its
      // stop, then its place; its id a token, since one that is no token does not read (15.17);
      // then held unanswered while its participant's link is not up (15.21)
      const offer = (open: IParcel, name: string): void => {
        // ! closed, its name left held: another may serve it, whose ACCEPT a refusal would beat
        if (!isServing && server.isClosed() && port.isLeft(name)) {
          port.release(name);

          return;
        }

        if (open.layout !== PARCEL_LAYOUT) {
          refuse(open, 426);

          return;
        }

        if ((open.bound ?? 0) < LEAST_RECEIVE_BOUND) {
          refuse(open, 400);

          return;
        }

        const id = open.id ?? '';
        const key = `${id}\n${hexOf(open.opener)}`;

        // * a copy of a connection it holds, or of an OPEN it holds, dropped in silence
        if (held.has(key)) {
          return undefined;
        }

        // * its server not open yet, or its stop or its participant's under way: what its broker
        // hands it as it asks its names or lets them go is refused, its adapter still up; a name a
        // failed let-go left held asked to go again (spec 15.18, 15.21)
        if (!isServing || !server.isOpen() || port.stopped.aborted || !placeFor(id)) {
          refuse(open, 503);
          port.release(name);

          return;
        }

        if (!participant.isLinked) {
          held.set(key, { key, name, open, peer: openerOf(open) });

          return;
        }

        accept(open, { key, name });

        return;
      };

      // * each OPEN it holds answered in the order it came, as its participant's link tells up; its
      // ACCEPT sets its key again, which keeps its place in the map read as it goes
      const answerHeld = (): void => {
        // ! its stop called, its body a turn later: what it holds is that stop's to refuse 503 while
        // its participant's adapter is up (spec 15.21)
        if (!isServing || !server.isOpen()) {
          return;
        }

        for (const { key, name, open } of held.values()) {
          if (open !== undefined) {
            accept(open, { key, name });
          }
        }
      };

      // * each OPEN it holds refused 503 `busy`, which asks no let-go, or forgotten, telling
      // nothing (spec 15.18, 15.21)
      const endHeld = ({ isRefused }: { isRefused: boolean }): void => {
        for (const { key, open } of held.values()) {
          if (open !== undefined) {
            held.delete(key);

            if (isRefused) {
              refuse(open, 503);
            }
          }
        }
      };

      const serving: IBrokerServing = { answerHeld, endHeld, offer, report: hear };

      const entryOf = (handle: TransportServerConnectionHandle): IHeld | undefined => {
        return held.values().find((entry) => {
          return entry.handle === handle;
        });
      };

      return {
        clock,
        defaults: { address: port.id, findOpenPort: false, port: 0 },
        isSecure: port.isSecure,
        secure,
        type: port.adapter.type,
        // * by the name its OPEN reached, else every name's; present only when it was given any
        // (spec 9.11)
        ...(taken === undefined && takenByName.size === 0
          ? {}
          : {
              takesProcedure: (connectionHandle, address) => {
                const entry = entryOf(connectionHandle);

                if (entry === undefined) {
                  return false;
                }

                const listed = takenByName.get(entry.name) ?? taken;

                return listed === undefined || listed.has(address);
              },
            }),

        // ! its participant outranks it: once disposed, a start over it is a misuse, its state kept
        // (spec 15.21)
        assertStart: () => {
          if (port.isDisposed) {
            throw new ProgrammerError(`the participant ${port.id} is disposed`);
          }
        },
        close: (connection) => {
          entryOf(connection.connectionHandle)?.connection?.close(CloseCode.NORMAL_CLOSURE);

          return Promise.resolve();
        },
        // * its participant holds what comes for it, never pausing its link, which carries other
        // connections, and loses it alone past maximumHeldEnvelopeBytes (spec 15.12, 15.23)
        pause: (connection) => {
          entryOf(connection.connectionHandle)?.connection?.pause();
        },
        resume: (connection) => {
          entryOf(connection.connectionHandle)?.connection?.resume();
        },
        gauges: () => {
          let halfOpen = 0;
          let unsentBytes = 0;
          let largestPartsBytes = 0;
          let largestUnsentBytes = 0;

          for (const entry of held.values()) {
            const { connection } = entry;

            halfOpen += isHalfOpen(entry) ? 1 : 0;
            unsentBytes += connection?.unsentBytes ?? 0;
            largestPartsBytes = Math.max(largestPartsBytes, connection?.partsBytes ?? 0);
            largestUnsentBytes = Math.max(largestUnsentBytes, connection?.unsentBytes ?? 0);
          }

          // what its participant holds across its connections: its parts, and the departures
          const { ceilings, counts } = participant.gauges();

          return gaugesOf({
            ceilings: {
              connections: maximumConnections,
              halfOpen: maximumConnections,
              largestPartsBytes: ceilings['largestPartsBytes'] ?? 0,
              largestUnsentBytes: maximumUnsentBytes,
              partsBytes: ceilings['partsBytes'] ?? 0,
            },
            counts: {
              departures: counts['departures'] ?? 0,
              halfOpen,
              largestPartsBytes,
              largestUnsentBytes,
              names: [...port.names].filter((name) => {
                return !isGivenBack && served.has(name);
              }).length,
              partsBytes: counts['partsBytes'] ?? 0,
              unsentBytes,
            },
          });
        },
        // a credential given here is not carried: the router fails a command that presents one
        // its transport cannot carry before it goes, DESTINATION_UNREACHABLE (spec 15.22)
        send: async ({ data }, connection) => {
          const bytes = transferableOf(data);

          if (bytes === undefined) {
            throw new ProgrammerError('a broker connection carries envelopes, as bytes');
          }

          await entryOf(connection.connectionHandle)?.connection?.send(new Uint8Array(bytes));
        },
        // * settles once its broker holds each name it serves, and fails on one refused; links anew
        // a participant whose link was taken over
        start: async ({ signal }) => {
          const settled = port.starting(served);

          try {
            // ! its signal ends its own wait alone: its participant's link goes on, which every
            // server and client of that participant shares
            await createPromise(
              (resolve, reject) => {
                port.linked({ isStart: true }).then(resolve, reject);
              },
              { signal }
            );

            for (const name of served) {
              port.serve(name, serving);
            }

            isServing = true;
            isFull = isInGroup && openCount() >= maximumConnections;

            try {
              await createPromise(
                (resolve, reject) => {
                  place().then(resolve, reject);
                },
                { signal }
              );
            } catch (reason) {
              // * a start that fails serves nothing: each name its broker granted it, or grants it
              // late, let go as its stop lets it go, handed before it fails, and wanted no more
              // (spec 15.21); a stop that met it lets them go itself, asking each once
              isServing = false;

              if (!server.isClosing()) {
                void place();
              }

              throw reason;
            }
          } finally {
            settled();
          }

          return { address: port.id, port: 0 };
        },
        // * no OPEN taken from its start, its names let go, each unsubscription handed before each
        // connection's CLOSE of 1001, settling once its broker let each go; its participant's link
        // kept (spec 15.21)
        stop: async () => {
          isServing = false;
          // * each OPEN it holds for its participant's up: refused 503 while its participant's
          // adapter is up, forgotten otherwise (spec 15.18)
          endHeld({ isRefused: port.isAdapterUp });

          const letGo = place();

          for (const { connection } of held.values()) {
            connection?.close(CloseCode.GOING_AWAY);
          }

          await letGo;
        },
      };
    }
  );

  const dispose = transport[Symbol.asyncDispose].bind(transport);
  let disposed: Promise<void> | undefined;

  return Object.assign(transport, {
    [Symbol.asyncDispose]: (): Promise<void> => {
      disposed ??= Promise.resolve(dispose()).finally(() => {
        isGivenBack = true;
        giveBack();
        unlisten();
      });

      return disposed;
    },
    // a connection secure while its own leg and its peer's are, its application saying otherwise
    // of its own leg alone (spec 15.22)
    isSecure: (connectionHandle: TransportServerConnectionHandle): boolean => {
      return isOwnLegSecure && peerOf(connectionHandle)?.isSecure === true;
    },
  });
};
