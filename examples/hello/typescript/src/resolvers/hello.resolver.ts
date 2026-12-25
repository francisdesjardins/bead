// ── Hello's definers ─────────────────────────────────────────────────────────

// dependencies

import { helloResolvers } from '../../generated/hello/v1/hello_bead.ts';
import type { IDependencies } from '../dependencies.ts';

// definition

/** A definer per procedure of Hello, over the application's dependencies. */
export const resolver = helloResolvers<IDependencies>();
