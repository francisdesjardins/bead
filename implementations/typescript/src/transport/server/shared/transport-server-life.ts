// ── Transport server life ─────────────────────────────────────────────────────

// The guards around a transport server's start, its stop and its dispose (decision 0003): a stop or
// a dispose that comes as it starts ends that start.

// dependencies

import { GenericError, ProgrammerError } from '../../shared/errors';
import { noop } from '../../shared/noop';
import {
  getReadyStateName,
  setReadyStateClosed,
  setReadyStateClosing,
  setReadyStateConnecting,
  setReadyStateOpen,
} from '../../shared/ready-state';
import type { IReadyStateMethods } from '../../shared/types';

// interfaces

/** What a life calls its object in what it refuses and fails with. */
export interface ITransportServerLifeWords {
  /** Its object: `the transport server` by default. */
  name?: string;
  /** What a start its state refuses is told: that its object is already in that state by default. */
  secondStart?: string;
}

/**
 * A transport server's life, or a gateway's: it moves its end's ready state, around the bodies it is
 * handed.
 */
export interface ITransportServerLife {
  /** {@link ITransportServerLife.stop}, then final; a later dispose settles with the first. */
  dispose(stopping: () => Promise<void>): Promise<void>;
  isDisposed(): boolean;
  /**
   * Runs `starting`, whose signal aborts with the caller's own, or once a stop met it. Rejects with
   * a {@link ProgrammerError} once disposed, or unless UNINITIALIZED or CLOSED, its state kept; with
   * a {@link GenericError} once the stop that met it settled.
   */
  start<T>(
    starting: (signal: AbortSignal) => Promise<T>,
    options?: { signal?: AbortSignal | undefined }
  ): Promise<T>;
  /**
   * Runs `stopping`, once the body of a start it met ended, whether that body bound or failed, and
   * ends CLOSED. Settles at once when never started or closed, and shares a stop in progress.
   */
  stop(stopping: () => Promise<void>): Promise<void>;
}

/** A start under way: what ends its body, and what settles once that body did. */
interface IBegun {
  ending: AbortController;
  settled: PromiseWithResolvers<void>;
}

// definition

/** The life of the transport server, or the gateway, whose ready state is `end`'s. */
export const createTransportServerLife = (
  end: IReadyStateMethods,
  { name = 'the transport server', secondStart }: ITransportServerLifeWords = {}
): ITransportServerLife => {
  let begun: IBegun | undefined;
  let stopped: Promise<void> | undefined;
  // ! its dispose, final: a start since is its application's misuse; later disposes share it
  let disposed: Promise<void> | undefined;

  const life: ITransportServerLife = {
    dispose: (stopping) => {
      disposed ??= life.stop(stopping);

      return disposed;
    },
    isDisposed: () => {
      return disposed !== undefined;
    },
    start: async (starting, options) => {
      // ! disposed: final, refused before anything moves (decision 0003)
      if (disposed !== undefined) {
        throw new ProgrammerError(`${name} is disposed`);
      }

      if (!end.isUninitialized() && !end.isClosed()) {
        throw new ProgrammerError(secondStart ?? `${name} is already ${getReadyStateName(end)}`);
      }

      const ending = new AbortController();
      const settled = Promise.withResolvers<void>();
      const { signal } = options ?? {};

      begun = { ending, settled };
      setReadyStateConnecting(end);

      try {
        const started = await starting(
          signal === undefined ? ending.signal : AbortSignal.any([signal, ending.signal])
        );

        if (end.isConnecting()) {
          setReadyStateOpen(end);

          return started;
        }
      } catch (reason) {
        if (end.isConnecting()) {
          setReadyStateClosed(end);

          throw reason;
        }
      } finally {
        // ! before the stop that met it is awaited: that stop waits for this
        settled.resolve();
      }

      // its failure is its own callers' to hear
      await stopped?.catch(noop);

      throw new GenericError(`${name} stopped as it started`);
    },
    stop: (stopping) => {
      if (end.isUninitialized() || end.isClosed()) {
        return Promise.resolve();
      }

      if (stopped !== undefined) {
        return stopped;
      }

      const met = end.isConnecting() ? begun : undefined;

      setReadyStateClosing(end);

      // entered from a settled promise, so a throw becomes a rejection and a stop called again from
      // a `close` listener shares this one
      stopped = Promise.resolve()
        .then(async () => {
          met?.ending.abort();
          await met?.settled.promise;
          await stopping();
        })
        .finally(() => {
          setReadyStateClosed(end);
          stopped = undefined;
        });

      return stopped;
    },
  };

  return life;
};
