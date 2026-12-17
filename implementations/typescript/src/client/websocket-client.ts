// ── WebSocket client ──────────────────────────────────────────────────────────

// dependencies

import {
  createWebSocketTransportClient,
  type IWebSocketTransportClientOptions,
  type WebSocketTransportClient,
} from '../transport/client/websocket-transport-client';
import { assertLimitsHoldJwt, presentsJwtOf, takesJwtOf } from '../router/shared/credentials';
import { limitsOf } from '../router/shared/router-limits';
import { assertMessageBytes } from '../transport/server/server-bounds';
import { createClient } from './client';
import type { IClient, IClientLayers, IClientOptions } from './types';

export * from './client';

// interfaces

/**
 * A WebSocket client's layers and options: the transport's options, and the router, the services
 * and the limits as a client takes them.
 */
export interface IWebSocketClientOptions
  extends Omit<IClientLayers<WebSocketTransportClient>, 'transport'>, IClientOptions {
  /**
   * The transport's options; binary comes as frames, so as `'arraybuffer'` or `'nodebuffer'`. A
   * message is an envelope at most — the limits' `maximumEnvelopeBytes` — unless
   * `maximumMessageBytes` says more, where its `WebSocket` takes a bound: `ws` closes a connection
   * that sends a larger one with 1009. `maximumMessageBytes` is a whole number from an envelope's
   * limit to 1,073,741,823, or a {@link ProgrammerError}: the socket would cut off envelopes the
   * router takes. It is judged after the limits, and the rest of these after it (spec 12.2, 15.3).
   * The clock is every layer's.
   */
  transport?:
    | (Omit<IWebSocketTransportClientOptions, 'binaryType'> & {
        binaryType?: 'arraybuffer' | 'nodebuffer' | undefined;
      })
    | undefined;
}

// types

export type WebSocketClient = IClient<WebSocketTransportClient>;

// definition

/**
 * A client over WebSocket: {@link createClient} with a WebSocket transport as its bottom layer.
 *
 * @example
 * import { createWebSocketClient } from '@francisdesjardins/bead/websocket-client';
 *
 * const client = createWebSocketClient();
 *
 * void client.connect({ host, port, pathname: '/api' });
 */
export const createWebSocketClient = (options?: IWebSocketClientOptions): WebSocketClient => {
  // * its limits first, as its router judges them, the floor of a JWT it takes or presents among
  // them, then its message bound, then its transport's options (spec 12.2)
  const limits = limitsOf(options?.limits);

  if (takesJwtOf(options?.credentials) || presentsJwtOf(options?.credential)) {
    assertLimitsHoldJwt(limits);
  }

  const maximumMessageBytes = assertMessageBytes('maximumMessageBytes', {
    minimum: limits.maximumEnvelopeBytes,
    value: options?.transport?.maximumMessageBytes ?? limits.maximumEnvelopeBytes,
  });

  return createClient(
    {
      router: options?.router,
      services: options?.services,
      transport: createWebSocketTransportClient({ ...options?.transport, maximumMessageBytes }),
    },
    {
      credential: options?.credential,
      credentials: options?.credentials,
      devtools: options?.devtools,
      limits,
      metricsRegistry: options?.metricsRegistry,
    }
  );
};
