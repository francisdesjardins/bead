import { expect, test } from '@playwright/test';
import { type IClock, PLATFORM_CLOCK, type TimeoutId } from '../clock';
import { createPromise } from '../create-promise';
import { noop } from '../noop';
import {
  CancelError,
  ConnectError,
  GenericError,
  ProgrammerError,
  TimeoutError,
} from '../../transport/errors';
import { DURATIONS, givenOf, isExcused, outcomeOf, placeHolding, refusalOf } from './durations';
import { createTestClock, delaysOn } from '../../transport/__tests__/fixtures';

// the platform's clock, each timer it arms counted until it fires or is cleared, so a test reads
// createPromise's own timers and none another test of its worker left armed
const recordingClock = (): IClock & { readonly armed: Set<TimeoutId>; set: number } => {
  const armed = new Set<TimeoutId>();
  const clock = {
    Date: PLATFORM_CLOCK.Date,
    performance: PLATFORM_CLOCK.performance,
    armed,
    set: 0,
    clearInterval: (timer: TimeoutId | undefined) => {
      PLATFORM_CLOCK.clearInterval(timer);
    },
    clearTimeout: (timer: TimeoutId | undefined) => {
      if (timer !== undefined) {
        armed.delete(timer);
      }
      PLATFORM_CLOCK.clearTimeout(timer);
    },
    setInterval: (callback: () => void, delay: number) => {
      return PLATFORM_CLOCK.setInterval(callback, delay);
    },
    setTimeout: (callback: () => void, delay: number) => {
      const timer: TimeoutId = PLATFORM_CLOCK.setTimeout(() => {
        armed.delete(timer);
        callback();
      }, delay);

      armed.add(timer);
      clock.set += 1;

      return timer;
    },
  };

  return clock;
};

