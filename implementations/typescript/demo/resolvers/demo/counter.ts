// ── counter ──────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { DemoProcedures } from '../../procedures';

// definition

/** Subscribes to the counter's values, and answers the one it has. */
export const counter = definersOf<IDemoDependencies>()(DemoProcedures).counter((dependencies) => {
  return (_request, response) => {
    response.registerNotification();

    return response(dependencies.counter.read());
  };
});
