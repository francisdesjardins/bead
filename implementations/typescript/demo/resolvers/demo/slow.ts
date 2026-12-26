// ── slow ─────────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { DemoProcedures } from '../../procedures';

// constants

/** How long it takes, unless its call is cancelled first. */
const SLOW_MILLISECONDS = 5_000;

// definition

/** Stops waiting once its call is cancelled: its answer would go nowhere. */
export const slow = definersOf<IDemoDependencies>()(DemoProcedures).slow(() => {
  return async ({ signal }, response) => {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, SLOW_MILLISECONDS);

      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve(undefined);
        },
        { once: true }
      );
    });

    return response(String(SLOW_MILLISECONDS));
  };
});
