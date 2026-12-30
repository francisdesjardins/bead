// ── Metrics registry ──────────────────────────────────────────────────────────

// dependencies

import { ProgrammerError } from '../transport/errors';
import { createJournal } from '../runtime/journal';
import { writtenOf } from '../runtime/written-of';
import { FailureScope, ProtocolCode } from '../envelope/constants';
import { areOneName } from '../service/identity';
import { createExpositionWriter, labelValueOf } from './exposition-writer';
import {
  createMetricFamilies,
  type IDeclaredFamily,
  type IMetricFamily,
  type IMetricFamilyOptions,
} from './metric-families';
import { createMetricReadings, type IMetricReading } from './metric-readings';
import type { IFailure, IProcedure, ProcedureId, ServiceId } from '../router/types';

export type { IMetricFamily, IMetricFamilyOptions } from './metric-families';
export type { IMetricReading, IMetricSample } from './metric-readings';

// brands

declare const metricsRegistryBrand: unique symbol;
declare const procedureSeriesBrand: unique symbol;

// interfaces

/**
 * A procedure's series in the call families of one role — the calls a side makes, or those it
 * answers — under one `type`: what a router counts a call into, as it starts and as it ends. An
 * application hands back the one it was given, and reads nothing of it.
 */
export interface IProcedureSeries {
  /** A router's declaration gives it, never an application. */
  readonly [procedureSeriesBrand]: 'ProcedureSeries';
}

/** A procedure's series as a router counts into it. */
export interface IProcedureSeriesInternal extends IProcedureSeries {
  /**
   * Counts a call ended, as `ending` says, after `microseconds`, whole: its handled count, and its
   * duration in every bucket whose bound is it or more, its sum and its count.
   */
  end(ending: CallEnding, microseconds: number): void;
  /** Counts a call started. */
  start(): void;
}

/** What a router counts of a procedure's notifications at the side that notifies. */
export interface INotifyingSeries {
  /** Counts a subscription ended, other than by its client's cancel, by its failure, or with none. */
  dropped(failure: Pick<IFailure, 'code' | 'scope'> | undefined): void;
  /** Counts a notification that could not be handed to its transport for one subscription. */
  failed(): void;
  /** Counts a notification handed to its transport for one subscription. */
  sent(): void;
}

/** What a router counts of a procedure's notifications at the side that hears. */
export interface IHearingSeries {
  /** Counts a subscription ended, other than by its client's cancel, by its failure, or with none. */
  dropped(failure: Pick<IFailure, 'code' | 'scope'> | undefined): void;
  /** Counts a notification paired with a subscription its router holds. */
  heard(): void;
}

/** What a resolver declared counts into: its calls, and its notifications when its procedure notifies. */
export interface IResolverSeries {
  readonly calls: IProcedureSeriesInternal;
  readonly notifying: INotifyingSeries | undefined;
}

/**
 * What a router given a registry counts through, as it is built: the declarations of its side, and
 * the `_OTHER` series of its call families, which a call it has no declaration for counts into.
 */
export interface IRouterMetrics {
  /** `_OTHER`'s series among the calls its side makes. */
  readonly otherClient: IProcedureSeriesInternal;
  /** `_OTHER`'s series among the calls its side answers. */
  readonly otherServer: IProcedureSeriesInternal;

  /** A notification registered, on the side that hears. */
  declareNotification(procedure: DeclaredProcedure): IHearingSeries;
  /** A requester made, its series in the families of the calls its side makes. */
  declareRequester(procedure: DeclaredProcedure): IProcedureSeriesInternal;
  /**
   * A resolver registered, its series in the families of the calls its side answers; and, when its
   * procedure `notifies`, in those of the side that notifies.
   */
  declareResolver(procedure: DeclaredProcedure, options: { notifies: boolean }): IResolverSeries;
  /**
   * Runs `declare`, whose declarations are kept together: when it throws, none of them keeps its
   * name, its place under the ceiling nor its series.
   */
  together(declare: () => void): void;
}

/**
 * A registry of Bead's metrics: what the routers given it count, summed, and its exposition, in the
 * Prometheus text format 0.0.4, as `spec/debugging.md` states them (sections 7 to 12). A router
 * given none counts nothing.
 */
export interface IMetricsRegistry {
  /** Made by {@link createMetricsRegistry} alone. */
  readonly [metricsRegistryBrand]: 'MetricsRegistry';

