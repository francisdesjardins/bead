// dependencies

import {
  assertHeld,
  assertHeldDelay,
  LONGEST_TIMER,
  PLATFORM_CLOCK,
  type TimeoutId,
} from './clock';
import {
  firstEndOf,
  ProgrammerError,
  TimeoutError,
  toCancelError,
  toError,
  wrapReason,
} from '../transport/errors';
import type { ICreatePromiseOptions, PromiseExecutor } from '../transport/types';

// helpers

// a delay and a timeout as they are held: the delay 0, at once, when none, and the timeout never
const heldOf = ({
  delay = 0,
  timeout,
}: Pick<ICreatePromiseOptions, 'delay' | 'timeout'>): { delay: number; timeout: number } => {
  return {
    delay: assertHeldDelay('a delay', delay),
    timeout: timeout === undefined ? Infinity : assertHeld('a timeout', timeout),
  };
};

// definition

/**
 * A `new Promise(executor)` that can wait before it starts, give up after a while, or be cancelled.
 *
 * Its timers, on its `clock`, and its abort listener are released however the promise settles, so a
 * connect that fails fast does not keep the process alive for the rest of its timeout. Its delay is
 * held as {@link assertHeldDelay} holds one, 0 at once and the default; its timeout as
 * {@link assertHeld} does, never 0, and without end for `Infinity` and the default. One refused
 * rejects with a {@link ProgrammerError}, the executor never run; so does a timeout and its delay
 * together past {@link LONGEST_TIMER}, and a timer its clock refuses, its cause what the clock threw.
 * Its timeout that finds its signal already aborted comes second to it.
 */
export const createPromise = <T = void>(
  executor: PromiseExecutor<T>,
  options?: ICreatePromiseOptions
): Promise<T> => {
  const { clock = PLATFORM_CLOCK, signal } = options ?? {};
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  let held: { delay: number; timeout: number };

  try {
    held = heldOf(options ?? {});
  } catch (reason) {
    reject(toError(reason));

    return promise;
  }

  const { delay, timeout } = held;
  const total = timeout + delay;

  if (Number.isFinite(timeout) && total > LONGEST_TIMER) {
    reject(
      new ProgrammerError(
        `a timer waits ${String(LONGEST_TIMER)} milliseconds at most, a timeout and its delay together, not ${String(total)}`
      )
    );

    return promise;
  }

  if (signal?.aborted) {
    reject(toCancelError(signal));

    return promise;
  }

  let delayId: TimeoutId | undefined;
  let timeoutId: TimeoutId | undefined;

  const onAbort = (): void => {
    if (signal !== undefined) {
      reject(toCancelError(signal));
    }
  };

  signal?.addEventListener('abort', onAbort, { once: true });

  const execute = (): void => {
    try {
      executor(resolve, reject);
    } catch (reason) {
      reject(toError(reason));
    }
  };

  const settled = promise.finally(() => {
    clock.clearTimeout(delayId);
    clock.clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onAbort);
  });

  try {
    if (Number.isFinite(timeout)) {
      timeoutId = clock.setTimeout(() => {
        reject(firstEndOf(signal, new TimeoutError(total)));
      }, total);
    }

    if (delay > 0) {
      delayId = clock.setTimeout(execute, delay);
    }
  } catch (reason) {
    // ! a clock that arms no timer is its application's misuse (decision 0011): nothing is executed
    // without its bound
    reject(wrapReason(ProgrammerError, reason));

    return settled;
  }

  if (delay === 0) {
    execute();
  }

  return settled;
};
