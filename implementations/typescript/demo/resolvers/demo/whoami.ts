// ── whoami ───────────────────────────────────────────────────────────────────

// dependencies

import { resolver } from '../demo.resolver';

// definition

export const whoami = resolver.whoami(() => {
  return ({ session }, response) => {
    return response(JSON.stringify({ claims: session?.data, end: session?.end }));
  };
});
