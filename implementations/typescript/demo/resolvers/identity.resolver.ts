// ── The identity provider's definers ─────────────────────────────────────────

// dependencies

import { resolversOf } from '../../src/service/service';
import type { IIdentityDependencies } from '../dependencies';
import { IdentityProcedures } from '../procedures';

// definition

/** A definer per procedure of the identity provider, over its dependencies. */
export const resolver = resolversOf<IIdentityDependencies>()(IdentityProcedures);
