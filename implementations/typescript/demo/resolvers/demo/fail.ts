// ── fail ─────────────────────────────────────────────────────────────────────

// dependencies

import { DemoFailures } from '../../procedures';
import { resolver } from '../demo.resolver';

// definition

export const fail = resolver.fail(() => {
  return (_request, response) => {
    return response(null, DemoFailures.of('ON_PURPOSE', 'this procedure fails, on purpose'));
  };
});
