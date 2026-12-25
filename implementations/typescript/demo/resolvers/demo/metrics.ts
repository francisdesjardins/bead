// ── metrics ──────────────────────────────────────────────────────────────────

// dependencies

import { resolver } from '../demo.resolver';

// definition

/**
 * Answers what the registry holds, as a scrape reads it: a server in a worker, which no scraper
 * reaches, answers it as Node's does.
 */
export const metrics = resolver.metrics(({ metricsRegistry }) => {
  return (_request, response) => {
    return response(metricsRegistry.exposition().text);
  };
});
