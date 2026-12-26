// ── metrics ──────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { DemoProcedures } from '../../procedures';

// definition

/**
 * Answers what the registry holds, as a scrape reads it: a server in a worker, which no scraper
 * reaches, answers it as Node's does.
 */
export const metrics = definersOf<IDemoDependencies>()(DemoProcedures).metrics(
  ({ metricsRegistry }) => {
    return (_request, response) => {
      return response(metricsRegistry.exposition().text);
    };
  }
);
