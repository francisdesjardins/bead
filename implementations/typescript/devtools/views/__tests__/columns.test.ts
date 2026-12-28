import { expect, type Page, test } from '@playwright/test';
import type { ColumnWidths, resizeColumns, widthsOf, widthsTextOf } from '../columns';
import { loadView } from './page';

interface IView {
  resizeColumns: typeof resizeColumns;
  widthsOf: typeof widthsOf;
  widthsTextOf: typeof widthsTextOf;
}

const LONG = 'an outcome far longer than the room its column has, '.repeat(6);

/** The panel's calls table, a row in it, its columns resized, and each width told kept in `told`. */
const openTable = async (page: Page, widths: ColumnWidths = {}): Promise<void> => {
  await page.setViewportSize({ height: 600, width: 1600 });
  await loadView(page, 'columns', { scheme: 'dark' });
  await page.evaluate(
    ({ long, start }) => {
      const table = document.querySelector<HTMLTableElement>('#calls-table');
      const told: ColumnWidths[] = [];

      if (table === null) {
        throw new Error('the panel has no calls table');
      }

      const [body] = table.tBodies;

      if (body === undefined) {
        throw new Error('the calls table has no body');
      }

      body.innerHTML = `<tr class="call"><td></td><td>#1</td><td class="name">watchEverythingThereIs</td><td class="mid">request</td><td class="mid">10:00</td><td class="num">4 ms</td><td class="outcome">${long}</td><td class="wide"><div class="wf"></div></td></tr>`;
      Object.assign(globalThis, { told });
      (globalThis as unknown as { view: IView }).view.resizeColumns(table, {
        onWidths: (given) => {
          told.push(given);
        },
        widths: start,
      });
    },
    { long: LONG, start: widths }
  );
};

const gripOf = (page: Page, name: string) => {
  return page.getByRole('separator', { name: `Width of ${name}` });
};

const widthOf = (page: Page, column: string): Promise<number> => {
  return page.locator(`#calls-table th[data-column="${column}"]`).evaluate((heading) => {
    return Math.round(heading.getBoundingClientRect().width);
  });
};

/** Whether a cell shows all it holds. */
const isWhole = (page: Page, cell: string): Promise<boolean> => {
  return page.locator(`#calls ${cell}`).evaluate((element) => {
    return element.scrollWidth <= element.clientWidth;
  });
};

const toldOf = (page: Page): Promise<ColumnWidths[]> => {
  return page.evaluate(() => {
    return (globalThis as unknown as { told: ColumnWidths[] }).told;
  });
};

test('sends a column to its least by Home, its heading whole, and moves it by the arrows', async ({
  page,
}) => {
  await openTable(page);

  const grip = gripOf(page, 'Procedure');

  await grip.press('Home');

  const least = await widthOf(page, 'procedure');

  expect(least).toBeGreaterThanOrEqual(48);
  expect(
    await page.locator('#calls-table th[data-column="procedure"]').evaluate((heading) => {
      const words = document.createRange();

      words.selectNodeContents(heading.firstChild ?? heading);

      const grips = heading.querySelector('.grip')?.getBoundingClientRect();

      return grips !== undefined && words.getBoundingClientRect().right <= grips.left;
    })
  ).toBe(true);
  expect(await isWhole(page, 'td.name')).toBe(false);
  await expect(grip).toHaveAttribute('aria-valuenow', String(least));
  await expect(grip).toHaveAttribute('aria-valuemin', String(least));
  await grip.press('ArrowLeft');
  expect(await widthOf(page, 'procedure')).toBe(least);
  await grip.press('ArrowRight');
  expect(await widthOf(page, 'procedure')).toBe(least + 10);
  expect((await toldOf(page)).at(-1)).toEqual({ procedure: least + 10 });
});

test('fits a column to its widest cell by Enter and by a double click', async ({ page }) => {
  await openTable(page, { procedure: 60 });
  expect(await widthOf(page, 'procedure')).toBeLessThan(100);
  expect(await isWhole(page, 'td.name')).toBe(false);
  await gripOf(page, 'Procedure').press('Enter');
  expect(await isWhole(page, 'td.name')).toBe(true);

  const fitted = await widthOf(page, 'procedure');

  await gripOf(page, 'Procedure').press('Home');
  await gripOf(page, 'Procedure').dblclick();
  expect(await widthOf(page, 'procedure')).toBe(fitted);
});

test('narrows the outcome for the waterfall, and fits it no wider than the list', async ({
  page,
}) => {
  await openTable(page);

  const before = await widthOf(page, 'outcome');
  const table = page.locator('#calls-table');
  const wide = await table.evaluate((element) => {
    return element.getBoundingClientRect().width;
  });

  for (let press = 0; press < 5; press += 1) {
    await gripOf(page, 'Outcome').press('ArrowLeft');
  }

  expect(await widthOf(page, 'outcome')).toBe(before - 50);
  expect(
    await table.evaluate((element) => {
      return element.getBoundingClientRect().width;
    })
  ).toBe(wide);

  await gripOf(page, 'Outcome').press('Enter');

  const room = await page.locator('#list').evaluate((element) => {
    return element.clientWidth;
  });

  expect(await widthOf(page, 'outcome')).toBeGreaterThan(before);
  expect(await widthOf(page, 'outcome')).toBeLessThan(room);
});

test('changes no width by a press that does not move, and tells none', async ({ page }) => {
  await openTable(page);

  const before = await widthOf(page, 'procedure');

  await gripOf(page, 'Procedure').click();
  expect(await widthOf(page, 'procedure')).toBe(before);
  expect(await toldOf(page)).toEqual([]);
});

test('reads back the widths it wrote, a table at a time, and none from a text it did not write', async ({
  page,
}) => {
  await openTable(page);
  expect(
    await page.evaluate(() => {
      const { widthsOf: read, widthsTextOf: write } = (globalThis as unknown as { view: IView })
        .view;
      const text = write({ calls: { call: 60 }, envelopes: { time: 90 } });

      return [
        read(text, 'calls'),
        read(text, 'state'),
        read(null, 'calls'),
        read('{', 'calls'),
        read('null', 'calls'),
        read('{"calls":{"call":"60","type":3,"started":80}}', 'calls'),
      ];
    })
  ).toEqual([{ call: 60 }, {}, {}, {}, {}, { started: 80 }]);
});
