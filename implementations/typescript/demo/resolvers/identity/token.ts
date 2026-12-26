// ── token ────────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IIdentityDependencies } from '../../dependencies';
import { DemoFailures, IdentityProcedures, isRole } from '../../procedures';
import { issueToken } from '../../token';

// definition

export const token = definersOf<IIdentityDependencies>()(IdentityProcedures).token(({ key }) => {
  return async ({ payload }, response) => {
    return isRole(payload)
      ? response(await issueToken(payload, await key))
      : response(null, DemoFailures.of('ROLE_UNKNOWN', 'a role is reader or writer'));
  };
});
