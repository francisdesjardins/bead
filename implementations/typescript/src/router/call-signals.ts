// ── Call signals ──────────────────────────────────────────────────────────────

// dependencies

import { noop } from '../runtime/noop';

// interfaces

/**
 * The signals of the calls made and not ended, which a router's core and its facade share: what came
 * first ends a call, its signal, its connection's close or its router's dispose (spec 9.1).
 */
export interface ICallSignals {
  /**
   * A connection closed, or every one: each call under way on it whose signal had ended by then ends
   * by that signal, and any other by the close.
   */
  closed(connectionHandle?: string): void;
  /** The dispose's mark: a call whose signal had not ended by then fails as the dispose fails it. */
  disposed(): void;
  /** Follows the signal of a call made now, and gives what its turn, which asks once, goes by. */
  follow(signal: AbortSignal | undefined): () => AbortSignal | undefined;
  /**
   * Runs `ended` once as the signal of a call under way ends, unless its connection's close or the
   * dispose came first; gives what lets go of the signal, asked as the call ends.
   */
  heed(signal: AbortSignal, options: { connectionHandle: string; ended: () => void }): () => void;
}

/** What hears the signal of each call under way on one connection, and what lets go of it. */
type HeededCalls = Map<() => void, { release: () => void; signal: AbortSignal }>;

// definition

/** No call is made. */
export const createCallSignals = (): ICallSignals => {
  // the calls whose turn has not come, and whether the dispose came before their signal's end
  const waiting = new Set<{ isOutlived: boolean; readonly signal: AbortSignal }>();
  // what hears the signal of each call under way, by connection, so a close reads its own calls alone
  const heeded = new Map<string, HeededCalls>();
  let isDisposed = false;

  const closed = (only?: string): void => {
    for (const calls of only === undefined ? heeded.values() : [heeded.get(only)]) {
      for (const [onAbort, { release, signal }] of calls ?? []) {
        // ! aborted already, its listener still to run: another of its listeners made this close, or
        // this dispose
        if (signal.aborted) {
          onAbort();
        } else {
          release();
        }
      }
    }
  };

  return {
    closed,
    disposed: () => {
      isDisposed = true;

      for (const call of waiting) {
        call.isOutlived ||= !call.signal.aborted;
      }

      closed();
    },
    follow: (signal) => {
      if (signal === undefined) {
        return () => {
          return undefined;
        };
      }

      const call = { isOutlived: false, signal };

      waiting.add(call);

      // ! no listener on a caller's signal until the call's turn
      return () => {
        waiting.delete(call);

        return call.isOutlived ? undefined : signal;
      };
    },
    heed: (signal, { connectionHandle, ended }) => {
      // made between the dispose's mark and its job, which ends it
      if (isDisposed) {
        return noop;
      }

      const calls: HeededCalls = heeded.get(connectionHandle) ?? new Map();
      const release = (): void => {
        if (calls.delete(onAbort) && calls.size === 0) {
          heeded.delete(connectionHandle);
        }

        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        release();
        ended();
      };

      calls.set(onAbort, { release, signal });
      heeded.set(connectionHandle, calls);
      signal.addEventListener('abort', onAbort, { once: true });

      return release;
    },
  };
};
