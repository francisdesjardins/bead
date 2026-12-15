import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { ProgrammerError } from '../../../transport/shared/errors';
import { LIMIT_DEFAULTS } from '../constants';
import { createRouterCore } from '../router-core';
import { limitsOf } from '../router-limits';
import { wholeEnvelopeLimitsOf } from '../whole-envelope-limits';
import type { IRouterLimits, RouterLimitsOptions } from '../types';
import { createPort, limits } from './router-core-fixtures';

// constants

// the words before the rule a router's limits break
const HOLD = "the router's limits do not hold together:";

// definition

test.describe('createRouterCore', () => {
  test.describe('its limits', () => {
    test('take the defaults where they say nothing, and let the transfers and the detail be none', () => {
      const { port } = createPort();

      expect(() => {
        using _core = createRouterCore(port, {
          limits: { chunkBytes: undefined, maximumDetailBytes: 0, maximumTransfers: 0 },
        });
      }).not.toThrow();
    });

    test('refuse a limit that is not a whole number, or not above 0 where 0 means nothing', () => {
      const { port } = createPort();

      for (const [limits, words] of [
        [{ chunkBytes: 1_024.5 }, 'chunkBytes is a whole number from 64 to 1073741823, not 1024.5'],
        [{ windowBytes: 0 }, 'windowBytes is a whole number from 128 to 2147483647, not 0'],
        [
          { maximumPayloadBytes: Number.NaN },
          'maximumPayloadBytes is a whole number from 1 to 1073741823, not NaN',
        ],
        [
          { maximumTransfers: -1 },
          'maximumTransfers is a whole number from 0 to 2147483647, not -1',
        ],
        [
          { maximumDetailBytes: 2 ** 53 },
          'maximumDetailBytes is a whole number from 0 to 16777215, not 9007199254740992',
        ],
      ] as const) {
        expect(() => {
          return createRouterCore(port, { limits });
        }, JSON.stringify(limits)).toThrow(new ProgrammerError(words));
      }
    });

    test('refuses a maximumAnsweringCalls that is not a whole number above 0', () => {
      const { port } = createPort();

      for (const maximumAnsweringCalls of [0, -1, 1.5, Number.NaN, Infinity, 2 ** 53]) {
        expect(() => {
          return createRouterCore(port, { limits: { maximumAnsweringCalls } });
        }, String(maximumAnsweringCalls)).toThrow(
          new ProgrammerError(
            `maximumAnsweringCalls is a whole number from 1 to 2147483647, not ${String(maximumAnsweringCalls)}`
          )
        );
      }

      // a call at once holds, and the default is 64
      expect(limitsOf({ maximumAnsweringCalls: 1 }).maximumAnsweringCalls).toBe(1);
      expect(LIMIT_DEFAULTS.maximumAnsweringCalls).toBe(64);
    });

    test('refuse limits that do not hold together, each rule by its own failure', () => {
      const { port } = createPort();

      for (const [limits, words] of [
        [{ windowBytes: 0 }, 'windowBytes is a whole number from 128 to 2147483647, not 0'],
        [
          { maximumTransfers: -1 },
          'maximumTransfers is a whole number from 0 to 2147483647, not -1',
        ],
        [
          { maximumDetailBytes: -1 },
          'maximumDetailBytes is a whole number from 0 to 16777215, not -1',
        ],
        [
          { chunkBytes: 63, maximumEnvelopeBytes: 63 },
          `chunkBytes is a whole number from 64 to 1073741823, not 63`,
        ],
        [{ chunkBytes: 63 }, 'chunkBytes is a whole number from 64 to 1073741823, not 63'],
        [
          { chunkBytes: 1_024, maximumEnvelopeBytes: 1_023 },
          `${HOLD} a chunk's envelope is an envelope at most`,
        ],
        [
          { chunkBytes: 2_049, maximumEnvelopeBytes: 2_048 },
          `${HOLD} a chunk's envelope is an envelope at most`,
        ],
        [
          { windowBytes: 2 * 1_048_576 - 1 },
          `${HOLD} a window holds two chunks at least, so a sender waits for no credit it is owed`,
        ],
        [
          { bufferedBytesBudget: LIMIT_DEFAULTS.maximumPayloadBytes - 1 },
          `${HOLD} a payload fits in the budget of the transfers received`,
        ],
        [
          { maximumPayloadBytes: 268_435_457 },
          `${HOLD} a payload fits in the budget of the transfers received`,
        ],
      ] as const) {
        expect(() => {
          return createRouterCore(port, { limits });
        }, JSON.stringify(limits)).toThrow(new ProgrammerError(words));
      }

      // the edges hold, a transfer's inactivity of a millisecond among them
      expect(() => {
        using _core = createRouterCore(port, {
          limits: {
            chunkBytes: 64,
            maximumEnvelopeBytes: 64,
            maximumPayloadBytes: 268_435_456,
            transferInactivityTimeout: 2 ** 31 - 1,
            windowBytes: 128,
          },
        });
        using _withoutTransfers = createRouterCore(port, {
          limits: {
            bufferedBytesBudget: LIMIT_DEFAULTS.maximumPayloadBytes,
            chunkBytes: 64,
            maximumDetailBytes: 0,
            maximumEnvelopeBytes: 64,
            maximumTransfers: 0,
            transferInactivityTimeout: 2 ** 31 - 1,
            windowBytes: 128,
          },
        });
        using _shortest = createRouterCore(port, { limits: { transferInactivityTimeout: 1 } });
      }).not.toThrow();
    });
  });
});

