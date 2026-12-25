// ── token ────────────────────────────────────────────────────────────────────

// dependencies

import { DemoFailures, isRole } from '../../procedures';
import { issueToken } from '../../token';
import { resolver } from '../identity.resolver';

// definition

export const token = resolver.token(({ key }) => {
  return async ({ payload }, response) => {
    return isRole(payload)
      ? response(await issueToken(payload, await key))
      : response(null, DemoFailures.of('ROLE_UNKNOWN', 'a role is reader or writer'));
  };
});
