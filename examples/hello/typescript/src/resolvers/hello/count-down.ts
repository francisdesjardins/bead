// ── countDown ────────────────────────────────────────────────────────────────

// dependencies

import { resolver } from '../hello.resolver.ts';

// definition

/**
 * Answers the ticks it will notify, then notifies them to its caller's connection alone. A count
 * past 10 never comes here: its request's rule refuses it first.
 */
export const countDown = resolver.countDown((_dependencies, { to }) => {
  return async ({ connectionHandle, payload }, response) => {
    const caller = to(connectionHandle);

    await response({ ticks: payload.from + 1 });

    for (let remaining = payload.from; remaining >= 0; remaining -= 1) {
      await caller.notify.countDown({ remaining });
    }
  };
});
