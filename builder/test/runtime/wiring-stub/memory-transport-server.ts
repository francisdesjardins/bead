// ── The in-memory transport server, stood in for ──────────────────────────────

// A transport that listens on no port: its start and its stop settle at once.

// definition

export const createMemoryTransportServer = (): {
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
} => {
  return {
    start: () => {
      // nothing to listen on
      return Promise.resolve();
    },
    stop: () => {
      // nothing to let go
      return Promise.resolve();
    },
  };
};