  /**
   * Declares a counter of the application's own, whose name ends in `_total`: a count that only
   * goes up, or starts again from 0. Refused as {@link IMetricsRegistry.declareGauge} refuses.
   */
  declareCounter(name: string, options: IMetricFamilyOptions): IMetricFamily;
  /**
   * Declares a gauge of the application's own: a value that goes up and down, or a state as 0 or 1.
   * A name outside `[A-Za-z][A-Za-z0-9_]*`, one Bead or Prometheus keeps, one the registry holds, a
   * suffix of another type, a blank help and a label no series can carry are each a
   * {@link ProgrammerError} (`spec/debugging.md` 7.8).
   */
  declareGauge(name: string, options: IMetricFamilyOptions): IMetricFamily;
  /**
   * Every series it holds, written as Prometheus scrapes 0.0.4, with its media type; and
   * `readings`, the samples of the families the application declared, each family among Bead's by
   * its name. Readings made in one pass over what the application knows agree with each other. A
   * sample at fault is left out alone, counted in `bead_exposition_samples_left_out`
   * (`spec/debugging.md` 12.9). A reading of a family another registry declared is a
   * {@link ProgrammerError}.
   */
  exposition(readings?: readonly IMetricReading[]): IMetricsExposition;
}

/** A registry as a router given it reaches it. */
export interface IMetricsRegistryInternal extends IMetricsRegistry {
  /**
   * What a router given the registry counts through, its `_OTHER` series made at 0 as it
   * is given it; a router calls it as it is built, and an application never.
   */
  attach(): IRouterMetrics;
}

/** A registry's exposition: its media type, and its text. */
export interface IMetricsExposition {
  /** `text/plain; version=0.0.4; charset=utf-8`, which Prometheus 3 requires of a target. */
  readonly contentType: string;
  /** Every line ended by a line feed, the last too; `''` while it holds no series. */
  readonly text: string;
}

/** How a registry is built. */
export interface IMetricsRegistryOptions {
  /**
   * The procedures its client families name at most, its server families as many, and its
   * notification families as many: 1,000 when not given; a whole number from 1 to 2,147,483,647,
   * or it is a {@link ProgrammerError}. `_OTHER`'s series count against none.
   */
  maximumProcedures?: number | undefined;
}

/** One procedure's calls in one role: its started count, and a histogram for each way they end. */
interface ICallData {
  /** Every histogram's buckets, one after the other, in its layout's order. */
  readonly buckets: Float64Array;
  readonly layout: ILayout;
  readonly series: IProcedureSeriesInternal;
  started: number;
  /** Each histogram's `_sum`, held exactly: whole microseconds under one second, and whole seconds. */
  readonly sumMicroseconds: Float64Array;
  readonly sumSeconds: Float64Array;
}

/** The ways the calls of a role end, in exposition order, each by its labels, and where each ending goes. */
interface ILayout {
  readonly labels: readonly string[];
  readonly slotOf: Int16Array;
}

/** A procedure the registry holds: its address, its one name, and its series in each family. */
interface IEntry {
  answered: ICallData | undefined;
  heard: { dropped: Float64Array; heard: number } | undefined;
  hearing: IHearingSeries | undefined;
  made: ICallData | undefined;
  readonly name: string;
  notifying: INotifyingSeries | undefined;
  readonly procedureId: ProcedureId;
  sent: { dropped: Float64Array; failed: number; sent: number } | undefined;
  readonly serviceId: ServiceId;
}

/** A group of families, whose procedures the ceiling counts. */
interface IGroup {
  readonly keys: Set<number>;
  readonly what: string;
}

/** The three families of one role's calls. */
interface ICallFamilies {
  readonly duration: IFamily;
  readonly handled: IFamily;
  readonly started: IFamily;
}

// types

/**
 * A procedure as it is declared: its address, its name, and its service's revision, which keys no
 * series.
 */
export type DeclaredProcedure = Pick<
  IProcedure,
  'procedureId' | 'procedureName' | 'serviceId' | 'serviceRevision'
>;

type IFamily = readonly [name: string, help: string, type: string];

/**
 * How a call ended: a protocol failure by its code, as section 8 of `spec.md` names it, or one of
 * these, a failure of the procedure's own as `APPLICATION` and a code section 8 names none of as
 * `OTHER`.
 */
export type CallEnding = number;

// constants

/** What `exposition()` gives its text as. */
export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

/** The endings of a call besides a protocol failure, which is its code. */
export const CallEnding = Object.freeze({
  APPLICATION: -6,
  CANCELLED: -3,
  CLOSED: -4,
  ERROR: -5,
  OTHER: -7,
  RESULT: -1,
  TIMEOUT: -2,
} as const);

/** What a registry holds at most when its options say nothing. */
export const METRICS_REGISTRY_DEFAULTS = Object.freeze({ maximumProcedures: 1_000 });

