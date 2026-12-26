// ── ask ──────────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { DemoProcedures } from '../../procedures';

// definition

/** Asks its caller back, by a command, before it answers. */
export const ask = definersOf<IDemoDependencies>()(DemoProcedures).ask((_dependencies, { to }) => {
  return async ({ connectionHandle }, response) => {
    const time = await to(connectionHandle).command.clock('What time is it where you are?', {
      timeout: 10_000,
    });

    return response(time);
  };
});
