// ── The identity provider's resolvers ────────────────────────────────────────

// dependencies

import type { IServiceOutbound, ServiceResolvers } from '../../src/service/service';
import type { IIdentityDependencies } from '../dependencies';
import type { IdentityProcedures } from '../procedures';
import { token } from './identity/token';

// definition

/** The resolvers of the identity provider, a file a procedure. */
export const identityResolversOf = (
  dependencies: IIdentityDependencies,
  identity: IServiceOutbound<typeof IdentityProcedures>
): ServiceResolvers<typeof IdentityProcedures> => {
  return {
    token: token(dependencies, identity),
  };
};