// the most procedures a registry is given, a count's ceiling in spec 12.2 (debugging 7.4)
const LARGEST_MAXIMUM_PROCEDURES = 2_147_483_647;

// an ending's place in a layout's table, the lowest ending at 0
const ENDING_OFFSET = 8;
const HIGHEST_CODE = 65;

// the bounds the semantic conventions give a duration, in microseconds, and each one's `le`,
// OpenMetrics' canonical number for it, then +Inf's (spec/debugging.md 11.3): written from this table,
// never formatted
const BOUNDS: readonly number[] = Object.freeze([
  100, 250, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000, 1_000_000,
  2_500_000, 5_000_000, 10_000_000, 30_000_000, 60_000_000,
]);
const LES: readonly string[] = Object.freeze([
  '0.0001',
  '0.00025',
  '0.0005',
  '0.001',
  '0.0025',
  '0.005',
  '0.01',
  '0.025',
  '0.05',
  '0.1',
  '0.25',
  '0.5',
  '1.0',
  '2.5',
  '5.0',
  '10.0',
  '30.0',
  '60.0',
  '+Inf',
]);

const MICROSECONDS_PER_SECOND = 1_000_000;

// section 8's codes, in the order of their numbers, and each one's name
const CODES: readonly [code: number, name: string][] = Object.freeze(
  Object.entries(ProtocolCode)
    .map(([name, code]): [number, string] => {
      return [code, name];
    })
    .toSorted(([first], [second]) => {
      return first - second;
    })
);
const CODE_NAMES: ReadonlyMap<number, string> = new Map(CODES);

// the codes a procedure's series in the server families can end with (7.6), in the order of their
// numbers, application last: a route refused, a header that does not read and a relayed call are
// _OTHER's, but a request its connection's transport does not take, which is its procedure's (8.3)
const ANSWERED_CODES: ReadonlySet<number> = new Set([
  ProtocolCode.SERVICE_UNKNOWN,
  ProtocolCode.PROCEDURE_UNKNOWN,
  ProtocolCode.SUBSCRIPTION_UNSUPPORTED,
  ProtocolCode.SESSION_REQUIRED,
  ProtocolCode.ACCESS_DENIED,
  ProtocolCode.PAYLOAD_TOO_LARGE,
  ProtocolCode.CAPACITY_EXCEEDED,
  ProtocolCode.CREDENTIAL_UNSUPPORTED,
  ProtocolCode.CHUNK_INVALID,
  ProtocolCode.CREDIT_EXCEEDED,
  ProtocolCode.PAYLOAD_UNDECODABLE,
  ProtocolCode.TRANSFER_STALLED,
  ProtocolCode.PAYLOAD_INVALID,
  ProtocolCode.PROCEDURE_FAILED,
]);

// the codes that are an error of the side that answers with them (spec/debugging.md 8.4): on a
// procedure's own series, which it holds, its failure alone; under _OTHER, what it lacks besides
const PROCEDURE_ERRORS: ReadonlySet<number> = new Set([ProtocolCode.PROCEDURE_FAILED]);
const SERVER_ERRORS: ReadonlySet<number> = new Set([
  ProtocolCode.LAYOUT_UNSUPPORTED,
  ProtocolCode.KIND_UNSUPPORTED,
  ProtocolCode.DESTINATION_UNKNOWN,
  ProtocolCode.DESTINATION_UNREACHABLE,
  ProtocolCode.SERVICE_UNKNOWN,
  ProtocolCode.PROCEDURE_UNKNOWN,
  ProtocolCode.SUBSCRIPTION_UNSUPPORTED,
  ProtocolCode.PROCEDURE_FAILED,
  ProtocolCode.DESTINATION_LOST,
  CallEnding.OTHER,
]);

// where a subscription dropped counts: section 8's codes, then application, _OTHER and a close
const DROP_APPLICATION = CODES.length;
const DROP_OTHER = CODES.length + 1;
const DROP_CLOSED = CODES.length + 2;
const DROP_SLOTS = CODES.length + 3;

