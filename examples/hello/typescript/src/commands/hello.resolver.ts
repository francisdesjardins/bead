// ── Hello's definers ─────────────────────────────────────────────────────────

// dependencies

import { helloDefiners } from '../../generated/hello/v1/hello_bead.ts';
import type { ICommandDependencies } from '../dependencies.ts';

// definition

/** A definer per procedure of Hello, over what its commands are given. */
export const resolver = helloDefiners<ICommandDependencies>();
