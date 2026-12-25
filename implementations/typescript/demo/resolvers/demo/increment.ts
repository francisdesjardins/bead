// ── increment ────────────────────────────────────────────────────────────────

// dependencies

import { resolver } from '../demo.resolver';

// definition

export const increment = resolver.increment(({ counter }) => {
  return async (_request, response) => {
    await counter.increment();

    return response(counter.read());
  };
});
