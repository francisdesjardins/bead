// ── Debug watches ─────────────────────────────────────────────────────────────

// What a debugging point holds for the tools that read it (debugging 14.9, 14.10; decision 0065):
// one watch a connection, bounded, which listens to the sources from its first pull until no pull
// comes. It knows no server and no token.

// dependencies

import type { IClock, TimeoutId } from '../runtime/clock';
import { type DebugRecord, debugRecordOf } from './debug-records';
import type { IDebugSourcesInternal } from './debug-sources';

// interfaces

/** What a pull gives. */
export interface IPulled {
  /** The records let go since the pull before, past what a watch holds. */
  readonly dropped: number;
  readonly records: readonly DebugRecord[];
  readonly watch: number;
}

/** The watches of one debugging point, each by the connection that reads it. */
export interface IDebugWatches {
  /** Ends a connection's watch, when it has one. */
  end(connection: string): void;
  /**
   * What a connection's watch held since its last pull, the oldest first; its first pull starts the
   * watch. None when it would start one past those a point holds.
   */
  pull(connection: string): IPulled | undefined;
}

/** A watch under way. */
interface IWatch {
  dropped: number;
  held: DebugRecord[];
  lapse: TimeoutId | undefined;
  readonly number: number;
  /** What stops listening to each source, by its number. */
  readonly stops: Map<number, () => void>;
  unfollow: () => void;
}

// constants

/** The bounds of a debugging point's watches (debugging 14.9, 14.10). */
export const DEBUG_WATCH_BOUNDS = Object.freeze({
  /** How long a watch no pull reads goes on, in milliseconds, waited in two halves. */
  LAPSE: 10_000,
  HELD_RECORDS: 5_000,
  PULLED_RECORDS: 1_000,
  WATCHES: 4,
} as const);

// helpers

const hold = (watch: IWatch, record: () => DebugRecord): void => {
  if (watch.held.length >= DEBUG_WATCH_BOUNDS.HELD_RECORDS) {
    watch.dropped += 1;
    return;
  }

  // ! this runs in the router's turn: a record that cannot be made, for an error whose message
  // throws, is counted and never thrown into the call it tells
  try {
    watch.held.push(record());
  } catch {
    watch.dropped += 1;
  }
};

// definition

/** The watches of `sources`, their lapse on `clock`. */
export const createDebugWatches = (
  sources: IDebugSourcesInternal,
  clock: IClock
): IDebugWatches => {
  const watches = new Map<string, IWatch>();
  let last = 0;

  const end = (connection: string): void => {
    const watch = watches.get(connection);

    if (watch !== undefined) {
      watches.delete(connection);
      clock.clearTimeout(watch.lapse);
      watch.unfollow();
      watch.stops.forEach((stop) => {
        stop();
      });
    }
  };

  // ! in two halves: a process held at a breakpoint goes on with its timer due, before it reads the
  // pull that came meanwhile, and the second half leaves that pull its time
  const lapseOf = (connection: string, watch: IWatch): void => {
    clock.clearTimeout(watch.lapse);
    watch.lapse = clock.setTimeout(() => {
      watch.lapse = clock.setTimeout(() => {
        end(connection);
      }, DEBUG_WATCH_BOUNDS.LAPSE / 2);
    }, DEBUG_WATCH_BOUNDS.LAPSE / 2);
  };

  const start = (connection: string): IWatch => {
    last += 1;

    const watch: IWatch = {
      dropped: 0,
      held: [],
      lapse: undefined,
      number: last,
      stops: new Map(),
      unfollow: () => {},
    };

    watches.set(connection, watch);
    watch.unfollow = sources.follow({
      registered: ({ id, source }) => {
        const stop = source.watch((told) => {
          hold(watch, () => {
            return debugRecordOf(id, told);
          });
        });

        watch.stops.set(id, stop);
      },
      withdrawn: (id) => {
        watch.stops.get(id)?.();
        watch.stops.delete(id);
      },
    });

    return watch;
  };

  return Object.freeze({
    end,
    pull: (connection: string) => {
      if (!watches.has(connection) && watches.size >= DEBUG_WATCH_BOUNDS.WATCHES) {
        return undefined;
      }

      const watch = watches.get(connection) ?? start(connection);
      const { dropped } = watch;

      lapseOf(connection, watch);
      watch.dropped = 0;

      const records = watch.held.splice(0, DEBUG_WATCH_BOUNDS.PULLED_RECORDS);

      return { dropped, records, watch: watch.number };
    },
  });
};
