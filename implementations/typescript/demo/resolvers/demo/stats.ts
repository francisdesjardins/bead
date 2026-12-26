// ── stats ────────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { DemoProcedures } from '../../procedures';

// definition

/**
 * Answers what a diagnosis reads, over the protocol itself, so a server in a worker answers it too:
 * its health, and what each layer holds.
 */
export const stats = definersOf<IDemoDependencies>()(DemoProcedures).stats(({ server }) => {
  return (_request, response) => {
    return response(JSON.stringify({ gauges: server.gauges(), health: server.health() }));
  };
});
