// ── Clock ─────────────────────────────────────────────────────────────────────

// dependencies

import { ProgrammerError, toError } from '../transport/errors';
import { writtenOf } from './written-of';

// interfaces

/**
 * What Bead takes its time from: the part of the globals it calls, in their own shape, so that the
 * platform's — `globalThis` — is one, and so is a clock never installed on the globals, as
 * `@sinonjs/fake-timers`' `createClock()` makes one. A duration runs on its timers, which keep the
 * platform's handle, `unref` included where it has one; a deadline of Bead's own is compared on
 * `performance.now()`, the monotonic reading; an instant a side reports is `Date.now()`, the wall
 * clock's.
 *
 * @example
 * const transport = createWebSocketTransportClient({ clock: createClock() });
 */
export interface IClock {
  readonly Date: { now(): number };
  readonly performance: { now(): number };
  clearInterval(timer: TimeoutId | undefined): void;
  clearTimeout(timer: TimeoutId | undefined): void;
  setInterval(callback: () => void, delay: number): TimeoutId;
  /**
   * Calls `callback` once, `delay` milliseconds later, never within this call. A clock that cannot
   * arm a timer throws, and Bead goes on without it: what the timer bounded ends, or keeps the one
   * it had, and the throw reaches the caller or the `error` event.
   */
  setTimeout(callback: () => void, delay: number): TimeoutId;
}

// types

/**
 * What a clock's timer is: the handle its `setTimeout` or `setInterval` gives — an object or a
 * number, as its platform makes it — which only it clears.
 */
export type TimeoutId = number | object;

// constants

/**
 * The longest a timer waits, in milliseconds: 2³¹ − 1, JavaScript's, past which `setTimeout` fires
 * at once. Every duration Bead is given is held as a whole number of milliseconds from 1 to it, a
 * fraction rounded to the nearest; never is `Infinity`, which arms nothing.
 */
export const LONGEST_TIMER = 2 ** 31 - 1;

/** The platform's clock: the globals themselves, the one place Bead names them. */
export const PLATFORM_CLOCK: IClock = globalThis;

/**
 * The key a test replaces a stack's platform clock by: the clock Bead's own bounds of a platform
 * run on, the globals unless replaced. No entry of the package exports it.
 *
 * @internal
 */
export const PLATFORM: unique symbol = Symbol('bead.platform');

// helpers

// whether every platform's timers hold `duration` alike once rounded: from 1 to the ceiling, a
// timer's unless its place holds a narrower one, read before rounding, so that neither 0.5 nor the
// ceiling and a half rounds into it
const isHeld = (duration: unknown, ceiling = LONGEST_TIMER): duration is number => {
  return typeof duration === 'number' && duration >= 1 && duration <= ceiling;
};

// a duration as a refusal writes it: a string quoted, so `'1000'` reads apart from 1000, a number
// as JavaScript writes it, and anything else as a count's refusal writes it
const durationWrittenOf = (duration: unknown): string => {
  if (typeof duration === 'string') {
    return JSON.stringify(duration);
  }

  return typeof duration === 'number' ? String(duration) : writtenOf(duration);
};

// a clock as a refusal names it: the platform's, or one of its own, since a test's clock tells its
// reading rather than its name
const nameOf = (clock: IClock): string => {
  return clock === PLATFORM_CLOCK ? "the platform's" : 'one of its own';
};

/**
 * The clock of a layer built on another: the one beneath it, unless it was given one. One given that
 * differs is a {@link ProgrammerError} naming both: `"a server runs on the clock of its transport,
 * one of its own, and was given another, the platform's"`. So is a layer beneath that names none,
 * which only a caller past the types can give: `"a server runs on the clock of its transport, which
 * names none"`. A layer is named in the singular, which the refusal's verbs agree with.
 */
export const clockOf = (
  { beneath, given }: { beneath: IClock | undefined; given: IClock | undefined },
  { below, layer }: { below: string; layer: string }
): IClock => {
  if (beneath === undefined) {
    throw new ProgrammerError(`${layer} runs on the clock of ${below}, which names none`);
  }

  if (given === undefined || given === beneath) {
    return beneath;
  }

  throw new ProgrammerError(
    `${layer} runs on the clock of ${below}, ${nameOf(beneath)}, and was given another, ${nameOf(given)}`
  );
};

/** Runs each of `steps`, whatever one before it threw, then throws the first of what they threw. */
export const runEach = (steps: readonly (() => void)[]): void => {
  const failures: unknown[] = [];

  for (const step of steps) {
    try {
      step();
    } catch (reason) {
      failures.push(reason);
    }
  }

  if (failures.length > 0) {
    throw failures[0];
  }
};

/** What a router lets go of as it is disposed, and the first throw of it. */
export interface ILettingGo {
  /** The first of what its steps threw, kept as it came. */
  readonly failure: Error | undefined;
  /** Runs `step`, and keeps what it throws: whether it threw nothing. */
  attempt: (step: () => void) => boolean;
  /** Takes off each listener still on its transport: one whose removal throws stays for the next. */
  unfollow: () => void;
}