// each family's name and help (spec/debugging.md 8.1), in the order of their names; the exposition's
// own gauge is metric-readings.ts's
const FAMILIES = Object.freeze({
  clientHandled: [
    'bead_client_call_handled_total',
    'Each call this side made, as it ended, by its outcome.',
    'counter',
  ],
  clientStarted: [
    'bead_client_call_started_total',
    'Each call this side made, as its router took it.',
    'counter',
  ],
  clientDropped: [
    'bead_client_subscriptions_dropped_total',
    'Each subscription this side opened, ended other than by its own cancel.',
    'counter',
  ],
  heard: [
    'bead_notifications_heard_total',
    'Each notification heard under a subscription this side holds.',
    'counter',
  ],
  sent: [
    'bead_notifications_sent_total',
    'Each notification for one subscription, handed to its transport or not.',
    'counter',
  ],
  serverHandled: [
    'bead_server_call_handled_total',
    'Each call this side answered, as it ended, by its outcome.',
    'counter',
  ],
  serverStarted: [
    'bead_server_call_started_total',
    'Each call this side answered, as its request opened it.',
    'counter',
  ],
  serverDropped: [
    'bead_server_subscriptions_dropped_total',
    "Each subscription this side answered, ended other than by its client's cancel.",
    'counter',
  ],
  clientDuration: [
    'rpc_client_call_duration_seconds',
    'Measures the duration of an outgoing Remote Procedure Call (RPC).',
    'histogram',
  ],
  serverDuration: [
    'rpc_server_call_duration_seconds',
    'Measures the duration of an incoming Remote Procedure Call (RPC).',
    'histogram',
  ],
} as const);

// helpers

/**
 * A duration on the monotonic reading, `milliseconds`, in whole microseconds, its fraction dropped
 * (spec/debugging.md 11.1): the difference times 1,000, rounded to the nanosecond first, so a
 * reading's binary fraction — 0.3 − 0.2 — loses no microsecond.
 */
export const microsecondsOf = (milliseconds: number): number => {
  return Math.trunc(Math.round(milliseconds * 1_000_000) / 1_000);
};

/** The ending of a call that failed with `failure`: its code, `APPLICATION` or `OTHER`. */
export const endingOf = (failure: Pick<IFailure, 'code' | 'scope'>): CallEnding => {
  if (failure.scope === FailureScope.APPLICATION) {
    return CallEnding.APPLICATION;
  }

  return CODE_NAMES.has(failure.code) ? failure.code : CallEnding.OTHER;
};

/** The labels of an end whose status is `status` (8.4): an `error_type` before it where it is an error. */
const endOf = (status: string, isError: boolean): string => {
  return `${isError ? `,error_type="${status}"` : ''},rpc_status_code="${status}"`;
};

/** A layout: a result, a failure under each code given, `timeout` for a call made, then the rest (8.4). */
const layoutOf = ({
  codes,
  errors,
  isMade,
}: {
  codes: readonly [ending: number, code: string][];
  /** The codes that are an error of a side that answers; every end of a call made but a result is. */
  errors: ReadonlySet<number>;
  isMade: boolean;
}): ILayout => {
  const labels = [
    endOf('OK', false),
    ...codes.map(([ending, code]) => {
      return endOf(code, isMade || errors.has(ending));
    }),
    ...(isMade ? [endOf('timeout', true)] : []),
    endOf('cancelled', isMade),
    endOf('closed', isMade),
    endOf('error', true),
  ];
  const slotOf = new Int16Array(ENDING_OFFSET + HIGHEST_CODE + 1);
  const failureAt = new Map(
    codes.map(([ending], index) => {
      return [ending, index + 1];
    })
  );
  const errorAt = labels.length - 1;
  // a failure a procedure's exits never end with, answered through `respond` by hand, counts as the
  // nearest the series holds: _OTHER, else PROCEDURE_FAILED (spec/debugging.md 9.8); a timeout on a
  // call answered, as an error
  const failureFallback =
    failureAt.get(CallEnding.OTHER) ?? failureAt.get(ProtocolCode.PROCEDURE_FAILED) ?? errorAt;

  for (let ending = -ENDING_OFFSET; ending <= HIGHEST_CODE; ending += 1) {
    slotOf[ending + ENDING_OFFSET] = failureAt.get(ending) ?? failureFallback;
  }

  slotOf[CallEnding.RESULT + ENDING_OFFSET] = 0;
  slotOf[CallEnding.TIMEOUT + ENDING_OFFSET] = isMade ? codes.length + 1 : errorAt;
  slotOf[CallEnding.CANCELLED + ENDING_OFFSET] = errorAt - 2;
  slotOf[CallEnding.CLOSED + ENDING_OFFSET] = errorAt - 1;
  slotOf[CallEnding.ERROR + ENDING_OFFSET] = errorAt;

  return { labels: Object.freeze(labels), slotOf };
};

// every code, section 8's 23 by their numbers, then application and _OTHER
const EVERY_CODE: readonly [number, string][] = Object.freeze([
  ...CODES,
  [CallEnding.APPLICATION, 'application'],
  [CallEnding.OTHER, '_OTHER'],
]);

