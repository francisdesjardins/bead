// ── fail ─────────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { DemoFailures, DemoProcedures } from '../../procedures';

// definition

export const fail = definersOf<IDemoDependencies>()(DemoProcedures).fail(() => {
  return (_request, response) => {
    return response(null, DemoFailures.of('ON_PURPOSE', 'this procedure fails, on purpose'));
  };
});
