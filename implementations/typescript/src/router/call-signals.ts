// ── Call signals ──────────────────────────────────────────────────────────────

// interfaces

/**
 * The signals of the calls made within a telling, up to their turn: what came first of its signal
 * and of its router's dispose ends a call (spec 9.1).
 */
export interface ICallSignals {
  /** The dispose's mark: a call whose signal had not ended by then fails as the dispose fails it. */
  disposed(): void;
  /** Follows the signal of a call made now, and gives what its turn, which asks once, goes by. */
  follow(signal: AbortSignal | undefined): () => AbortSignal | undefined;
}

// definition

/** No call waits for its turn. ! It puts no listener on a caller's signal. */
export const createCallSignals = (): ICallSignals => {
  // the calls whose turn has not come, and whether the dispose came before their signal's end
  const waiting = new Set<{ isOutlived: boolean; readonly signal: AbortSignal }>();

  return {
    disposed: () => {
      for (const call of waiting) {
        call.isOutlived ||= !call.signal.aborted;
      }
    },
    follow: (signal) => {
      if (signal === undefined) {
        return () => {
          return undefined;
        };
      }

      const call = { isOutlived: false, signal };

      waiting.add(call);

      return () => {
        waiting.delete(call);

        return call.isOutlived ? undefined : signal;
      };
    },
  };
};