// the layouts of the call families' series (7.6)
const LAYOUTS = Object.freeze({
  // a procedure's in the server families: its 15 codes
  answered: layoutOf({
    codes: [
      ...CODES.filter(([code]) => {
        return ANSWERED_CODES.has(code);
      }),
      [CallEnding.APPLICATION, 'application'],
    ],
    errors: PROCEDURE_ERRORS,
    isMade: false,
  }),
  // _OTHER's in the server families: every code
  answeredOther: layoutOf({ codes: EVERY_CODE, errors: SERVER_ERRORS, isMade: false }),
  // a procedure's, and _OTHER's, in the client families: every code, and timeout
  made: layoutOf({ codes: EVERY_CODE, errors: SERVER_ERRORS, isMade: true }),
});

/** The labels of a subscription dropped, by its slot: its codes, then a close, by the role of its end. */
const dropLabelsOf = (isMade: boolean): readonly string[] => {
  return Object.freeze([
    ...EVERY_CODE.map(([ending, code]) => {
      return endOf(code, isMade || PROCEDURE_ERRORS.has(ending));
    }),
    endOf('closed', isMade),
  ]);
};

const DROP_LABELS = Object.freeze({ answered: dropLabelsOf(false), made: dropLabelsOf(true) });

/** The bucket a duration of `microseconds` falls in first: the first bound it is or under. */
const bucketOf = (microseconds: number): number => {
  for (const [index, bound] of BOUNDS.entries()) {
    if (microseconds <= bound) {
      return index;
    }
  }

  return BOUNDS.length;
};

/** A procedure's calls in one role, every count at 0, under `layout`. */
const createCallData = (layout: ILayout): ICallData => {
  const ends = layout.labels.length;
  const data: ICallData = {
    buckets: new Float64Array(ends * LES.length),
    layout,
    series: {
      end: (ending, microseconds) => {
        const slot = layout.slotOf[ending + ENDING_OFFSET] ?? ends - 1;
        const whole = microseconds > 0 ? Math.trunc(microseconds) : 0;
        const under = whole % MICROSECONDS_PER_SECOND;
        const bucket = slot * LES.length + bucketOf(whole);
        const microsecondsHeld = (data.sumMicroseconds[slot] ?? 0) + under;
        const carried = microsecondsHeld >= MICROSECONDS_PER_SECOND ? 1 : 0;

        data.buckets[bucket] = (data.buckets[bucket] ?? 0) + 1;
        data.sumMicroseconds[slot] = microsecondsHeld - carried * MICROSECONDS_PER_SECOND;
        data.sumSeconds[slot] =
          (data.sumSeconds[slot] ?? 0) + (whole - under) / MICROSECONDS_PER_SECOND + carried;
      },
      start: () => {
        data.started += 1;
      },
    } as IProcedureSeriesInternal,
    started: 0,
    sumMicroseconds: new Float64Array(ends),
    sumSeconds: new Float64Array(ends),
  };

  return data;
};

/** The slot a subscription dropped by `failure` counts in: its code's, or a close's. */
const dropSlotOf = (failure: Pick<IFailure, 'code' | 'scope'> | undefined): number => {
  if (failure === undefined) {
    return DROP_CLOSED;
  }

  const ending = endingOf(failure);

  if (ending === CallEnding.APPLICATION) {
    return DROP_APPLICATION;
  }

  if (ending === CallEnding.OTHER) {
    return DROP_OTHER;
  }

  return CODES.findIndex(([code]) => {
    return code === ending;
  });
};

/** A `_sum` of whole seconds and microseconds, written exactly: never an exponent (12.5). */
const sumOf = (sumSeconds: number, sumMicroseconds: number): string => {
  if (sumMicroseconds === 0) {
    return String(sumSeconds);
  }

  return `${String(sumSeconds)}.${String(sumMicroseconds).padStart(6, '0').replace(/0+$/, '')}`;
};

/**
 * The ceiling a registry is given, held: a whole number from 1 to 2,147,483,647 (debugging 7.4), its
 * default when not given.
 */
const maximumOf = (given: number | undefined): number => {
  const maximum = given ?? METRICS_REGISTRY_DEFAULTS.maximumProcedures;

  if (!Number.isInteger(maximum) || maximum < 1 || maximum > LARGEST_MAXIMUM_PROCEDURES) {
    throw new ProgrammerError(
      `maximumProcedures is a whole number from 1 to ${String(LARGEST_MAXIMUM_PROCEDURES)}, not ${writtenOf(maximum)}`
    );
  }

  return maximum;
};

// definition

