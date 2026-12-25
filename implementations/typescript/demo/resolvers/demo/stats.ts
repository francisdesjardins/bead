// ── stats ────────────────────────────────────────────────────────────────────

// dependencies

import { resolver } from '../demo.resolver';

// definition

/**
 * Answers what a diagnosis reads, over the protocol itself, so a server in a worker answers it too:
 * its health, and what each layer holds.
 */
export const stats = resolver.stats(({ server }) => {
  return (_request, response) => {
    return response(JSON.stringify({ gauges: server.gauges(), health: server.health() }));
  };
});
