import { expect, test } from '@playwright/test';
import { writtenOf } from '../written-of';

test.describe('writtenOf', () => {
  test('writes a refused value by its kind, never throwing', () => {
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();

    for (const [value, written] of [
      [64, '64'],
      [1e21, '1000000000000000000000'],
      [-1, '-1'],
      [1.5, '1.5'],
      [Number.NaN, 'NaN'],
      [Infinity, 'Infinity'],
      [64n, '64n'],
      ['64', '"64"'],
      [true, 'true'],
      [null, 'null'],
      [undefined, 'undefined'],
      [[64], 'an array'],
      [new Number(64), 'an object'],
      [
        {
          toJSON: () => {
            return 64;
          },
        },
        'an object',
      ],
      [{ count: 1n }, 'an object'],
      [cycle, 'an object'],
      [Object.create(null), 'an object'],
      [proxy, 'an object'],
      [
        () => {
          return 64;
        },
        'a function',
      ],
      [Symbol('64'), 'a symbol'],
    ] as const) {
      expect(writtenOf(value), written).toBe(written);
    }
  });
});
