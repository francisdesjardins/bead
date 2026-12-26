// ── read ─────────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { DemoProcedures } from '../../procedures';

// definition

export const read = definersOf<IDemoDependencies>()(DemoProcedures).read(({ counter }) => {
  return (_request, response) => {
    return response(counter.read());
  };
});
