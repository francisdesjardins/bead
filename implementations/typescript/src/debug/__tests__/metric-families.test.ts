// ── Metric families ───────────────────────────────────────────────────────────

// How a family an application declares is refused, in a sentence of the TypeScript side's own.
// `spec/metrics.json` holds each reason, and the order they are asked in.

// dependencies

import { expect, test } from '@playwright/test';
import { ProgrammerError } from '../../transport/errors';
import { createMetricsRegistry } from '../metrics-registry';

// definition

// debugging 7.8
test('refuses a family as it is declared, in a sentence that names it, its labels and its reason, declaring nothing', () => {
  const registry = createMetricsRegistry();

  expect(() => {
    registry.declareCounter('app_"lost"', { help: 'What was lost.', labelNames: ['queue'] });
  }).toThrow(
    new ProgrammerError(
      'the metrics registry is given the counter "app_\\"lost\\"", its labels ["queue"]: not a family name'
    )
  );
  expect(() => {
    registry.declareGauge('app_waiting', { help: 'What waits.', labelNames: ['le'] });
  }).toThrow(
    new ProgrammerError(
      'the metrics registry is given the gauge "app_waiting", its labels ["le"]: not a label name'
    )
  );

  const waiting = registry.declareGauge('app_waiting', { help: 'What waits.' });

  expect(registry.exposition([{ family: waiting, samples: [{ value: 1 }] }]).text).toContain(
    '# HELP app_waiting What waits.\n# TYPE app_waiting gauge\napp_waiting 1\n'
  );
});

// debugging 7.8
test('refuses a family whose help or whose label is no string, as a lookup that finds nothing gives one', () => {
  const registry = createMetricsRegistry();
  const texts: Record<string, string> = {};
  const missing = texts['app_waiting'] as string;

  expect(() => {
    registry.declareGauge('app_waiting', { help: missing });
  }).toThrow(/: no help$/);
  expect(() => {
    registry.declareGauge('app_waiting', { help: 'What waits.', labelNames: [missing] });
  }).toThrow(/: not a label name$/);
  expect(registry.declareGauge('app_waiting', { help: 'What waits.' }).name).toBe('app_waiting');
});

test('keeps the labels a family was declared with, whatever becomes of the list it was given', () => {
  const registry = createMetricsRegistry();
  const labelNames = ['queue'];
  const waiting = registry.declareGauge('app_waiting', { help: 'What waits.', labelNames });

  labelNames.push('at');

  expect(
    registry.exposition([{ family: waiting, samples: [{ labels: { queue: 'a' }, value: 1 }] }]).text
  ).toContain('app_waiting{queue="a"} 1\n');
});
