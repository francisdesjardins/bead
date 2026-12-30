// ── Metric readings ───────────────────────────────────────────────────────────

// What an application hands to an exposition (`spec/debugging.md` 12.8): its samples, a family at a
// time, and which of them the exposition leaves out (12.9).

// dependencies

import { ProgrammerError } from '../transport/errors';
import type { IExpositionWriter } from './exposition-writer';
import type { IDeclaredFamily, IMetricFamilies, IMetricFamily } from './metric-families';

// interfaces

/** One value of a family, under the labels that tell it from the family's others. */
export interface IMetricSample {
  /** A string for each label its family declares, by the label's name; left out where it declares none. */
  readonly labels?: Readonly<Record<string, string>> | undefined;
  /** Any double for a gauge, `NaN` and the infinities among them; a counter's is 0 or more. */
  readonly value: number;
}

/**
 * A family's samples as the application reads them for one exposition. A value it no longer knows is
 * a sample it leaves out, so its series ends there instead of repeating an old value.
 */
export interface IMetricReading {
  readonly family: IMetricFamily;
  /** Its samples, a list read whole as the application reads its state, and left as it is until the text is written. */
  readonly samples: readonly IMetricSample[];
}

/** What a registry writes its application's samples by. */
export interface IMetricReadings {
  /**
   * Writes `readings` through `writer`, and after them how many samples were left out of each
   * family handed. A reading of a family the registry did not declare is a {@link ProgrammerError}.
   */
  write(readings: readonly IMetricReading[], writer: IExpositionWriter): void;
}

/** A family's samples taken for one exposition: each series' line, and how many were left out. */
interface ITaken {
  leftOut: number;
  /** The lines, each under its series: its name and its labels as they are written. */
  readonly lines: Map<string, string>;
}

/** One reading, its family as it was declared, and what is taken of it. */
interface IHanded {
  readonly declared: IDeclaredFamily;
  readonly samples: readonly (IMetricSample | null | undefined)[];
  readonly taken: ITaken;
}

// constants

const LEFT_OUT = Object.freeze({
  help: 'Samples handed for a family that this exposition leaves out.',
  name: 'bead_exposition_samples_left_out',
  type: 'gauge',
});

// helpers

/** A sample's labels in the order its family declares them; `undefined` when they are not its family's. */
const labelsOf = (
  { labelNames }: IDeclaredFamily,
  labels: Readonly<Record<string, string>>
): [name: string, value: string][] | undefined => {
  if (Object.keys(labels).length !== labelNames.length) {
    return undefined;
  }

  const pairs: [name: string, value: string][] = [];

  for (const name of labelNames) {
    const value = labels[name];

    // ! asked for a string: a label named `constructor` finds the prototype's member where a sample has none
    if (typeof value !== 'string') {
      return undefined;
    }

    pairs.push([name, value]);
  }

  return pairs;
};

/** Whether `value` is one a family of `type` writes; `>=` leaves out a counter's NaN. */
const isWritten = (
  value: number | undefined,
  { type }: Pick<IDeclaredFamily, 'type'>
): value is number => {
  return typeof value === 'number' && (type === 'gauge' || value >= 0);
};

/** Takes a family's samples, each a line through `writer`, or one left out. */
const take = ({ declared, samples, taken }: IHanded, writer: IExpositionWriter): void => {
  for (const sample of samples) {
    // ! asked of the sample itself, its value and its labels: a lookup that finds nothing and a database's
    // row give `undefined` or a string under the declared type
    const value = sample?.value;
    const labels = labelsOf(declared, sample?.labels ?? {});
    const series = labels === undefined ? undefined : writer.seriesOf(declared.name, labels);

    if (series === undefined || !isWritten(value, declared) || taken.lines.has(series)) {
      taken.leftOut += 1;
    } else {
      taken.lines.set(series, writer.lineOf(series, value));
    }
  }
};

// definition

/** The readings of a registry's application, of the families that `families` declared. */
export const createMetricReadings = (families: IMetricFamilies): IMetricReadings => {
  return {
    write: (readings, writer) => {
      const read = new Map<IDeclaredFamily, ITaken>();

      for (const { family, samples } of readings) {
        const declared = families.declaredAs(family);

        if (declared === undefined) {
          throw new ProgrammerError(
            `the metrics registry is handed samples of ${JSON.stringify(family.name)}, a family it did not declare`
          );
        }

        const taken = read.get(declared) ?? { leftOut: 0, lines: new Map<string, string>() };

        read.set(declared, taken);

        take({ declared, samples, taken }, writer);
      }

      const leftOut: string[] = [];
      const ordered = [...read].toSorted(([first], [second]) => {
        return first.name < second.name ? -1 : 1;
      });

      for (const [declared, taken] of ordered) {
        writer.write(declared, [...taken.lines.values()]);
        leftOut.push(
          writer.lineOf(writer.seriesOf(LEFT_OUT.name, [['family', declared.name]]), taken.leftOut)
        );
      }

      writer.write(LEFT_OUT, leftOut);
    },
  };
};
