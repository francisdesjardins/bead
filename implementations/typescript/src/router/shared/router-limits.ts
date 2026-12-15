// ── Router limits ─────────────────────────────────────────────────────────────

// dependencies

import { assertHeldFinite } from '../../transport/shared/clock';
import { ProgrammerError } from '../../transport/shared/errors';
import { LIMIT_DEFAULTS } from './constants';
import type { IRouterLimits, RouterLimitsOptions } from './types';

// constants

// what the limits hold to together, each as the failure that says it does not
const LIMIT_RULES: readonly { holds: (limits: IRouterLimits) => boolean; rule: string }[] =
  Object.freeze([
    {
      holds: ({ chunkBytes, maximumEnvelopeBytes }) => {
        return chunkBytes <= maximumEnvelopeBytes;
      },
      rule: "a chunk's envelope is an envelope at most",
    },
    {
      holds: ({ chunkBytes, windowBytes }) => {
        return windowBytes >= 2 * chunkBytes;
      },
      rule: 'a window holds two chunks at least, so a sender waits for no credit it is owed',
    },
    {
      holds: ({ bufferedBytesBudget, maximumPayloadBytes }) => {
        return maximumPayloadBytes <= bufferedBytesBudget;
      },
      rule: 'a payload fits in the budget of the transfers received',
    },
  ]);

// each whole-number limit's floor and ceiling, in spec 12.2's order, the order they are checked in
const LIMIT_RANGES = Object.freeze({
  bufferedBytesBudget: { minimum: 1, maximum: 9007199254740991 },
  chunkBytes: { minimum: 64, maximum: 1073741823 },
  maximumAnsweringCalls: { minimum: 1, maximum: 2147483647 },
  maximumChunkRuns: { minimum: 1, maximum: 2147483647 },
  maximumDetailBytes: { minimum: 0, maximum: 16777215 },
  maximumEnvelopeBytes: { minimum: 64, maximum: 1073741823 },
  maximumPayloadBytes: { minimum: 1, maximum: 1073741823 },
  maximumTransfers: { minimum: 0, maximum: 2147483647 },
  windowBytes: { minimum: 128, maximum: 2147483647 },
});

// helpers

// a refused value as it was given: a whole number in its digits, past 2⁵³ too, never an exponent
const writtenOf = (value: unknown): string => {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(BigInt(value)) : String(value);
  }

  return typeof value === 'bigint' ? String(value) : JSON.stringify(value);
};

// definition

/**
 * A {@link ProgrammerError} for `value` outside `limit`'s whole-number range (spec 12.2), naming the
 * limit, its range and the value.
 */
export const assertInItsRange = (limit: keyof typeof LIMIT_RANGES, value: unknown): void => {
  const { minimum, maximum } = LIMIT_RANGES[limit];

  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new ProgrammerError(
      `${limit} is a whole number from ${minimum} to ${maximum}, not ${writtenOf(value)}`
    );
  }
};

/**
 * `given` over {@link LIMIT_DEFAULTS}, where it says nothing. A {@link ProgrammerError} for a limit
 * outside its whole-number range, checked in spec 12.2's order, then for limits that do not hold
 * together, then for a transfer's inactivity spec 1.4 refuses. The inactivity is held rounded.
 */
export const limitsOf = (given: RouterLimitsOptions | undefined): IRouterLimits => {
  const keys = Object.keys(LIMIT_DEFAULTS) as (keyof IRouterLimits)[];
  const limits = Object.fromEntries(
    keys.map((key) => {
      return [key, given?.[key] ?? LIMIT_DEFAULTS[key]];
    })
  ) as unknown as IRouterLimits;

  for (const limit of Object.keys(LIMIT_RANGES) as (keyof typeof LIMIT_RANGES)[]) {
    assertInItsRange(limit, limits[limit]);
  }

  for (const { holds, rule } of LIMIT_RULES) {
    if (!holds(limits)) {
      throw new ProgrammerError(`the router's limits do not hold together: ${rule}`);
    }
  }

  // never, refused: a silent transfer stalls in time, and the call id it keeps reserved goes free;
  // held, as its failures' details say it on the wire
  return Object.freeze({
    ...limits,
    transferInactivityTimeout: assertHeldFinite(
      "a transfer's inactivity",
      limits.transferInactivityTimeout
    ),
  });
};
