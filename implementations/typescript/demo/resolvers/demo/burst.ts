// ── burst ────────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { BURST_CHANGES, DemoProcedures } from '../../procedures';

// definition

/**
 * Makes its changes one after the other, before any is awaited, as a burst of a real system comes.
 */
export const burst = definersOf<IDemoDependencies>()(DemoProcedures).burst(({ counter }) => {
  return async (_request, response) => {
    await Promise.all(
      Array.from({ length: BURST_CHANGES }, () => {
        return counter.increment();
      })
    );

    return response(counter.read());
  };
});
