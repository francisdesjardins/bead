// ── Exposition writer ─────────────────────────────────────────────────────────

// The Prometheus text format 0.0.4, as `spec/debugging.md` section 12 writes it: Bead's own families
// and an application's go through the one writer here, which knows neither.

// interfaces

/** A family as its group opens: its name, its help and its type. */
export interface IFamilyHead {
  readonly help: string;
  readonly name: string;
  readonly type: string;
}

/** What writes an exposition's families, each handed whole. */
export interface IExpositionWriter {
  /** A series' line, its value an application's. */
  lineOf(series: string, value: number): string;
  /** A series as it is written, which tells it from another: its name, and its labels in their order. */
  seriesOf(name: string, labels: readonly (readonly [name: string, value: string])[]): string;
  /** The text of every family written, in the order of their names; `''` where none holds a series. */
  text(): string;
  /** Takes a family's lines, each a series; one with none is not written. */
  write(head: IFamilyHead, lines: readonly string[]): void;
}

// helpers

/** A help as 0.0.4 writes one: a lone surrogate as U+FFFD, `\` and line feed escaped. */
const helpOf = (help: string): string => {
  return help.toWellFormed().replaceAll('\\', '\\\\').replaceAll('\n', '\\n');
};

/** An application's value: ECMAScript's own string for a finite double, else 0.0.4's word for it. */
const numberOf = (value: number): string => {
  if (Number.isNaN(value)) {
    return 'NaN';
  }

  return Number.isFinite(value) ? String(value) : value > 0 ? '+Inf' : '-Inf';
};

// definition

/** A label's value as 0.0.4 writes one: a lone surrogate as U+FFFD, `\`, `"` and line feed escaped. */
export const labelValueOf = (value: string): string => {
  return helpOf(value).replaceAll('"', '\\"');
};

/** A writer of one exposition. */
export const createExpositionWriter = (): IExpositionWriter => {
  const groups: { head: IFamilyHead; lines: readonly string[] }[] = [];

  return {
    lineOf: (series, value) => {
      return `${series} ${numberOf(value)}`;
    },
    seriesOf: (name, labels) => {
      const pairs = labels.map(([label, value]) => {
        return `${label}="${labelValueOf(value)}"`;
      });

      return pairs.length === 0 ? name : `${name}{${pairs.join(',')}}`;
    },
    text: () => {
      const written: string[] = [];
      const ordered = groups.toSorted((first, second) => {
        return first.head.name < second.head.name ? -1 : 1;
      });

      for (const { head, lines } of ordered) {
        written.push(
          `# HELP ${head.name} ${helpOf(head.help)}`,
          `# TYPE ${head.name} ${head.type}`
        );

        // ! one by one: a family holds hundreds of thousands of lines, past what a call takes as arguments
        for (const line of lines) {
          written.push(line);
        }
      }

      return written.length === 0 ? '' : `${written.join('\n')}\n`;
    },
    write: (head, lines) => {
      if (lines.length > 0) {
        groups.push({ head, lines });
      }
    },
  };
};
