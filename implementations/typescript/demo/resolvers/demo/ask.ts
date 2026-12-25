// ── ask ──────────────────────────────────────────────────────────────────────

// dependencies

import { resolver } from '../demo.resolver';

// definition

/** Asks its caller back, by a command, before it answers. */
export const ask = resolver.ask((_dependencies, { to }) => {
  return async ({ connectionHandle }, response) => {
    const time = await to(connectionHandle).command.clock('What time is it where you are?', {
      timeout: 10_000,
    });

    return response(time);
  };
});