/**
 * A registry of Bead's metrics, which a router counts into once given it as its `metricsRegistry`,
 * and the servers and clients that build a router pass on: one given to two routers sums them. It
 * counts what its side declares — each resolver registered, each requester made, each notification
 * registered — each procedure keyed by its address under one name, its series made at 0 as it is
 * declared, a service at another revision counting into the same series, which no label tells
 * apart; and refuses, with a {@link ProgrammerError}, a declaration of an address it holds under
 * another name, of a name its service holds at another address — two names one when their ASCII
 * letters are read in one case (spec 16.6) — or past `maximumProcedures`. Its exposition is the
 * Prometheus text format 0.0.4, at `/metrics` or appended to a scrape of that format, each series
 * written from one reading of its counts: Bead opens no port. An application's own gauges and
 * counters are declared on it, and written with Bead's.
 *
 * @example
 * import { createMetricsRegistry, createServer } from '@francisdesjardins/bead/server';
 * import { createWebSocketTransportServer } from '@francisdesjardins/bead/websocket-transport-server';
 *
 * const metricsRegistry = createMetricsRegistry();
 * const server = createServer(
 *   { transport: createWebSocketTransportServer({ WebSocketServer }) },
 *   { metricsRegistry }
 * );
 * const waiting = metricsRegistry.declareGauge('app_waiting', { help: 'How many jobs wait.' });
 * const { contentType, text } = metricsRegistry.exposition([
 *   { family: waiting, samples: [{ value: 3 }] },
 * ]);
 */
