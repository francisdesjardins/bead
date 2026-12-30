// ── Debugging point ──────────────────────────────────────────────────────────

// A debugging point (debugging 14; decision 0065): a WebSocket server an application starts, which
// shows a tool what its sources tell. Nothing of Bead's imports it: an application that has no point
// has none of it.

// dependencies

import { PLATFORM_CLOCK } from '../runtime/clock';
import { createWebSocketServer, type WebSocketServer } from '../websocket/websocket-server';
import type { IDebugSources, IDebugSourcesInternal } from './debug-sources';
import { createDebuggingService } from './debugging-service';
import { debuggingCredentialsOf } from './debugging-token';

export {
  clientDebugSourceOf,
  createDebugSources,
  type IDebugSource,
  type IDebugSourceOptions,
  type IDebugSources,
  participantDebugSourceOf,
  serverDebugSourceOf,
} from './debug-sources';

// interfaces

/** What a debugging point is given beside its sources. */
export interface IDebuggingPointOptions {
  /**
   * The origins whose pages may open it beside {@link DEVTOOLS_EXTENSION_ORIGIN}: an extension
   * loaded unpacked has another.
   */
  origins?: readonly string[] | undefined;
  /**
   * What a tool presents to read it: 32 visible ASCII characters at least, of an access token's
   * grammar (spec 13.13). Whoever holds it reads what the sources tell; the point writes it nowhere.
   */
  token: string;
}

// constants

/** The origin of Bead's DevTools extension, as its store serves it. */
export const DEVTOOLS_EXTENSION_ORIGIN = 'chrome-extension://pdlhlgpjgmcckfahnhmankffnpjkgplc';

// definition

/**
 * A debugging point over `sources`, started as any server is, by its transport's `start`, at the
 * address its application gives: the loopback when it gives none. A {@link ProgrammerError} for a
 * token too short or off its grammar.
 *
 * @example
 * import {
 *   createDebuggingPoint,
 *   createDebugSources,
 *   serverDebugSourceOf,
 * } from '@francisdesjardins/bead/debugging-point';
 *
 * const sources = createDebugSources();
 *
 * sources.register(serverDebugSourceOf(server, { name: 'greeter' }));
 *
 * const point = createDebuggingPoint(sources, { token });
 *
 * await point.transport.start({ port });
 */
export const createDebuggingPoint = (
  sources: IDebugSources,
  { origins = [], token }: IDebuggingPointOptions
): WebSocketServer => {
  const server = createWebSocketServer({
    credentials: debuggingCredentialsOf(token, PLATFORM_CLOCK),
    transport: { origins: [DEVTOOLS_EXTENSION_ORIGIN, ...origins] },
  });
  const service = createDebuggingService(sources as IDebugSourcesInternal, server.transport.clock);

  service.server.offer(server);
  server.transport.on('close', (_, connectionHandle) => {
    service.closed(connectionHandle);
  });

  return server;
};
