// ── WebSocket server ──────────────────────────────────────────────────────────

// dependencies

import {
  createWebSocketTransportServer,
  type IWebSocketTransportServerOptions,
  type WebSocketTransportServer,
} from '../transport/server/websocket-transport-server';
import { assertLimitsHoldJwt, takesJwtOf } from '../router/shared/credentials';
import { limitsOf } from '../router/shared/router-limits';
import { assertMessageBytes } from '../transport/server/server-bounds';
import { createServer } from './server';
import type { IServer, IServerLayers, IServerOptions } from './types';

export * from './server';

// interfaces

/**
 * A WebSocket server's layers and options: the transport's options, and the rest as a server takes
 * them.
 */
export interface IWebSocketServerOptions<Data = unknown>
  extends
    Omit<IServerLayers<WebSocketTransportServer, Data>, 'transport'>,
    Omit<IServerOptions, 'clock'> {
  /**
   * The transport's options; binary comes as frames, so as `'arraybuffer'` or `'nodebuffer'`. A
   * message is an envelope at most — the limits' `maximumEnvelopeBytes` — unless
   * `maximumMessageBytes` says more: `ws` closes a connection that sends a larger one with 1009.
   * `maximumMessageBytes` is a whole number from an envelope's limit to 1,073,741,823, or a
   * {@link ProgrammerError}: the socket would cut off envelopes the router takes. It is judged after
   * the limits, and the rest of these after it (spec 12.2, 15.3). What may wait for a socket,
   * `maximumUnsentBytes`, is what a peer that keeps every rule can be owed under the limits, unless
   * it says otherwise. Its clock is every layer's.
   */
  transport: Omit<IWebSocketTransportServerOptions, 'binaryType'> & {
    binaryType?: 'arraybuffer' | 'nodebuffer' | undefined;
  };
}

// types

export type WebSocketServer<Data = unknown> = IServer<WebSocketTransportServer, Data>;

// definition

/**
 * A server over WebSocket: {@link createServer} with a WebSocket transport server, on `ws`'s
 * injected `WebSocketServer`, as its bottom layer.
 *
 * @example
 * import { createWebSocketServer } from '@francisdesjardins/bead/websocket-server';
 *
 * const server = createWebSocketServer({
 *   closeOnCommandTimeout: true,
 *   transport: { WebSocketServer },
 * });
 *
 * void server.transport.start({ port });
 */
export const createWebSocketServer = <Data = unknown>(
  options: IWebSocketServerOptions<Data>
): WebSocketServer<Data> => {
  // * its limits first, as its router judges them, the floor of a JWT it takes among them, then its
  // message bound, then its transport's options, none derived from a limit not judged (spec 12.2)
  const limits = limitsOf(options.limits);

  if (takesJwtOf(options.credentials)) {
    assertLimitsHoldJwt(limits);
  }

  const { chunkBytes, maximumAnsweringCalls, maximumEnvelopeBytes, maximumTransfers, windowBytes } =
    limits;
  const maximumMessageBytes = assertMessageBytes('maximumMessageBytes', {
    minimum: maximumEnvelopeBytes,
    value: options.transport.maximumMessageBytes ?? maximumEnvelopeBytes,
  });
  // * what a peer that keeps every rule can be owed at once (spec 15.12): a chunk a call each way, a
  // window a transfer, and two envelopes of the server's own
  // spec 15.12: the derived bound is at most 2⁵³ − 1
  const maximumUnsentBytes =
    options.transport.maximumUnsentBytes ??
    Math.min(
      2 * maximumAnsweringCalls * chunkBytes +
        maximumTransfers * windowBytes +
        2 * maximumEnvelopeBytes,
      Number.MAX_SAFE_INTEGER
    );

  return createServer<WebSocketTransportServer, Data>(
    {
      router: options.router,
      services: options.services,
      sessions: options.sessions,
      transport: createWebSocketTransportServer({
        ...options.transport,
        maximumMessageBytes,
        maximumUnsentBytes,
      }),
    },
    {
      closeOnCommandTimeout: options.closeOnCommandTimeout,
      connectionInactivityTimeout: options.connectionInactivityTimeout,
      credentials: options.credentials,
      limits,
      metricsRegistry: options.metricsRegistry,
      pacing: options.pacing,
      relay: options.relay,
    }
  );
};
