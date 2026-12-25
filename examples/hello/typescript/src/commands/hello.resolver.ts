// ── Hello's definers ─────────────────────────────────────────────────────────

// dependencies

import { helloResolvers } from '../../generated/hello/v1/hello_bead.ts';
import type { ICommandDependencies } from '../dependencies.ts';

// definition

/** A definer per procedure of Hello, over what its commands are given. */
export const resolver = helloResolvers<ICommandDependencies>();
