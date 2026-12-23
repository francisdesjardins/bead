// ── Limit cases ───────────────────────────────────────────────────────────────

// `spec/limits.json`'s cases as the TypeScript side plays them: a case's options decoded, whether a
// row of the support matrix excuses this side, and the whole sentence of its refusal. Each player
// reads the file itself, and judges a refusal through this helper alone.

// dependencies

import { DURATIONS, refusalOf } from '../../../transport/shared/__tests__/durations';
import { writtenOf } from '../../../transport/shared/written-of';
import { LIMIT_DEFAULTS } from '../constants';
import type { IRouterLimits, RouterLimitsOptions } from '../types';

// interfaces

/** A row of the support matrix a case crosses, and the language it excuses. */
export interface ILimitDiffers {
  language: string;
  row: string;
}

/** One case: what a builder is given, and the limits it holds or the first refusal it meets. */
export interface ILimitCase {
  /** One option of the builder's transport, or of the gateway's own, given beside the limits. */
  beside?: Record<string, LimitGiven>;
  builder: LimitBuilder;
  /** The transport's gauges' ceilings, read back unstarted on a taken facade case. */
  ceilings?: Record<string, number>;
  clauses: string[];
  differs?: ILimitDiffers[];
  given: Record<string, LimitGiven>;
  held?: Partial<IRouterLimits>;
  /** The message bound a WebSocket facade is given (spec 15.3). */
  messageBytes?: LimitGiven;
  name: string;
  names?: string;
  outcome: 'refused' | 'taken';
  rule?: string;
  /** The side takes or presents a `JWT`; a gateway is under `bearer-jwt`. */
  takesJwt?: true;
}

/** A limit's range, in spec 12.2's order. */
export interface ILimitRange {
  limit: string;
  maximum: number;
  minimum: number;
  row: string;
}

/** The file whole. */
export interface ILimits {
  cases: ILimitCase[];
  messageBytes: { clause: string; maximum: number };
  ranges: ILimitRange[];
  rules: string[];
}

// types

/** Who a case builds: a router, whole-envelope limits, a facade or the HTTP gateway. */
export type LimitBuilder =
  | 'httpClient'
  | 'httpGateway'
  | 'httpServer'
  | 'router'
  | 'webSocketClient'
  | 'webSocketServer'
  | 'wholeEnvelope';

/** An option as the file gives it: a number, or what a JSON number cannot carry. */
export type LimitGiven = number | { infinity?: true; json?: unknown; nan?: true };

// constants

/** The words before the rule a router's limits break. */
export const HOLD = "the router's limits do not hold together:";

// each rule's own words, by the file's name for it
const RULES: Readonly<Record<string, string>> = Object.freeze({
  chunkWithinEnvelope: "a chunk's envelope is an envelope at most",
  jwtFloor:
    "a side that takes or presents a JWT holds a chunk's envelope and an envelope of 1,024 bytes at least",
  payloadWithinBudget: 'a payload fits in the budget of the transfers received',
  windowOfTwoChunks:
    'a window holds two chunks at least, so a sender waits for no credit it is owed',
});

// the builders whose limits carry each envelope whole, and no transfer (spec 15.11)
const WHOLE_ENVELOPE: ReadonlySet<LimitBuilder> = new Set([
  'httpClient',
  'httpServer',
  'wholeEnvelope',
]);

// definition

/** `given` as an application gives it: a number as it is, NaN, `Infinity`, or a JSON value. */
export const valueOf = (given: LimitGiven): unknown => {
  if (typeof given === 'number') {
    return given;
  }

  if (given.nan === true) {
    return Number.NaN;
  }

  return given.infinity === true ? Infinity : given.json;
};

/** A case's limits as its builder is given them. */
export const limitsGivenOf = ({ given }: ILimitCase): RouterLimitsOptions => {
  return Object.fromEntries(
    Object.entries(given).map(([key, value]) => {
      return [key, valueOf(value)];
    })
  ) as RouterLimitsOptions;
};

/** Whether a row of the support matrix excuses the TypeScript side from `entry`. */
export const isExcused = ({ differs = [] }: ILimitCase): boolean => {
  return differs.some(({ language }) => {
    return language === 'TypeScript';
  });
};

/**
 * The whole sentence `entry` is refused with on this side: a rule's, the `JWT` floor's, a transfer
 * asked of whole envelopes, a transfer's inactivity by the durations' helper, the message bound's
 * from the envelope judged, and a range's from `file`'s ranges, each naming the value as given.
 */
export const limitRefusalOf = (file: ILimits, entry: ILimitCase): string => {
  const { builder, names, rule } = entry;

  if (rule !== undefined) {
    return `${HOLD} ${RULES[rule] ?? rule}`;
  }

  const given = limitsGivenOf(entry) as Record<string, unknown>;
  const valueNamed = names === undefined ? undefined : given[names];

  if (names === 'transferInactivityTimeout') {
    const place = DURATIONS.places.find(({ id }) => {
      return id === 'router.transferInactivityTimeout';
    });

    return refusalOf(place ?? { kind: 'timeout', never: 'refused' }, {
      given: valueNamed,
      phrase: "a transfer's inactivity",
    });
  }

  if (names === 'maximumTransfers' && WHOLE_ENVELOPE.has(builder)) {
    return `a transport of whole envelopes carries no transfer: maximumTransfers is 0, not ${writtenOf(valueNamed)}`;
  }

  if (names === 'maximumMessageBytes') {
    const minimum =
      limitsGivenOf(entry).maximumEnvelopeBytes ?? LIMIT_DEFAULTS.maximumEnvelopeBytes;
    const value = entry.messageBytes === undefined ? undefined : valueOf(entry.messageBytes);

    return `maximumMessageBytes is a whole number from ${String(minimum)} to ${String(file.messageBytes.maximum)}, not ${writtenOf(value)}`;
  }

  const range = file.ranges.find(({ limit }) => {
    return limit === names;
  });

  if (range === undefined || names === undefined) {
    throw new Error(`${entry.name} names ${String(names)}, which no range of the file holds`);
  }

  const value = given[names] ?? LIMIT_DEFAULTS[names as keyof IRouterLimits];

  return `${names} is a whole number from ${String(range.minimum)} to ${String(range.maximum)}, not ${writtenOf(value)}`;
};
