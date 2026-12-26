// ── whoami ───────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { DemoProcedures } from '../../procedures';

// definition

export const whoami = definersOf<IDemoDependencies>()(DemoProcedures).whoami(() => {
  return ({ session }, response) => {
    return response(JSON.stringify({ claims: session?.data, end: session?.end }));
  };
});