/** What a router's disposes share, `removals` each taking one of its listeners off its transport. */
export const createLettingGo = (removals: readonly (() => void)[]): ILettingGo => {
  const left = new Set(removals);
  let failure: Error | undefined;

  const lettingGo: ILettingGo = {
    get failure() {
      return failure;
    },
    attempt: (step) => {
      try {
        step();

        return true;
      } catch (reason) {
        // ! kept as it comes: a dispose made before the next step reads it
        failure ??= toError(reason);

        return false;
      }
    },
    unfollow: () => {
      for (const remove of removals) {
        // ! out before it is asked: a transport that disposes of its router within a removal would
        // be asked for that one again, without end
        if (left.delete(remove) && !lettingGo.attempt(remove)) {
          left.add(remove);
        }
      }
    },
  };

  return lettingGo;
};

/**
 * `clock`, whose `clearTimeout` never throws: what it throws goes to `report`, in a turn of its own,
 * and what let the timer go carries on. A timer cleared does nothing should it still fire. One armed
 * on `clock` itself is none of its own: what clears a timer is the guard that armed it.
 */
export const guardedClock = (clock: IClock, report: (error: Error) => void): IClock => {
  const armed = new Set<TimeoutId>();

  return {
    get Date() {
      return clock.Date;
    },
    get performance() {
      return clock.performance;
    },
    clearInterval: (timer) => {
      clock.clearInterval(timer);
    },
    clearTimeout: (timer) => {
      // ! it leaves before its clock is asked: one the clock would not clear finds nothing to do as
      // it fires
      if (timer !== undefined) {
        armed.delete(timer);
      }

      try {
        clock.clearTimeout(timer);
      } catch (reason) {
        // ! never within the clear: what lets the timer go is half done, and a listener that
        // disposes of the server there would leave it a timer to record
        queueMicrotask(() => {
          report(toError(reason));
        });
      }
    },
    setInterval: (callback, delay) => {
      return clock.setInterval(callback, delay);
    },
    setTimeout: (callback, delay) => {
      const timer = clock.setTimeout(() => {
        if (armed.delete(timer)) {
          callback();
        }
      }, delay);

      armed.add(timer);

      return timer;
    },
  };
};

// the one refusal of a duration, which offers what its place takes besides — 0, a delay's, and
// `Infinity` where never is taken — and writes its ceiling
const refusalOf = (
  name: string,
  {
    ceiling,
    duration,
    offered,
  }: { ceiling: number; duration: unknown; offered: { never: boolean; zero: boolean } }
): ProgrammerError => {
  const zero = offered.zero ? '0 for at once, or ' : '';
  const never = offered.never ? ', or Infinity for never' : '';

  return new ProgrammerError(
    `${name} is ${zero}a number of milliseconds from 1 to ${String(ceiling)}${never}, not ${durationWrittenOf(duration)}`
  );
};

/**
 * `duration` held as every platform's timers hold it alike: a number of milliseconds from 1 to
 * {@link LONGEST_TIMER}, rounded to the nearest whole one, a half up — under a millisecond, Node
 * waits one and .NET none; past the ceiling, a timer fires at once — or `Infinity`, never, which
 * arms nothing. Any other — 0, a negative, `NaN`, or what is not a number at all, a limit read from
 * JSON — is a {@link ProgrammerError} naming the duration `name`. A timeout or a bound where never
 * has no meaning holds to {@link assertHeldFinite}; a delay, which takes 0, to
 * {@link assertHeldDelay}.
 */
export const assertHeld = (name: string, duration: unknown): number => {
  if (duration === Infinity) {
    return Infinity;
  }

  if (!isHeld(duration)) {
    throw refusalOf(name, {
      ceiling: LONGEST_TIMER,
      duration,
      offered: { never: true, zero: false },
    });
  }

  return Math.round(duration);
};

/** As {@link assertHeld}, where never has no meaning: `Infinity` is refused too. */
export const assertHeldFinite = (name: string, duration: unknown): number => {
  return assertHeldWithin(name, duration, { ceiling: LONGEST_TIMER });
};

/**
 * As {@link assertHeldFinite}, under a `ceiling` of its place's own below {@link LONGEST_TIMER}, a
 * whole number of milliseconds: what a protocol's field holds, as MQTT 5's Keep Alive holds 65,535
 * seconds. Its refusal writes that ceiling.
 */
export const assertHeldWithin = (
  name: string,
  duration: unknown,
  { ceiling }: { ceiling: number }
): number => {
  if (!isHeld(duration, ceiling)) {
    throw refusalOf(name, { ceiling, duration, offered: { never: false, zero: false } });
  }

  return Math.round(duration);
};

/**
 * As {@link assertHeldFinite}, for a delay: 0 is at once, held as 0, for which no timer is armed;
 * `Infinity` is refused, since a delay of never would never end.
 */
export const assertHeldDelay = (name: string, duration: unknown): number => {
  if (duration === 0) {
    return 0;
  }

  if (!isHeld(duration)) {
    throw refusalOf(name, {
      ceiling: LONGEST_TIMER,
      duration,
      offered: { never: false, zero: true },
    });
  }

  return Math.round(duration);
};
