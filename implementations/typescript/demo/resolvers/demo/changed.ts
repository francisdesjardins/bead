// ── changed ──────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { DemoProcedures } from '../../procedures';

// definition

/** Subscribes to a signal, which carries nothing: its subscriber reads what changed. */
export const changed = definersOf<IDemoDependencies>()(DemoProcedures).changed(() => {
  return (_request, response) => {
    response.registerNotification();

    return response('');
  };
});