test.describe('limitsOf', () => {
  test('holds the limits given over the defaults, frozen, and refuses limits that do not hold together', () => {
    const held = limitsOf(limits);

    expect(limitsOf(undefined)).toEqual(LIMIT_DEFAULTS);
    expect(held).toEqual({ ...LIMIT_DEFAULTS, ...limits });
    expect(Object.isFrozen(held)).toBe(true);
    expect(() => {
      return limitsOf({ ...limits, windowBytes: 128, chunkBytes: 128, maximumEnvelopeBytes: 128 });
    }).toThrow(/^the router's limits do not hold together: a window holds two chunks at least/);
  });
});

test('takes the edges of each rule and 0 where 0 means none', () => {
  const held = limitsOf({
    bufferedBytesBudget: LIMIT_DEFAULTS.maximumPayloadBytes,
    chunkBytes: 64,
    maximumDetailBytes: 0,
    maximumEnvelopeBytes: 64,
    maximumTransfers: 0,
    transferInactivityTimeout: 2 ** 31 - 1,
    windowBytes: 128,
  });

  expect(held).toEqual({
    ...LIMIT_DEFAULTS,
    bufferedBytesBudget: LIMIT_DEFAULTS.maximumPayloadBytes,
    chunkBytes: 64,
    maximumDetailBytes: 0,
    maximumEnvelopeBytes: 64,
    maximumTransfers: 0,
    transferInactivityTimeout: 2 ** 31 - 1,
    windowBytes: 128,
  });
  expect(limitsOf({ transferInactivityTimeout: 1 }).transferInactivityTimeout).toBe(1);
});

// spec 12.2, 15.11
test('plays every limit case but those a row of the support matrix excuses this side from', () => {
  const file = JSON.parse(
    readFileSync(new URL('../../../../../../spec/limits.json', import.meta.url), 'utf8')
  ) as {
    cases: {
      name: string;
      builder: string;
      given: Record<string, number | { nan?: boolean; infinity?: boolean; json?: unknown }>;
      outcome: string;
      names?: string;
      rule?: string;
      held?: Partial<IRouterLimits>;
    }[];
  };
  const rules: Record<string, string> = {
    chunkWithinEnvelope: "a chunk's envelope is an envelope at most",
    windowOfTwoChunks:
      'a window holds two chunks at least, so a sender waits for no credit it is owed',
    payloadWithinBudget: 'a payload fits in the budget of the transfers received',
  };

  for (const entry of file.cases) {
    const given = Object.fromEntries(
      Object.entries(entry.given).map(([key, value]) => {
        return [
          key,
          typeof value === 'number'
            ? value
            : value.nan
              ? Number.NaN
              : value.infinity
                ? Infinity
                : value.json,
        ];
      })
    ) as RouterLimitsOptions;
    const build = () => {
      return limitsOf(entry.builder === 'wholeEnvelope' ? wholeEnvelopeLimitsOf(given) : given);
    };

    if (entry.outcome === 'taken') {
      expect(build(), entry.name).toMatchObject(entry.held ?? {});
    } else {
      let reason: unknown;
      try {
        build();
      } catch (error) {
        reason = error;
      }
      expect(reason, entry.name).toBeInstanceOf(ProgrammerError);
      const words = (reason as Error).message;
      if (entry.rule) {
        expect(words, entry.name).toBe(`${HOLD} ${rules[entry.rule]}`);
      } else if (entry.builder === 'wholeEnvelope' && entry.names === 'maximumTransfers') {
        expect(words, entry.name).toMatch(
          /^a transport of whole envelopes carries no transfer: maximumTransfers /
        );
      } else {
        expect(words, entry.name).toMatch(new RegExp(`^${entry.names} is a whole number from `));
      }
    }
  }
});

// spec 12.2
test('refuses a limit outside its range as the router is built, naming its range and value', () => {
  const { port } = createPort();
  for (const [given, words] of [
    [
      { chunkBytes: 1_073_741_824 },
      'chunkBytes is a whole number from 64 to 1073741823, not 1073741824',
    ],
    [
      { maximumAnsweringCalls: 0 },
      'maximumAnsweringCalls is a whole number from 1 to 2147483647, not 0',
    ],
    [{ chunkBytes: '64' }, 'chunkBytes is a whole number from 64 to 1073741823, not "64"'],
    [
      { chunkBytes: 1e21 },
      'chunkBytes is a whole number from 64 to 1073741823, not 1000000000000000000000',
    ],
  ] as const) {
    expect(() => {
      return createRouterCore(port, { limits: given as RouterLimitsOptions });
    }).toThrow(new ProgrammerError(words));
  }
});
