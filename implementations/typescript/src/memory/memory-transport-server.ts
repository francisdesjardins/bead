// ── Memory transport server ───────────────────────────────────────────────────

// dependencies

import { clientAddressTextOf, heldClientAddressOf } from '../transport/client-address';
import {
  CLOSE_EVENT,
  CONNECTION_EVENT,
  MESSAGE_EVENT,
  TRANSPORT_MEMORY,
} from '../transport/constants';
import { ConnectError, ProgrammerError, toCancelError } from '../transport/errors';
import { createHold, type IHold } from '../transport/hold';
import { getReadyStateName } from '../transport/ready-state';
import { transferableOf } from '../runtime/transferable';
import type {
  IMemoryAcceptOptions,
  IMemoryEndLike,
  IMemoryPeerLike,
  ITransportMessage,
} from '../transport/types';
import { takingOf } from '../transport/procedures-taken';
import { createTransportServer, generateHandle } from '../transport/create-transport-server';
import type {
  IMemoryTransportServerOptions,
  ITransportServerClientAware,
  ITransportServerStartOptions,
  MemoryTransportServer,
} from '../transport/server-types';

export type { IProcedureAddress } from '../router/types';
export { TRANSPORT_MEMORY } from '../transport/constants';
export type {
  ClientAddress,
  IMemoryAcceptOptions,
  IMemoryEndLike,
  IMemoryPeerLike,
  IMemoryTransportServerLike,
} from '../transport/types';
export type {
  IMemoryTransportServerOptions,
  MemoryTransportServer,
} from '../transport/server-types';

// constants

/** What an omitted start option resolves to: in memory, a server listens on no address and no port. */
export const START_DEFAULTS = Object.freeze({
  address: 'local',
  findOpenPort: false,
  port: 0,
} satisfies ITransportServerStartOptions);

// definition

/**
 * A transport server in memory, for a client's router of the same process (spec 15.13): a gateway
 * calling its application's server, a third language's core before it has a socket, a test. A
 * client's connect draws a connection, named `type=MEMORY;ip=<address>;ordinal=n` by the client's
 * address it gave, `local` when none, and hands that address and port, or none, with each envelope. Each envelope
 * crosses as a copy, whole, once and in order, in a later turn than its send; a credential its
 * client handed with a request crosses beside it, and none goes toward the client.
 *
 * It never leaves the process, so it is secure; it holds no bound, heartbeat or timeout of its own,
 * its routers' limits bounding what crosses. A connection its router paused holds what its client
 * sends, in order, without bound, its peer its application's own code, and hands it on once
 * resumed (spec 15.12). Either end closes a connection, the other told in a
 * later turn; `stop` closes each, and a connect while it does not listen fails, a
 * {@link ConnectError}.
 *
 * @example
 * const server = createMemoryTransportServer();
 * server.on('message', ({ clientAddress, credential, data }, connectionHandle) => {});
 * await server.start();
 */