test.describe('createPromise', () => {
  test('resolves like a plain promise without options', async () => {
    await expect(
      createPromise<number>((resolve) => {
        resolve(42);
      })
    ).resolves.toBe(42);
  });

  test('turns a synchronous throw into a rejection', async () => {
    await expect(
      createPromise(() => {
        throw new ConnectError('boom');
      })
    ).rejects.toBeInstanceOf(ConnectError);
  });

  test('wraps a thrown non-Error in a GenericError that keeps it as cause', async () => {
    const pending = createPromise(() => {
      // oxlint-disable-next-line typescript/only-throw-error -- a non-Error throw is the case under test
      throw 'boom';
    });

    await expect(pending).rejects.toBeInstanceOf(GenericError);
    await expect(pending).rejects.toHaveProperty('cause', 'boom');
  });

  test('waits for the delay on its clock before running the executor', async () => {
    const clock = createTestClock();
    let ran = false;
    const pending = createPromise(
      (resolve) => {
        ran = true;
        resolve();
      },
      { clock, delay: 60 }
    );

    clock.tick(59);

    expect(ran).toBe(false);

    clock.tick(1);
    await pending;

    expect(ran).toBe(true);
  });

  test('counts the delay in the timeout', async () => {
    const clock = createTestClock();
    const pending = createPromise(
      () => {
        /* never settles */
      },
      { clock, delay: 20, timeout: 30 }
    );

    expect(
      clock.armed.map(({ delay }) => {
        return delay;
      })
    ).toEqual([50, 20]);

    clock.tick(50);

    await expect(pending).rejects.toBeInstanceOf(TimeoutError);
    await expect(pending).rejects.toHaveProperty('timeout', 50);
  });

  test('refuses a delay or a timeout past the longest a timer waits, or the two together, never running the executor', async () => {
    const clock = createTestClock();
    let ran = false;
    const run = () => {
      ran = true;
    };

    for (const [options, refusal] of [
      [
        { delay: 2 ** 31 },
        'a delay is 0 for at once, or a number of milliseconds from 1 to 2147483647, not 2147483648',
      ],
      [
        { timeout: 2 ** 31 },
        'a timeout is a number of milliseconds from 1 to 2147483647, or Infinity for never, not 2147483648',
      ],
      [
        { delay: 2 ** 30, timeout: 2 ** 30 },
        'a timer waits 2147483647 milliseconds at most, a timeout and its delay together, not 2147483648',
      ],
    ] as const) {
      await expect(createPromise(run, { clock, ...options })).rejects.toThrow(
        new ProgrammerError(refusal)
      );
    }

    expect([ran, clock.armed]).toEqual([false, []]);

    // the longest a timer waits, and never, are taken
    void createPromise(run, { clock, timeout: 2 ** 31 - 1 });
    void createPromise(run, { clock, timeout: Infinity });

    expect(ran).toBe(true);
  });

  test('holds a delay as 0 at once or a duration, and a timeout as a duration or never, rounded, never running the executor for one refused', async () => {
    // each over every input of the durations file, as a place that holds its durations so
    for (const [name, policy] of [
      ['delay', { kind: 'delay', never: 'refused' }],
      ['timeout', { kind: 'timeout', never: 'taken' }],
    ] as const) {
      const place = placeHolding(policy);

      for (const input of DURATIONS.inputs) {
        if (isExcused(place, { input })) {
          continue;
        }

        const given = givenOf(input);
        const { held, outcome } = outcomeOf(place, input);
        const clock = createTestClock();
        let ran = false;
        const pending = createPromise(
          () => {
            ran = true;
          },
          { clock, [name]: given }
        );
        const label = `${name} ${input.name}`;

        if (outcome === 'refused') {
          await expect(pending, label).rejects.toThrow(
            new ProgrammerError(refusalOf(policy, { given, phrase: `a ${name}` }))
          );
          expect([ran, clock.armed], label).toEqual([false, []]);
        } else {
          // a delay held waits before it runs the executor; a timeout held, at once and never run
          // it at once
          expect([ran, delaysOn(clock)], label).toEqual(
            outcome === 'held' ? [name === 'timeout', [held]] : [true, []]
          );
        }
      }
    }

    // nor for a timer its clock refuses
    const reason = new Error('the clock arms no timer');

    for (const given of [{ delay: 10 }, { timeout: 10 }, { delay: 10, timeout: 10 }]) {
      const clock = createTestClock();
      let ran = false;

      clock.setTimeout = () => {
        throw reason;
      };

      const pending = createPromise(
        () => {
          ran = true;
        },
        { clock, ...given }
      );

      await expect(pending, JSON.stringify(given)).rejects.toMatchObject({
        cause: reason,
        message: reason.message,
        name: 'ProgrammerError',
      });
      expect(ran, JSON.stringify(given)).toBe(false);
    }
  });

  test('rejects with a TimeoutError that names its timeout', async () => {
    const pending = createPromise(
      () => {
        /* never settles */
      },
      { timeout: 30 }
    );

    await expect(pending).rejects.toBeInstanceOf(TimeoutError);
    await expect(pending).rejects.toHaveProperty('timeout', 30);

    // its signal aborted first, a timeout met before the promise heard of it comes second
    const clock = createTestClock();
    const controller = new AbortController();

    controller.signal.addEventListener('abort', () => {
      clock.tick(30);
    });

    const cancelled = createPromise(noop, { clock, signal: controller.signal, timeout: 30 });

    controller.abort('why');
    await expect(cancelled).rejects.toBeInstanceOf(CancelError);
    await expect(cancelled).rejects.toHaveProperty('cause', 'why');
  });

  test('never times out without a timeout', async () => {
    await expect(
      createPromise((resolve) => {
        setTimeout(resolve, 20);
      })
    ).resolves.toBeUndefined();
  });

  test('rejects with a CancelError, without running the executor, for a signal already aborted', async () => {
    let ran = false;
    const pending = createPromise(
      () => {
        ran = true;
      },
      { signal: AbortSignal.abort('why') }
    );

    await expect(pending).rejects.toBeInstanceOf(CancelError);
    await expect(pending).rejects.toHaveProperty('cause', 'why');
    expect(ran).toBe(false);
  });

  test('rejects with a CancelError when the signal aborts, even during the delay', async () => {
    const controller = new AbortController();
    let ran = false;
    const pending = createPromise(
      () => {
        ran = true;
      },
      { delay: 60_000, signal: controller.signal }
    );

    controller.abort('why');

    await expect(pending).rejects.toHaveProperty('cause', 'why');
    expect(ran).toBe(false);
  });

  test('clears both timers when a delayed promise settles', async () => {
    const clock = recordingClock();

    await createPromise(
      (resolve) => {
        resolve();
      },
      { delay: 10, timeout: 60_000, clock }
    );

    expect(clock.set).toBe(2);
    expect(clock.armed.size).toBe(0);
  });

  test('clears its timeout when the promise resolves first', async () => {
    const clock = recordingClock();

    await createPromise(
      (resolve) => {
        resolve();
      },
      { timeout: 60_000, clock }
    );

    expect(clock.set).toBe(1);
    expect(clock.armed.size).toBe(0);
  });

  test('clears its timeout when the promise rejects first', async () => {
    const clock = recordingClock();

    await expect(
      createPromise(
        (_, reject) => {
          reject(new ConnectError('refused'));
        },
        { timeout: 60_000, clock }
      )
    ).rejects.toBeInstanceOf(ConnectError);

    expect(clock.set).toBe(1);
    expect(clock.armed.size).toBe(0);
  });
});
