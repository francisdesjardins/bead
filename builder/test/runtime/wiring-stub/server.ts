// ── The server, stood in for ──────────────────────────────────────────────────

// A server whose dispose is recorded, then stops each transport joined, its ports freed among them.

// dependencies

import { disposeOf, serverOptions } from './record.ts';

// definition

export const createServer = (
  options: {
    readonly transport: { readonly transports: readonly { readonly stop: () => Promise<void> }[] };
  },
  given?: object
): { readonly [Symbol.asyncDispose]: () => Promise<void> } => {
  const recorded = disposeOf('server');

  serverOptions.received = given;

  return {
    [Symbol.asyncDispose]: async () => {
      try {
        await recorded();
      } finally {
        for (const transport of options.transport.transports) {
          await transport.stop();
        }
      }
    },
  };
};
