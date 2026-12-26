// ── The sign-up's resolvers ──────────────────────────────────────────────────

// dependencies

import type { IDemoDependencies } from '../dependencies';
import type { SignUpOutbound, SignUpResolvers } from '../generated/demo/v1/sign_up_bead';
import { signUp } from './sign-up/sign-up';

// definition

/** The resolvers of the sign-up, a file a procedure. */
export const signUpResolversOf = (
  dependencies: IDemoDependencies,
  outbound: SignUpOutbound
): SignUpResolvers => {
  return {
    signUp: signUp(dependencies, outbound),
  };
};
