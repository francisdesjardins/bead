// ── The sign-up's definers ───────────────────────────────────────────────────

// dependencies

import type { IDemoDependencies } from '../dependencies';
import { signUpResolvers } from '../generated/demo/v1/sign_up_bead';

// definition

/** A definer per procedure of the sign-up, over the demo's dependencies. */
export const resolver = signUpResolvers<IDemoDependencies>();
