// ── upload ───────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { DemoProcedures } from '../../procedures';

// helpers

const digestOf = async (bytes: Uint8Array): Promise<string> => {
  // what the router puts together stands on an ArrayBuffer of its own
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  );

  return [...digest]
    .map((byte) => {
      return byte.toString(16).padStart(2, '0');
    })
    .join('');
};

// definition

/**
 * Answers the digest of what it received. A session that cannot write is refused at the opening:
 * over WebSocket, its bulk never crosses.
 */
export const upload = definersOf<IDemoDependencies>()(DemoProcedures).upload(() => {
  return async ({ payload }, response) => {
    return response(await digestOf(payload));
  };
});
