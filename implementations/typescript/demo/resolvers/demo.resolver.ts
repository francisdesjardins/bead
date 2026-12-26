// ── The demo's definers ──────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../src/service/service';
import type { IDemoDependencies } from '../dependencies';
import { DemoProcedures } from '../procedures';

// definition

/** A definer per procedure of the demo, over its dependencies. */
export const resolver = definersOf<IDemoDependencies>()(DemoProcedures);
