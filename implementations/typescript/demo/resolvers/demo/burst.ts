// ── burst ────────────────────────────────────────────────────────────────────

// dependencies

import { BURST_CHANGES } from '../../procedures';
import { resolver } from '../demo.resolver';

// definition

/**
 * Makes its changes one after the other, before any is awaited, as a burst of a real system comes.
 */
export const burst = resolver.burst(({ counter }) => {
  return async (_request, response) => {
    await Promise.all(
      Array.from({ length: BURST_CHANGES }, () => {
        return counter.increment();
      })
    );

    return response(counter.read());
  };
});