export const createMetricsRegistry = (options?: IMetricsRegistryOptions): IMetricsRegistry => {
  const maximum = maximumOf(options?.maximumProcedures);
  // every procedure declared, by its address
  const entries = new Map<number, IEntry>();
  const families = createMetricFamilies();
  const applicationReadings = createMetricReadings(families);
  const journal = createJournal();
  // each service's names, and the procedure each names
  const names = new Map<ServiceId, Map<string, ProcedureId>>();
  const groups = Object.freeze({
    answered: { keys: new Set<number>(), what: 'server families' },
    made: { keys: new Set<number>(), what: 'client families' },
    notifications: { keys: new Set<number>(), what: 'notification families' },
  });
  // _OTHER's series, in each role
  let otherMade: ICallData | undefined;
  let otherAnswered: ICallData | undefined;

  // the name its service holds at another address that is one with `procedureName` by spec 16.6,
  // and that address; none when the service holds none
  const elsewhereOf = ({
    procedureName,
    serviceId,
  }: DeclaredProcedure): [name: string, procedureId: ProcedureId] | undefined => {
    for (const named of names.get(serviceId) ?? []) {
      if (areOneName(named[0], procedureName)) {
        return named;
      }
    }

    return undefined;
  };

  // the entry `procedure` is declared as, to `declared`, refused as `spec/debugging.md` 7.3 says
  const admit = (procedure: DeclaredProcedure, declared: readonly IGroup[]): IEntry => {
    const { procedureId, procedureName, serviceId } = procedure;
    const key = serviceId * 0x1_00_00 + procedureId;
    const held = entries.get(key);
    const at = `${String(serviceId)}/${String(procedureId)}`;

    // * a name held at its address is taken as it is, exactly, with no fold
    if (held !== undefined && held.name !== procedureName) {
      throw new ProgrammerError(
        `the metrics registry holds ${at} as ${JSON.stringify(held.name)}, and is given ${JSON.stringify(procedureName)}: another name at its address`
      );
    }

    const elsewhere = held === undefined ? elsewhereOf(procedure) : undefined;

    if (elsewhere !== undefined) {
      throw new ProgrammerError(
        `the metrics registry holds ${JSON.stringify(elsewhere[0])} at ${String(serviceId)}/${String(elsewhere[1])}, and is given ${JSON.stringify(procedureName)} at ${at}: its name at another address`
      );
    }

    for (const { keys, what } of declared) {
      if (!keys.has(key) && keys.size >= maximum) {
        throw new ProgrammerError(
          `the metrics registry's ${what} name ${String(maximum)} procedures at most, and ${at} is one more: past the ceiling`
        );
      }
    }

    for (const { keys } of declared) {
      if (!keys.has(key)) {
        keys.add(key);
        journal.added(() => {
          keys.delete(key);
        });
      }
    }

    if (held !== undefined) {
      return held;
    }

    const entry: IEntry = {
      answered: undefined,
      heard: undefined,
      hearing: undefined,
      made: undefined,
      name: procedureName,
      notifying: undefined,
      procedureId,
      sent: undefined,
      serviceId,
    };
    const named = names.get(serviceId) ?? new Map<string, ProcedureId>();

    named.set(procedureName, procedureId);
    names.set(serviceId, named);
    entries.set(key, entry);
    journal.added(() => {
      named.delete(procedureName);
      entries.delete(key);
    });

    return entry;
  };

  // counts a subscription dropped by `failure`, under its code: every code has its series
  const drop = (
    dropped: Float64Array,
    failure: Pick<IFailure, 'code' | 'scope'> | undefined
  ): void => {
    const slot = dropSlotOf(failure);

    dropped[slot] = (dropped[slot] ?? 0) + 1;
  };

  // a procedure's calls in one role, made at 0 the first time
  const callsOf = (entry: IEntry, role: 'answered' | 'made'): ICallData => {
    const held = entry[role];

    if (held !== undefined) {
      return held;
    }

    const made = createCallData(LAYOUTS[role]);

    journal.added(() => {
      entry[role] = undefined;
    });
    entry[role] = made;

    return made;
  };

  const notifyingOf = (entry: IEntry): INotifyingSeries => {
    if (entry.notifying !== undefined) {
      return entry.notifying;
    }

    const counts = { dropped: new Float64Array(DROP_SLOTS), failed: 0, sent: 0 };

    journal.added(() => {
      entry.notifying = undefined;
      entry.sent = undefined;
    });
    entry.sent = counts;
    entry.notifying = {
      dropped: (failure) => {
        drop(counts.dropped, failure);
      },
      failed: () => {
        counts.failed += 1;
      },
      sent: () => {
        counts.sent += 1;
      },
    };

    return entry.notifying;
  };

  const hearingOf = (entry: IEntry): IHearingSeries => {
    if (entry.hearing !== undefined) {
      return entry.hearing;
    }

    const counts = { dropped: new Float64Array(DROP_SLOTS), heard: 0 };

    journal.added(() => {
      entry.heard = undefined;
      entry.hearing = undefined;
    });
    entry.heard = counts;
    entry.hearing = {
      dropped: (failure) => {
        drop(counts.dropped, failure);
      },
      heard: () => {
        counts.heard += 1;
      },
    };

    return entry.hearing;
  };

  const attach = (): IRouterMetrics => {
    otherMade ??= createCallData(LAYOUTS.made);
    otherAnswered ??= createCallData(LAYOUTS.answeredOther);

    return {
      otherClient: otherMade.series,
      otherServer: otherAnswered.series,

      declareNotification: (procedure) => {
        return hearingOf(admit(procedure, [groups.notifications]));
      },
      declareRequester: (procedure) => {
        return callsOf(admit(procedure, [groups.made]), 'made').series;
      },
      declareResolver: (procedure, { notifies }) => {
        const entry = admit(
          procedure,
          notifies ? [groups.answered, groups.notifications] : [groups.answered]
        );

        return {
          calls: callsOf(entry, 'answered').series,
          notifying: notifies ? notifyingOf(entry) : undefined,
        };
      },
      together: (declare) => {
        journal.together(declare);
      },
    };
  };

  const declareFamily = (
    declared: Pick<IDeclaredFamily, 'name' | 'type'>,
    { help, labelNames = [] }: IMetricFamilyOptions
  ): IMetricFamily => {
    return families.declare({ ...declared, help, labelNames: [...labelNames] });
  };

  const exposition = (readings: readonly IMetricReading[] = []): IMetricsExposition => {
    const writer = createExpositionWriter();
    const ordered = [...entries.values()].toSorted((first, second) => {
      return first.serviceId - second.serviceId || first.procedureId - second.procedureId;
    });
    // a family's series, each by its labels: none written for a family that holds none (12.2)
    const writeFamily = ([name, help, type]: IFamily, samples: string[]): void => {
      writer.write({ help, name, type }, samples);
    };
    const methodOf = (entry: IEntry | undefined): string => {
      return `rpc_method="${entry === undefined ? '_OTHER' : `${String(entry.serviceId)}/${labelValueOf(entry.name)}`}"`;
    };
    // the calls of one role, procedures first, by their address, then _OTHER's
    const callSeriesOf = (role: 'answered' | 'made'): [method: string, data: ICallData][] => {
      return [...ordered, undefined].flatMap((entry): [string, ICallData][] => {
        const data =
          entry === undefined ? (role === 'made' ? otherMade : otherAnswered) : entry[role];

        return data === undefined ? [] : [[methodOf(entry), data]];
      });
    };
    const bucketsOf = (data: ICallData, slot: number): Float64Array => {
      return data.buckets.subarray(slot * LES.length, (slot + 1) * LES.length);
    };
    // how many calls ended one way: its handled count, its _count and its +Inf bucket
    const countOf = (data: ICallData, slot: number): number => {
      return bucketsOf(data, slot).reduce((sum, bucket) => {
        return sum + bucket;
      }, 0);
    };
    const histogramOf = (
      name: string,
      { data, labels, slot }: { data: ICallData; labels: string; slot: number }
    ): string[] => {
      const buckets = bucketsOf(data, slot);
      const count = countOf(data, slot);
      let running = 0;

      // * a result's is written at 0, any other's from its first count (7.5)
      return slot > 0 && count === 0
        ? []
        : [
            ...LES.map((le, index) => {
              running += buckets[index] ?? 0;

              return `${name}_bucket{${labels},le="${le}"} ${String(running)}`;
            }),
            `${name}_sum{${labels}} ${sumOf(data.sumSeconds[slot] ?? 0, data.sumMicroseconds[slot] ?? 0)}`,
            `${name}_count{${labels}} ${String(count)}`,
          ];
    };
    const writeCounts = (
      role: 'answered' | 'made',
      { handled, started }: Pick<ICallFamilies, 'handled' | 'started'>
    ): void => {
      writeFamily(
        handled,
        callSeriesOf(role).flatMap(([method, data]) => {
          return data.layout.labels.map((ending, slot) => {
            return `${handled[0]}{${method}${ending}} ${String(countOf(data, slot))}`;
          });
        })
      );
      writeFamily(
        started,
        callSeriesOf(role).map(([method, data]) => {
          return `${started[0]}{${method}} ${String(data.started)}`;
        })
      );
    };
    const writeDurations = (
      role: 'answered' | 'made',
      { duration }: Pick<ICallFamilies, 'duration'>
    ): void => {
      writeFamily(
        duration,
        callSeriesOf(role).flatMap(([method, data]) => {
          return data.layout.labels.flatMap((ending, slot) => {
            return histogramOf(duration[0], {
              data,
              labels: `rpc_system_name="bead",${method}${ending}`,
              slot,
            });
          });
        })
      );
    };

    // a subscription dropped counts at each of its ends, in the family of its end's role (8.1)
    const writeDrops = (role: 'answered' | 'made', family: IFamily): void => {
      writeFamily(
        family,
        ordered.flatMap((entry) => {
          const counts = role === 'made' ? entry.heard : entry.sent;

          return counts === undefined
            ? []
            : DROP_LABELS[role].map((ending, slot) => {
                return `${family[0]}{${methodOf(entry)}${ending}} ${String(counts.dropped[slot] ?? 0)}`;
              });
        })
      );
    };

    writeCounts('made', { handled: FAMILIES.clientHandled, started: FAMILIES.clientStarted });
    writeDrops('made', FAMILIES.clientDropped);
    writeFamily(
      FAMILIES.heard,
      ordered.flatMap((entry) => {
        return entry.heard === undefined
          ? []
          : [`${FAMILIES.heard[0]}{${methodOf(entry)}} ${String(entry.heard.heard)}`];
      })
    );
    writeFamily(
      FAMILIES.sent,
      ordered.flatMap((entry) => {
        return entry.sent === undefined
          ? []
          : [
              `${FAMILIES.sent[0]}{${methodOf(entry)}} ${String(entry.sent.sent)}`,
              `${FAMILIES.sent[0]}{${methodOf(entry)},error_type="error"} ${String(entry.sent.failed)}`,
            ];
      })
    );
    writeCounts('answered', { handled: FAMILIES.serverHandled, started: FAMILIES.serverStarted });
    writeDrops('answered', FAMILIES.serverDropped);

    writeDurations('made', { duration: FAMILIES.clientDuration });
    writeDurations('answered', { duration: FAMILIES.serverDuration });
    applicationReadings.write(readings, writer);

    return Object.freeze({ contentType: METRICS_CONTENT_TYPE, text: writer.text() });
  };

  return {
    attach,
    declareCounter: (name, options) => {
      return declareFamily({ name, type: 'counter' }, options);
    },
    declareGauge: (name, options) => {
      return declareFamily({ name, type: 'gauge' }, options);
    },
    exposition,
  } as IMetricsRegistryInternal;
};

/**
 * What a router counts through in the registry it was given; `undefined` when it was
 * given none. One that {@link createMetricsRegistry} did not make is a {@link ProgrammerError}.
 */
export const attachedTo = (registry: IMetricsRegistry | undefined): IRouterMetrics | undefined => {
  if (!registry) {
    return undefined;
  }

  const made = registry as Partial<IMetricsRegistryInternal>;

  // ! asked by its method, never by a symbol of this module: a page may hold two copies of it, one
  // a bundle, and give the registry of one to a router of the other
  if (typeof made.attach !== 'function') {
    throw new ProgrammerError('a metrics registry is what createMetricsRegistry makes');
  }

  return made.attach();
};
