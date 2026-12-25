import { expect, test } from '@playwright/test';
import { GenericError, ProgrammerError } from '../../../shared/errors';
import { outcomeOf } from '../../../../router/shared/__tests__/acting';
import { createReadyStateMethods } from '../../../shared/lifecycle';
import type { IReadyStateMethods } from '../../../shared/types';
import { createTransportServerLife } from '../transport-server-life';

// helpers

/** A life and the end whose ready state it moves. */
const createLife = () => {
  const end: IReadyStateMethods = createReadyStateMethods(() => {
    return end;
  });

  return { end, life: createTransportServerLife(end) };
};

/** Resolves once `signal` aborts. */
const abortOf = (signal: AbortSignal): Promise<void> => {
  return new Promise((resolve) => {
    signal.addEventListener(
      'abort',
      () => {
        resolve();
      },
      { once: true }
    );
  });
};

// definition

test.describe('createTransportServerLife', () => {
  // decision 0003
  test('ends a start its stop or its dispose meets, and settles once it let go of what that start bound', async () => {
    for (const how of ['stop', 'dispose'] as const) {
      const { end, life } = createLife();
      const steps: string[] = [];
      // * its body binds all the same, as a bind begun does, and ends by its signal alone
      const starting = life
        .start(async (signal) => {
          await abortOf(signal);
          steps.push('its body ended');

          return 'bound';
        })
        .catch((reason: unknown) => {
          steps.push('its start failed');

          return { isClosed: end.isClosed(), reason };
        });
      const stopping = (): Promise<void> => {
        steps.push('its stop ran');

        return Promise.resolve();
      };

      expect(end.isConnecting(), how).toBe(true);

      const ended = life[how](stopping).then(() => {
        steps.push('its stop settled');
      });

      expect(end.isClosing(), how).toBe(true);
      expect(life.stop(stopping), `${how}, shared`).toBe(life.stop(stopping));
      expect(await outcomeOf(ended), how).toBe('settled');

      const { isClosed, reason } = (await starting) as { isClosed: boolean; reason: unknown };

      expect(steps, how).toEqual([
        'its body ended',
        'its stop ran',
        'its stop settled',
        'its start failed',
      ]);
      expect(isClosed, how).toBe(true);
      expect(reason, how).toBeInstanceOf(GenericError);
      expect((reason as Error).message, how).toBe('the transport server stopped as it started');

      const again = life.start(() => {
        return Promise.resolve('bound');
      });

      if (how === 'stop') {
        expect(await again).toBe('bound');
        expect(end.isOpen()).toBe(true);
      } else {
        await expect(again).rejects.toThrow(
          new ProgrammerError('the transport server is disposed')
        );
        expect(end.isClosed()).toBe(true);
      }
    }
  });

  // decision 0003
  test('reports a stop failure from dispose and shares that failure', async () => {
    const { end, life } = createLife();

    await life.start(() => {
      return Promise.resolve('bound');
    });

    const failing = (): Promise<void> => {
      return Promise.reject(new Error('stop failed'));
    };
    const first = life.dispose(failing);
    const again = life.dispose(failing);

    expect(await Promise.all([first, again].map(outcomeOf))).toEqual([
      'stop failed',
      'stop failed',
    ]);
    // * once it settled too
    expect(await outcomeOf(life.dispose(failing))).toBe('stop failed');
    expect(end.isClosed()).toBe(true);
  });

  // decision 0003
  test('runs its stop over a start that failed as its stop met it', async () => {
    const { end, life } = createLife();
    let stops = 0;
    const starting = life.start(async (signal) => {
      await abortOf(signal);

      throw new Error('its bind failed');
    });
    const failed = expect(starting).rejects.toThrow(
      new GenericError('the transport server stopped as it started')
    );

    expect(
      await outcomeOf(
        life.stop(() => {
          stops += 1;

          return Promise.resolve();
        })
      )
    ).toBe('settled');
    await failed;

    expect([stops, end.isClosed()]).toEqual([1, true]);
  });
});
