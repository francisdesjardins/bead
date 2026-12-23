import { expect, test } from '@playwright/test';
import { tickStepOf, ticksOf } from '../scale';

// definition

test.describe('tickStepOf and ticksOf', () => {
  test('mark a span with round steps of 1, 2 or 5 times a power of ten milliseconds', () => {
    expect(tickStepOf({ from: 0, to: 1_900 })).toBe(500);
    expect(tickStepOf({ from: 0, to: 70 })).toBe(10);
    expect(ticksOf({ from: 10, to: 1_910 })).toEqual([0, 500, 1_000, 1_500]);
  });
});
