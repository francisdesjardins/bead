// ── logout ───────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { DemoProcedures } from '../../procedures';

// definition

/**
 * Ends the session by its identifier before it answers, so the subscriptions it bounds end first,
 * each with a failure. The token still holds: a call that presents it again opens the session anew.
 */
export const logout = definersOf<IDemoDependencies>()(DemoProcedures).logout(({ server }) => {
  return async ({ session }, response) => {
    if (session?.identifier !== undefined) {
      await server.router.endSession(session.identifier);
    }

    return response('');
  };
});
