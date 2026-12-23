// ── A time axis ───────────────────────────────────────────────────────────────

// The ticks that mark a span of time in the Timeline and the waterfall, each a round step of 1, 2 or
// 5 times a power of ten milliseconds, as many as the width reads.

// interfaces

/** A span of time, in milliseconds since the epoch. */
export interface ISpan {
  from: number;
  to: number;
}

// constants

/** The ticks an axis aims at. */
const TICKS = 8;

// definition

/** The round step between two ticks across `span`: 1, 2 or 5 times a power of ten milliseconds. */
export const tickStepOf = (span: ISpan): number => {
  const rough = Math.max(span.to - span.from, 1) / TICKS;
  const power = 10 ** Math.floor(Math.log10(rough));

  return (
    [1, 2, 5, 10]
      .map((factor) => {
        return factor * power;
      })
      .find((step) => {
        return step >= rough;
      }) ?? 10 * power
  );
};

/** The ticks across `span`, each a multiple of its step, in milliseconds after its start. */
export const ticksOf = (span: ISpan): number[] => {
  const step = tickStepOf(span);
  const ticks: number[] = [];

  for (let tick = 0; tick <= span.to - span.from; tick += step) {
    ticks.push(tick);
  }

  return ticks;
};
