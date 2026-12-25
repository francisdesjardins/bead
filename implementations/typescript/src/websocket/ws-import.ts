// ── The import of ws ──────────────────────────────────────────────────────────

// Finds `ws`'s `WebSocketServer`, for a WebSocket transport server given none: an optional peer, so
// it may be missing (decision 0047).

// dependencies

import { ProgrammerError } from '../transport/errors';
import type { IWebSocketServerConstructor } from '../transport/server-types';

// constants

/**
 * The key a test replaces the import of `ws` by, to hold it or have it fail. No entry of the package
 * exports it.
 *
 * @internal
 */
export const WS_IMPORT: unique symbol = Symbol('bead.ws-import');

// definition

/**
 * `ws`'s `WebSocketServer`, by `load` or by its own import: a {@link ProgrammerError} that names the
 * package and the option when that fails, its cause the import's error.
 */
export const importWebSocketServer = async (
  load?: () => Promise<unknown>
): Promise<IWebSocketServerConstructor> => {
  try {
    // ! a literal, awaited by itself inside this `try`: esbuild then builds where `ws` is missing,
    // and refuses the same import written any other way
    const module: unknown = load === undefined ? await import('ws') : await load();

    return (module as { WebSocketServer: IWebSocketServerConstructor }).WebSocketServer;
  } catch (reason) {
    throw new ProgrammerError(
      'a WebSocket server needs the package ws: install it, or give the option WebSocketServer',
      { cause: reason }
    );
  }
};
