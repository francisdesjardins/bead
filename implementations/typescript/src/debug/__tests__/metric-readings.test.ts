// ── Metric readings ───────────────────────────────────────────────────────────

// What an exposition does with the samples an application hands it, past what `spec/metrics.json`
// plays on every side.

// dependencies

import { expect, test } from '@playwright/test';
import { ProgrammerError } from '../../transport/errors';
import { createMetricsRegistry } from '../metrics-registry';

// definition

// debugging 7.9
test('keeps nothing of the samples handed to an exposition', () => {
  const registry = createMetricsRegistry();
  const reachable = registry.declareGauge('sector_reachable', {
    help: 'Whether the sector answers.',
    labelNames: ['sector'],
  });
  const linesOf = (sectors: readonly string[]): string[] => {
    const samples = sectors.map((sector) => {
      return { labels: { sector }, value: 1 };
    });

    return registry
      .exposition([{ family: reachable, samples }])
      .text.split('\n')
      .filter((line) => {
        return line.startsWith('sector_reachable{');
      });
  };

  expect(linesOf(['north', 'south'])).toEqual([
    'sector_reachable{sector="north"} 1',
    'sector_reachable{sector="south"} 1',
  ]);
  expect(linesOf(['south'])).toEqual(['sector_reachable{sector="south"} 1']);
  expect(registry.exposition().text).toBe('');
});

// debugging 7.9
test('writes every series of a family, whatever ceiling its registry has on procedures', () => {
  const registry = createMetricsRegistry({ maximumProcedures: 1 });
  const alarm = registry.declareGauge('sector_alarm', { help: 'An alarm.', labelNames: ['id'] });
  const samples = Array.from({ length: 1_026 }, (_, id) => {
    return { labels: { id: String(id) }, value: 1 };
  });
  const { text } = registry.exposition([{ family: alarm, samples }]);

  expect(text.match(/^sector_alarm\{/gm)).toHaveLength(1_026);
  expect(text).toContain('bead_exposition_samples_left_out{family="sector_alarm"} 0\n');
});

// debugging 12.8
test('refuses a reading of a family another registry declared, naming it', () => {
  const options = { help: 'What waits.' };
  const registry = createMetricsRegistry();
  const elsewhere = createMetricsRegistry().declareGauge('app_waiting', options);

  registry.declareGauge('app_waiting', options);

  expect(() => {
    registry.exposition([{ family: elsewhere, samples: [{ value: 1 }] }]);
  }).toThrow(
    new ProgrammerError(
      'the metrics registry is handed samples of "app_waiting", a family it did not declare'
    )
  );
});

// debugging 12.4
test("writes a lone surrogate in a help and in a label's value as U+FFFD, and leaves out the second of two samples it makes one", () => {
  const registry = createMetricsRegistry();
  const waiting = registry.declareGauge('app_waiting', {
    help: 'What \uD800 waits.',
    labelNames: ['queue'],
  });
  const samples = ['a\uD800', 'a\uDC00', 'a\u{1F331}'].map((queue, value) => {
    return { labels: { queue }, value };
  });

  expect(registry.exposition([{ family: waiting, samples }]).text.split('\n')).toEqual([
    '# HELP app_waiting What \uFFFD waits.',
    '# TYPE app_waiting gauge',
    'app_waiting{queue="a\uFFFD"} 0',
    'app_waiting{queue="a\u{1F331}"} 2',
    '# HELP bead_exposition_samples_left_out Samples handed for a family that this exposition leaves out.',
    '# TYPE bead_exposition_samples_left_out gauge',
    'bead_exposition_samples_left_out{family="app_waiting"} 1',
    '',
  ]);
});

// debugging 12.9
test('leaves out and counts a sample that is none, whose value is no number or whose label is no string, and writes the others', () => {
  const registry = createMetricsRegistry();
  const humidity = registry.declareGauge('app_humidity', { help: 'Read.', labelNames: ['at'] });
  const lost = registry.declareCounter('app_lost_total', { help: 'Lost.', labelNames: ['at'] });
  const waiting = registry.declareGauge('app_waiting', { help: 'What waits.' });
  // what a lookup, a driver's row and a parsed document give under a type that says otherwise
  const values = [undefined, null, '42', 42n, 0.63] as unknown as number[];
  const samples = values.map((value, at) => {
    return { labels: { at: String(at) }, value };
  });
  const missing = [undefined, null] as unknown as { value: number }[];
  const unnamed = [{ at: undefined }, { at: null }, { at: 5 }, null].map((labels) => {
    return { labels, value: 1 };
  }) as unknown as { labels: Record<string, string>; value: number }[];
  // no labels at all, as a family that declares none takes them
  const bare = [{ labels: null, value: 3 }] as unknown as { value: number }[];

  expect(
    registry
      .exposition([
        { family: humidity, samples },
        { family: lost, samples },
        { family: humidity, samples: unnamed },
        // a sample looked up by a name, and not found
        { family: lost, samples: missing },
        { family: waiting, samples: bare },
      ])
      .text.split('\n')
      .filter((line) => {
        return line !== '' && !line.startsWith('#');
      })
  ).toEqual([
    'app_humidity{at="4"} 0.63',
    'app_lost_total{at="4"} 0.63',
    'app_waiting 3',
    'bead_exposition_samples_left_out{family="app_humidity"} 8',
    'bead_exposition_samples_left_out{family="app_lost_total"} 6',
    'bead_exposition_samples_left_out{family="app_waiting"} 0',
  ]);
});

test('takes constructor for the name of a label as any other, and leaves out a sample that does not give it', () => {
  const registry = createMetricsRegistry();
  const built = registry.declareGauge('app_built', { help: 'Built.', labelNames: ['constructor'] });
  const samples = [
    { labels: { constructor: 'a' }, value: 1 },
    { labels: { other: 'b' }, value: 2 },
  ] as unknown as { labels: Record<string, string>; value: number }[];
  const { text } = registry.exposition([{ family: built, samples }]);

  expect(text).toContain('app_built{constructor="a"} 1\n');
  expect(text).toContain('bead_exposition_samples_left_out{family="app_built"} 1\n');
});
