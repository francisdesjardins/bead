// ── Metric families ───────────────────────────────────────────────────────────

// The families an application declares on its registry (`spec/debugging.md` 7.8): what one is, and
// what refuses one. Their samples are `metric-readings.ts`'s.

// dependencies

import { ProgrammerError } from '../transport/errors';
import type { IFamilyHead } from './exposition-writer';

// brands

declare const metricFamilyBrand: unique symbol;

// interfaces

/**
 * A family an application declared on its registry, under which it hands its samples to that
 * registry's exposition.
 */
export interface IMetricFamily {
  /** Given by a registry's `declareGauge` or `declareCounter` alone. */
  readonly [metricFamilyBrand]: 'MetricFamily';
  /** Its name, as it was declared. */
  readonly name: string;
}

/** What a family says of itself. */
export interface IMetricFamilyOptions {
  /** What it measures, in a sentence, for whoever reads the text or a dashboard; never blank. */
  help: string;
  /**
   * The labels each of its samples carries, in the order they are written; none when not given.
   * Prometheus sets `job` and `instance` on every series of a target, and stores a label of either
   * name as `exported_job` or `exported_instance`.
   */
  labelNames?: readonly string[] | undefined;
}

/** A family as the registry that declared it holds it. */
export interface IDeclaredFamily extends IFamilyHead {
  readonly labelNames: readonly string[];
  readonly type: 'counter' | 'gauge';
}

/** The families of one registry's application. */
export interface IMetricFamilies {
  /** Declares a family, or throws a {@link ProgrammerError} that ends with 7.8's reason. */
  declare(family: IDeclaredFamily): IMetricFamily;
  /** What `family` was declared as here; `undefined` for another registry's. */
  declaredAs(family: IMetricFamily): IDeclaredFamily | undefined;
}

// constants

const FAMILY_NAME = /^[A-Za-z]\w*$/;
const LABEL_NAME = /^(?!__)[A-Za-z_]\w*$/;

// Bead's own names, and those Prometheus writes for each target it scrapes
const KEPT_NAME = /^(?:bead_|rpc_|scrape_|up$)/;

// the suffixes OpenMetrics gives the series of a counter, a histogram and a summary
const COUNTER_SUFFIX = '_total';
const OTHER_TYPES_SUFFIX = /_(?:total|sum|count|bucket|created)$/;

// the labels a histogram's buckets and a summary's quantiles are told apart by
const KEPT_LABELS: readonly string[] = Object.freeze(['le', 'quantile']);

// helpers

/** The name OpenMetrics gives a family: a counter's without its `_total`. */
const stemOf = (name: string): string => {
  return name.endsWith(COUNTER_SUFFIX) ? name.slice(0, -COUNTER_SUFFIX.length) : name;
};

// ! asked for a string: a pattern reads `undefined` as the word
const isLabelName = (name: string): boolean => {
  return typeof name === 'string' && LABEL_NAME.test(name) && !KEPT_LABELS.includes(name);
};

/** The reason a declaration is refused, the first of 7.8's that applies; none for one that holds. */
const reasonAgainst = (
  { help, labelNames, name, type }: IDeclaredFamily,
  held: ReadonlySet<string>
): string | undefined => {
  if (!FAMILY_NAME.test(name)) {
    return 'not a family name';
  }

  if (KEPT_NAME.test(name)) {
    return 'a name kept';
  }

  if (type === 'counter' ? !name.endsWith(COUNTER_SUFFIX) : OTHER_TYPES_SUFFIX.test(name)) {
    return 'a suffix of another type';
  }

  if (held.has(stemOf(name))) {
    return 'a name held';
  }

  // ! asked for a string: a help looked up and not found would throw at each exposition of its samples
  if (typeof help !== 'string' || /^[\t ]*$/.test(help)) {
    return 'no help';
  }

  if (!labelNames.every(isLabelName)) {
    return 'not a label name';
  }

  return new Set(labelNames).size === labelNames.length ? undefined : 'a label named twice';
};

// definition

/** The families of a registry's application, none declared yet. */
export const createMetricFamilies = (): IMetricFamilies => {
  const held = new Set<string>();
  const families = new Map<IMetricFamily, IDeclaredFamily>();

  return {
    declare: (declared) => {
      const { name, type } = declared;
      const reason = reasonAgainst(declared, held);

      if (reason !== undefined) {
        throw new ProgrammerError(
          `the metrics registry is given the ${type} ${JSON.stringify(name)}, its labels ${JSON.stringify(declared.labelNames)}: ${reason}`
        );
      }

      const family = Object.freeze({ name }) as IMetricFamily;

      held.add(stemOf(name));
      families.set(family, declared);

      return family;
    },
    declaredAs: (family) => {
      return families.get(family);
    },
  };
};