export const createMemoryTransportServer = (
  options?: IMemoryTransportServerOptions
): MemoryTransportServer => {
  const taking = takingOf(options?.procedures, 'an in-memory transport server');
  // `accept` reaches the registry and `tell`, which only `define` is handed: replaced by it, which
  // `createTransportServer` calls before it returns
  let acceptOf = (
    _peer: IMemoryPeerLike,
    _options?: IMemoryAcceptOptions
  ): Promise<IMemoryEndLike> => {
    return Promise.reject(new ConnectError('the in-memory transport server is not built'));
  };

  const transport = createTransportServer<IMemoryPeerLike, undefined>(
    (server, connections, { tell }) => {
      let ordinal = 0;
      // what each connection holds while its router paused it, without bound: its peer is its
      // application's own code (spec 15.12, 15.13)
      const holds = new WeakMap<
        ITransportServerClientAware<IMemoryPeerLike>,
        IHold<ITransportMessage>
      >();

      // a connection held ends: closed at this end, clean, its client told in a later turn; or at
      // its client's, told here as its client closed it; what either end still had on its way goes
      // unheard
      const end = (
        connection: ITransportServerClientAware<IMemoryPeerLike>,
        { isClosedHere, wasClean }: { isClosedHere: boolean; wasClean: boolean }
      ): void => {
        const { connectionHandle, socket: peer } = connection;

        connections.delete(connectionHandle);
        holds.get(connection)?.drop();

        if (isClosedHere) {
          queueMicrotask(() => {
            peer.close(true);
          });
        }

        tell(CLOSE_EVENT, [wasClean, connectionHandle]);
      };

      acceptOf = (peer, acceptOptions) => {
        const signal = acceptOptions?.signal;

        return new Promise((resolve, reject) => {
          // * a later turn than the connect, so its client's router is never entered from it
          queueMicrotask(() => {
            // a connect its client gave up on draws no connection
            if (signal?.aborted) {
              return (reject(toCancelError(signal)), undefined);
            }

            if (!server.isOpen()) {
              return (
                reject(
                  new ConnectError(
                    `the in-memory transport server is ${getReadyStateName(server)}, not open`
                  )
                ),
                undefined
              );
            }

            const clientAddress = heldClientAddressOf(peer.clientAddress);
            const address =
              clientAddress === undefined
                ? START_DEFAULTS.address
                : clientAddressTextOf(clientAddress);
            const connectionHandle = generateHandle({
              ip: address,
              ordinal: (ordinal += 1),
              type: TRANSPORT_MEMORY,
            });
            const connection: ITransportServerClientAware<IMemoryPeerLike> = {
              address,
              connectionHandle,
              lastActivity: undefined,
              port: peer.port ?? 0,
              socket: peer,
              type: TRANSPORT_MEMORY,
            };
            const isHeld = (): boolean => {
              return connections.get(connectionHandle) === connection;
            };

            connections.set(connectionHandle, connection);
            holds.set(
              connection,
              createHold((message) => {
                if (isHeld()) {
                  tell(MESSAGE_EVENT, [message, connectionHandle]);
                }
              })
            );
            tell(CONNECTION_EVENT, [
              Object.freeze({ request: undefined, socket: peer }),
              connectionHandle,
            ]);
            resolve({
              close: (wasClean) => {
                if (isHeld()) {
                  end(connection, { isClosedHere: false, wasClean });
                }
              },
              receive: ({ credential, data }: ITransportMessage) => {
                if (!isHeld()) {
                  return;
                }

                connection.lastActivity = server.clock.Date.now();
                holds.get(connection)?.offer({
                  clientAddress,
                  credential,
                  data,
                  port: peer.port,
                });
              },
            });
          });
        });
      };

      return {
        clock: options?.clock,
        defaults: START_DEFAULTS,
        isSecure: true,
        type: TRANSPORT_MEMORY,
        ...taking,

        // * its close told in a later turn, after what it sent before, so no router is entered
        // again from its own call; settled once told
        close: (connection) => {
          return new Promise((resolve) => {
            queueMicrotask(() => {
              if (connections.get(connection.connectionHandle) === connection) {
                end(connection, { isClosedHere: true, wasClean: true });
              }

              resolve();
            });
          });
        },
        // * held while paused, in order, handed on from a microtask once resumed
        pause: (connection) => {
          holds.get(connection)?.pause();
        },
        resume: (connection) => {
          holds.get(connection)?.resume();
        },
        // a credential given here is not carried: the router fails a command that presents one
        // its transport cannot carry before it goes, DESTINATION_UNREACHABLE (decision 0010)
        send: ({ data }, { socket: peer }) => {
          const bytes = transferableOf(data);

          if (bytes === undefined) {
            return Promise.reject(
              new ProgrammerError('an in-memory connection carries envelopes, as bytes')
            );
          }

          queueMicrotask(() => {
            peer.receive({ data: bytes });
          });

          return Promise.resolve();
        },
        start: ({ address, port }) => {
          return Promise.resolve({ address, port });
        },
        // every connection ended in one later turn, in the order they came: none drawn in a turn
        // before it is left open, and none is drawn after it
        stop: () => {
          return new Promise((resolve) => {
            queueMicrotask(() => {
              for (const connection of connections.values()) {
                end(connection, { isClosedHere: true, wasClean: true });
              }

              resolve();
            });
          });
        },
      };
    }
  );

  return Object.assign(transport, {
    accept: (peer: IMemoryPeerLike, options?: IMemoryAcceptOptions): Promise<IMemoryEndLike> => {
      return acceptOf(peer, options);
    },
  });
};
