// ── increment ────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { DemoProcedures } from '../../procedures';

// definition

export const increment = definersOf<IDemoDependencies>()(DemoProcedures).increment(
  ({ counter }) => {
    return async (_request, response) => {
      await counter.increment();

      return response(counter.read());
    };
  }
);
