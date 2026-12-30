import { expect, test } from '@playwright/test';
import type { keeperOf } from '../../model/filter';
import type { metricsViewOf } from '../metrics';
import { loadView } from './page';

test('filters metric rows and their exposition by procedure while keeping unlabelled samples', async ({
  page,
}) => {
  await loadView(page, 'metrics');
  for (const [spec, count] of [
    ['-metrics', 1],
    ['reader', 1],
    ['d(rx)', 2],
    ['e(result)', 2],
  ] as const) {
    await page.evaluate((filter) => {
      const { view } = globalThis as unknown as {
        view: { keeperOf: typeof keeperOf; metricsViewOf: typeof metricsViewOf };
      };
      document.getElementById('root')?.replaceChildren(
        ...view.metricsViewOf({
          sources: [1],
          history: new Map(),
          keeper: view.keeperOf(filter),
          onProcedure: () => {},
          expositions: new Map([
            [
              1,
              [
                'bead_client_call_started_total{rpc_method="1/metrics"} 2',
                'bead_client_call_started_total{rpc_method="1/reader"} 1',
                'hello_connections 3',
              ].join('\n'),
            ],
          ]),
        })
      );
    }, spec);
    await expect(page.locator('tbody tr')).toHaveCount(count);
    await expect(page.locator('.filter-count')).toHaveText(
      `${String(2 - count)} hidden by the filter`
    );
    await expect(page.locator('pre')).toContainText('hello_connections 3');
  }
});

test('says that the page runs another release of Bead, and draws no row, for a text whose series carry no rpc_method', async ({
  page,
}) => {
  await loadView(page, 'metrics');
  const text = 'bead_client_call_started_total{service="1",procedure="read",type="request"} 2';
  await page.evaluate((value) => {
    const { view } = globalThis as unknown as {
      view: { metricsViewOf: typeof metricsViewOf };
    };
    document.getElementById('root')?.replaceChildren(
      ...view.metricsViewOf({
        sources: [1],
        expositions: new Map([[1, value]]),
        history: new Map(),
        onProcedure: () => {},
      })
    );
  }, text);

  await expect(page.locator('tbody tr')).toHaveCount(0);
  await expect(page.locator('.note:not(.filter-count)')).toHaveText(
    'This source runs another release of Bead, whose metrics this extension does not read.'
  );
  await expect(page.locator('pre')).toHaveText(text);
});

test('names a source as the panel does, and says what gives it metrics when it has none', async ({
  page,
}) => {
  await loadView(page, 'metrics');
  await page.evaluate(() => {
    const { view } = globalThis as unknown as {
      view: { metricsViewOf: typeof metricsViewOf };
    };
    document.getElementById('root')?.replaceChildren(
      ...view.metricsViewOf({
        sources: [1],
        expositions: new Map([[1, null]]),
        history: new Map(),
        nameOf: () => {
          return 'greeter';
        },
        onProcedure: () => {},
      })
    );
  });

  await expect(page.locator('h2')).toContainText('greeter');
  await expect(page.locator('.note:not(.filter-count)')).toHaveText(
    "No metrics to read here: give a page's client a metricsRegistry, or a debugging point's source an exposition."
  );
});
