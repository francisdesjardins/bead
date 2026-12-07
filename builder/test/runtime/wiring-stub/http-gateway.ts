// ── The gateway, stood in for ─────────────────────────────────────────────────

// A gateway that holds its port while it listens; its dispose is recorded, and frees it.

// dependencies

import { disposeOf, type ILabelled, type IListener, listenerOf } from './record.ts';

// definition

export const createHTTPGateway = (
  options: ILabelled
): {
  readonly start: IListener['start'];
  readonly [Symbol.asyncDispose]: () => Promise<void>;
} => {
  const listener = listenerOf();
  const recorded = disposeOf(options.label ?? 'gateway');

  return {
    start: listener.start,
    [Symbol.asyncDispose]: async () => {
      try {
        await recorded();
      } finally {
        await listener.stop();
      }
    },
  };
};
