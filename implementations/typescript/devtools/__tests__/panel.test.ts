import { expect, test, type Page } from '@playwright/test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EnvelopeKind } from '../../src/envelope/constants';
import { writeEnvelope } from '../../src/envelope/envelope';
import {
  auditPage,
  EACH_SCHEME,
  EACH_WIDTH,
  ONCE,
  reportOf,
  type IViolation,
} from '../../../../tools/check-a11y.mjs';
import type { ActivityRecord, BackgroundMessage } from '../messages';
import type { ILog } from '../model/log';
import { assertBuilt, EXTENSION } from './fixtures';
import { IDS, PEER_FAILURE, REFUSED_INVALID, T0, TRAFFIC, TRAFFIC_HEARD_LATE } from './traffic';

// interfaces

/** What the fake DevTools API keeps, on the panel's page. */
interface IFake {
  deliver: (message: BackgroundMessage) => void;
  // the background's end gone, its disconnect told with `runtime.lastError` set meanwhile
  drop: (error: string) => void;
  lastErrorReads: number;
  finish: (entry: object) => void;
  opened: [url: string, line: number][];
  posted: unknown[];
  reloads: number;
}

// types

/** DevTools' themes, as `chrome.devtools.panels.themeName` names them. */
type ThemeName = (typeof THEMES)[number];

/** The three schemes a root declaration answers to: none, dark as a script chose it, the system's. */
type Scheme = (typeof SCHEMES)[number];

/** What a surface's sheets declare: each scheme's root tokens, and what any other rule declares. */
interface IDeclared {
  local: Set<string>;
  roots: Record<Scheme, Map<string, string>>;
  unread: string[];
}

// constants

const THEMES = Object.freeze(['dark', 'default'] as const);

const SCHEMES = Object.freeze(['light', 'chosen', 'system'] as const);

/** The root's selector in each scheme, its quotes as the sheets write them, and the system's query. */
const ROOT_OF = Object.freeze({
  chosen: ":root[data-color-scheme='dark']",
  light: ':root',
  system: ':root:not([data-color-scheme])',
});
const SYSTEM_DARK = '@media (prefers-color-scheme: dark)';

/** A selected tab and another, in the views' bar and in a call's. */
const TAB_PAIRS = Object.freeze([
  ['[data-tab="calls"]', '[data-tab="state"]'],
  ['[data-detail="overview"]', '[data-detail="payload"]'],
] as const);

// helpers

const encoder = new TextEncoder();

/** The panel, on a page of its own, over a fake of what DevTools and the runtime give it. */
const openPanel = async (
  page: Page,
  { themeName = 'dark' }: { themeName?: ThemeName } = {}
): Promise<void> => {
  await assertBuilt();
  await page.addInitScript((theme) => {
    const listeners = {
      disconnect: [] as ((port: unknown) => void)[],
      finished: [] as ((entry: unknown) => void)[],
      message: [] as ((message: unknown) => void)[],
    };
    const eventOf = (list: ((value: never) => void)[]) => {
      return {
        addListener: (listener: (value: never) => void) => {
          list.push(listener);
        },
        removeListener: () => {},
      };
    };
    let lastError: { message: string } | undefined;
    const fake: IFake = {
      deliver: (message) => {
        for (const listener of listeners.message) {
          listener(message);
        }
      },
      drop: (error) => {
        lastError = { message: error };
        for (const listener of listeners.disconnect) {
          listener({});
        }
        lastError = undefined;
      },
      lastErrorReads: 0,
      finish: (entry) => {
        for (const listener of listeners.finished) {
          listener(entry);
        }
      },
      opened: [],
      posted: [],
      reloads: 0,
    };

    Object.assign(globalThis, {
      chrome: {
        devtools: {
          inspectedWindow: {
            reload: () => {
              fake.reloads += 1;
            },
            tabId: 7,
          },
          network: { onRequestFinished: eventOf(listeners.finished) },
          panels: {
            create: () => {},
            openResource: (url: string, line: number) => {
              fake.opened.push([url, line]);
            },
            themeName: theme,
          },
        },
        runtime: {
          connect: ({ name }: { name: string }) => {
            return {
              disconnect: () => {},
              name,
              onDisconnect: eventOf(listeners.disconnect),
              onMessage: eventOf(listeners.message),
              postMessage: (message: unknown) => {
                fake.posted.push(message);
              },
            };
          },
          getURL: (path: string) => {
            return `chrome-extension://fake/${path}`;
          },
          id: 'fake',
          get lastError() {
            fake.lastErrorReads += 1;

            return lastError;
          },
          onConnect: eventOf([]),
        },
      },
      fake,
    });
  }, themeName);
  await page.goto(pathToFileURL(join(EXTENSION, 'panel.html')).href);
};

const deliver = async (page: Page, message: BackgroundMessage): Promise<void> => {
  await page.evaluate((delivered) => {
    (globalThis as unknown as { fake: IFake }).fake.deliver(delivered);
  }, message);
};

const fakeOf = (page: Page): Promise<IFake> => {
  return page.evaluate(() => {
    const { fake } = globalThis as unknown as { fake: IFake };

    return { ...fake, deliver: undefined, drop: undefined, finish: undefined } as unknown as IFake;
  });
};

/** The panel, its page connected, a client announced, and the traffic heard. */
const openWithTraffic = async (
  page: Page,
  options: { themeName?: ThemeName } = {}
): Promise<void> => {
  await openPanel(page, options);
  await deliver(page, { type: 'page-connected' });
  await deliver(page, { sources: [{ id: 1, protocol: 1, side: 'client' }], type: 'sources' });
  await deliver(page, { dropped: 0, records: [...TRAFFIC], type: 'records' });
};

const rowOf = (page: Page, name: string) => {
  return page.locator('#calls tr.call', { hasText: name });
};

/** What tells a tab's state apart: its text's colour, its tint and its underline. */
const lookOf = (page: Page, selector: string) => {
  return page.locator(selector).evaluate((element) => {
    const style = getComputedStyle(element);

    return { color: style.color, tint: style.backgroundColor, underline: style.borderBottomColor };
  });
};

/** Where a focused element's outline falls: inside its box when its offset takes its width back. */
const outlineOf = (page: Page, selector: string) => {
  return page.locator(selector).evaluate((element) => {
    const style = getComputedStyle(element);

    return {
      isFocusVisible: element.matches(':focus-visible'),
      isInside: Number.parseFloat(style.outlineOffset) + Number.parseFloat(style.outlineWidth) <= 0,
      style: style.outlineStyle,
    };
  });
};

/** The WCAG 2 contrast of an element's text over its tint, laid on the panel's paper. */
const contrastOf = (page: Page, selector: string): Promise<number> => {
  return page.locator(selector).evaluate((element) => {
    const channelsOf = (color: string): number[] => {
      return (color.match(/[\d.]+/gu) ?? []).map(Number);
    };
    const luminanceOf = (rgb: number[]): number => {
      const [red = 0, green = 0, blue = 0] = rgb.map((value) => {
        const share = value / 255;

        return share <= 0.039_28 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
      });

      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    const [red = 0, green = 0, blue = 0, alpha = 1] = channelsOf(
      getComputedStyle(element).backgroundColor
    );
    const paper = channelsOf(getComputedStyle(document.body).backgroundColor);
    const ground = [red, green, blue].map((value, at) => {
      return value * alpha + (paper[at] ?? 0) * (1 - alpha);
    });
    const [lighter = 0, darker = 0] = [
      luminanceOf(channelsOf(getComputedStyle(element).color).slice(0, 3)),
      luminanceOf(ground),
    ].sort((one, other) => {
      return other - one;
    });

    return (lighter + 0.05) / (darker + 0.05);
  });
};

/** The viewport made `width` by `height`, once the panel has laid itself out again. */
const resize = async (page: Page, { height, width }: { height: number; width: number }) => {
  await page.setViewportSize({ height, width });
  await page.evaluate(() => {
    // a resize is dispatched before the next frame's callbacks: two frames see it handled
    return new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          resolve();
        });
      });
    });
  });
};

/** Whether an element shows all it holds across, with nothing to scroll sideways. */
const isWholeOf = (page: Page, selector: string): Promise<boolean> => {
  return page
    .locator(selector)
    .first()
    .evaluate((element) => {
      return element.scrollWidth <= element.clientWidth;
    });
};

/** Whether each tab, focused, is wholly within its bar. */
const isEveryTabInSightAsFocused = (page: Page): Promise<boolean> => {
  return page.evaluate(() => {
    return [...document.querySelectorAll<HTMLElement>('[role="tab"]')].every((tab) => {
      tab.focus();

      const bar = (tab.parentElement as HTMLElement).getBoundingClientRect();
      const box = tab.getBoundingClientRect();

      return box.left >= bar.left - 0.5 && box.right <= bar.right + 0.5;
    });
  });
};

/** The call rows the list shows whole. */
const rowsShownOf = (page: Page): Promise<number> => {
  return page.evaluate(() => {
    const list = document.getElementById('list')?.getBoundingClientRect();

    return [...document.querySelectorAll('#calls tr.call')].filter((row) => {
      const box = row.getBoundingClientRect();

      return list !== undefined && box.top >= list.top && box.bottom <= list.bottom + 0.5;
    }).length;
  });
};

/** Where the detail sits against the list, and each side's size along the split, in pixels. */
const splitOf = (page: Page) => {
  return page.evaluate(() => {
    const list = document.getElementById('list')?.getBoundingClientRect();
    const detail = document.querySelector('.detail')?.getBoundingClientRect();

    if (list === undefined || detail === undefined) {
      return { detail: 0, list: 0, placement: 'none' };
    }

    const isRight = detail.left >= list.right;

    return {
      detail: isRight ? detail.width : detail.height,
      list: isRight ? list.width : list.height,
      placement: isRight ? 'right' : detail.top >= list.bottom ? 'bottom' : 'none',
    };
  });
};

const placementOf = async (page: Page): Promise<string> => {
  return (await splitOf(page)).placement;
};

/** The splitter's value and its limits, as its ARIA attributes say. */
const splitterOf = (page: Page) => {
  return page.locator('#splitter').evaluate((splitter) => {
    return {
      max: Number(splitter.getAttribute('aria-valuemax')),
      min: Number(splitter.getAttribute('aria-valuemin')),
      now: Number(splitter.getAttribute('aria-valuenow')),
      orientation: splitter.getAttribute('aria-orientation'),
    };
  });
};

/** Bytes as text whose every character is one of them, as DevTools may give a request's body. */
const latin1Of = (bytes: Uint8Array): string => {
  return String.fromCharCode(...bytes);
};

/** A sheet's top-level blocks, each its prelude and its body, its comments gone. */
const blocksOf = (sheet: string): { body: string; prelude: string }[] => {
  const text = sheet.replaceAll(/\/\*[\s\S]*?\*\//gu, '');
  const blocks: { body: string; prelude: string }[] = [];
  let depth = 0;
  let opened = 0;
  let after = 0;

  for (const { index } of text.matchAll(/[{}]/gu)) {
    if (text[index] === '{') {
      if (depth === 0) {
        opened = index;
      }
      depth += 1;
    } else {
      depth -= 1;
      if (depth === 0) {
        const prelude = text.slice(after, opened).split(';').at(-1) ?? '';

        blocks.push({ body: text.slice(opened + 1, index), prelude: prelude.trim() });
        after = index + 1;
      }
    }
  }

  return blocks;
};

/** Each rule of a sheet that declares a custom property: its query, its selector, what it declares. */
const rulesOf = (
  sheet: string,
  query = ''
): { declarations: [name: string, value: string][]; query: string; selector: string }[] => {
  return blocksOf(sheet).flatMap(({ body, prelude }) => {
    if (prelude.startsWith('@media')) {
      return rulesOf(body, prelude.replaceAll(/\s+/gu, ' '));
    }
    const declarations = [...body.matchAll(/(--[\w-]+)\s*:\s*([^;]*)/gu)].map(
      ([, name = '', value = '']): [name: string, value: string] => {
        return [name, value.replaceAll(/\s+/gu, ' ').trim()];
      }
    );

    if (prelude.startsWith('@') || declarations.length === 0) {
      return [];
    }

    return [
      { declarations, query, selector: prelude.replaceAll('"', "'").replaceAll(/\s+/gu, ' ') },
    ];
  });
};

/** What a surface's sheets declare, read in their order: the root's by scheme, the rest as local. */
const declaredOf = (sheets: readonly string[]): IDeclared => {
  const declared: IDeclared = {
    local: new Set(),
    roots: { chosen: new Map(), light: new Map(), system: new Map() },
    unread: [],
  };

  for (const { declarations, query, selector } of sheets.flatMap((sheet) => {
    return rulesOf(sheet);
  })) {
    const scheme = SCHEMES.find((each) => {
      return selector === ROOT_OF[each] && query === (each === 'system' ? SYSTEM_DARK : '');
    });

    if (scheme !== undefined) {
      for (const [name, value] of declarations) {
        declared.roots[scheme].set(name, value);
      }
    } else if (selector.startsWith(':root') && (selector !== ':root' || query === SYSTEM_DARK)) {
      // a root this reading does not place in a scheme would answer for it unseen
      declared.unread.push(`${query} ${selector}`.trim());
    } else {
      // a rule's own, or the root's under a query of the width, drawn with where it holds
      for (const [name] of declarations) {
        declared.local.add(name);
      }
    }
  }

  return declared;
};

/** The root's tokens in a scheme: the light ones, under the dark ones that answer to it. */
const rootTokensOf = (declared: IDeclared, scheme: Scheme): Map<string, string> => {
  return new Map([...declared.roots.light, ...(scheme === 'light' ? [] : declared.roots[scheme])]);
};

/** A token's colour in a scheme, `var()` followed to the value it names, as its channels. */
const channelsOf = (tokens: Map<string, string>, name: string): number[] | undefined => {
  let value = tokens.get(name);

  while (value?.startsWith('var(--') === true) {
    value = tokens.get(value.slice('var('.length, -1));
  }

  const hex = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/iu.exec(value ?? '');

  return hex?.slice(1).map((channel) => {
    return Number.parseInt(channel, 16);
  });
};

/** The WCAG 2 contrast of two opaque colours, by their channels. */
const contrastBetween = (color: number[], ground: number[]): number => {
  const luminanceOf = (rgb: number[]): number => {
    const [red = 0, green = 0, blue = 0] = rgb.map((value) => {
      const share = value / 255;

      return share <= 0.040_45 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
    });

    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [darker = 0, lighter = 0] = [luminanceOf(color), luminanceOf(ground)].toSorted(
    (one, other) => {
      return one - other;
    }
  );

  return (lighter + 0.05) / (darker + 0.05);
};

/** The custom properties a text draws with. */
const usedIn = (text: string): string[] => {
  return [...text.matchAll(/var\((--[\w-]+)/gu)].map(([, name = '']) => {
    return name;
  });
};

/** The sheets an HTML page holds: its `<style>` elements, and each `style` attribute as a rule. */
const stylesOf = (html: string): string[] => {
  return [
    ...[...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gu)].map(([, sheet = '']) => {
      return sheet;
    }),
    ...[...html.matchAll(/\sstyle="([^"]*)"/gu)].map(([, declarations = '']) => {
      return `[style] { ${declarations} }`;
    }),
  ];
};

/**
 * The surfaces Bead's skin paints, each its sheets in the order the browser reads them and every
 * text that draws with them: the demo as its page links them, and the page and its not-found page
 * as the page's build writes them.
 */
const skinnedSurfacesOf = async (): Promise<
  { name: string; sheets: string[]; texts: string[] }[]
> => {
  const devtools = new URL('../', import.meta.url);
  const demo = new URL('../demo/', devtools);
  const site = new URL('../../../site/dist/', devtools);
  const page = await readFile(new URL('index.html', demo), 'utf8');
  const linked = await Promise.all(
    [...page.matchAll(/<link rel="stylesheet" href="(skin\/[^"]+)"/gu)].map(([, href = '']) => {
      return readFile(new URL(`../${href}`, devtools), 'utf8');
    })
  );
  const scripts = await Promise.all(
    (await readdir(demo))
      .filter((name) => {
        return name.endsWith('.ts');
      })
      .map((name) => {
        return readFile(new URL(name, demo), 'utf8');
      })
  );
  const built = await Promise.all(
    ['index.html', '404.html'].map((name) => {
      return readFile(new URL(name, site), 'utf8');
    })
  );

  return [
    {
      name: 'the demo',
      sheets: [...linked, ...stylesOf(page)],
      texts: [...linked, page, ...scripts],
    },
    ...['the page', 'the not-found page'].map((name, index) => {
      const html = built[index] ?? '';

      return { name, sheets: stylesOf(html), texts: [html] };
    }),
  ];
};

// definition

test.describe('the panel', () => {
  test("defines every custom property its styles and its views draw with, on the skin's two base sheets or its own skin", async () => {
    const devtools = new URL('../', import.meta.url);
    const read = (path: string): Promise<string> => {
      return readFile(new URL(path, devtools), 'utf8');
    };
    const views = (await readdir(new URL('views/', devtools))).filter((name) => {
      return name.endsWith('.ts');
    });
    const sheets = await Promise.all(
      ['panel.html', '../skin/tokens.system.css', '../skin/tokens.skin.base.css'].map(read)
    );
    const scripts = await Promise.all(
      [
        'panel.ts',
        ...views.map((name) => {
          return `views/${name}`;
        }),
      ].map(read)
    );
    const defined = new Set(
      sheets.flatMap((text) => {
        return [...text.matchAll(/(--[\w-]+)\s*:/gu)].map(([, name]) => {
          return name;
        });
      })
    );
    const undefinedOnes = [...sheets, ...scripts]
      .flatMap((text) => {
        return [...text.matchAll(/var\((--[\w-]+)/gu)].map(([, name]) => {
          return name;
        });
      })
      .filter((name) => {
        return !defined.has(name);
      });

    expect([...new Set(undefinedOnes)]).toEqual([]);
  });

  test("defines every custom property the demo, the page and the not-found page draw with, in each scheme, the dark a script chose and the system's alike", async () => {
    for (const { name, sheets, texts } of await skinnedSurfacesOf()) {
      const declared = declaredOf(sheets);
      const used = [...new Set(texts.flatMap(usedIn))];

      expect.soft(declared.unread, `${name}: a root in no scheme`).toEqual([]);
      for (const scheme of SCHEMES) {
        const tokens = rootTokensOf(declared, scheme);

        expect
          .soft(
            used.filter((token) => {
              return !tokens.has(token) && !declared.local.has(token);
            }),
            `${name}: undefined in the ${scheme} scheme`
          )
          .toEqual([]);
      }

      // * a page whose script has not run, or never runs, is dark by the system's query alone
      const chosen = rootTokensOf(declared, 'chosen');
      const system = rootTokensOf(declared, 'system');

      expect
        .soft(
          [...new Set([...chosen.keys(), ...system.keys()])].filter((token) => {
            return chosen.get(token) !== system.get(token);
          }),
          `${name}: dark as chosen and as the system's apart`
        )
        .toEqual([]);
    }
  });

  test("colours code at 4.5:1 or more on a card and on an inset, in each scheme, wherever Bead's skin paints", async () => {
    for (const { name, sheets } of await skinnedSurfacesOf()) {
      const declared = declaredOf(sheets);

      for (const scheme of SCHEMES) {
        const tokens = rootTokensOf(declared, scheme);

        for (const kind of ['comment', 'keyword', 'number', 'string']) {
          for (const ground of ['--app-paper', '--raised']) {
            const said = `${name}, ${scheme}: --tok-${kind} on ${ground}`;
            const color = channelsOf(tokens, `--tok-${kind}`);
            const under = channelsOf(tokens, ground);

            expect.soft(color, `${said}, a colour`).toBeDefined();
            expect.soft(under, `${said}, a ground`).toBeDefined();
            expect
              .soft(contrastBetween(color ?? [], under ?? []), said)
              .toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }
  });

  test('holds every view and each tab of a call to WCAG 2.2 AA, in both themes, at 1280 and 390 px', async ({
    page,
  }) => {
    test.setTimeout(600_000);

    const found: IViolation[] = [];

    for (const themeName of THEMES) {
      await openWithTraffic(page, { themeName });

      for (const width of [1280, 390]) {
        await resize(page, { height: 800, width });

        for (const tab of ['calls', 'timeline', 'state', 'metrics', 'broker', 'wire']) {
          await page.click(`[data-tab="${tab}"]`);
          found.push(
            ...(await auditPage(page, {
              label: `${tab}, ${themeName}, ${String(width)} px`,
              checks: themeName === THEMES[0] ? EACH_WIDTH : EACH_SCHEME,
            }))
          );
        }

        await page.click('[data-tab="calls"]');
        await rowOf(page, 'whoami').click();

        for (const detail of ['overview', 'payload', 'exchange', 'trace', 'diff']) {
          const button = page.locator(`[data-detail="${detail}"]`);

          // * a call shows the tabs its records give it
          if (await button.isVisible()) {
            await button.click();
            found.push(
              ...(await auditPage(page, {
                label: `a call's ${detail}, ${themeName}, ${String(width)} px`,
                checks: themeName === THEMES[0] ? EACH_WIDTH : EACH_SCHEME,
              }))
            );
          }
        }
      }

      // ! a panel is pointed at by a mouse: a finger's 44 px is the page's and the demo's floor
      if (themeName === THEMES[0]) {
        found.push(...(await auditPage(page, { label: `a call, ${themeName}`, checks: ONCE })));
      }
    }

    expect(reportOf(found)).toEqual([]);
  });

  test("greets the background with its tab, follows DevTools' theme, and reads the registries as its Metrics view opens", async ({
    page,
  }) => {
    await openPanel(page);

    expect((await fakeOf(page)).posted).toEqual([{ tabId: 7, type: 'panel' }]);
    expect(
      await page.evaluate(() => {
        return document.documentElement.dataset['colorScheme'];
      })
    ).toBe('dark');

    await page.click('[data-tab="metrics"]');
    await expect
      .poll(async () => {
        return (await fakeOf(page)).posted;
      })
      .toContainEqual({ type: 'read-expositions' });
  });

  test('says why it shows nothing yet, and reloads the page it inspects', async ({ page }) => {
    await openPanel(page);

    await expect(page.locator('#empty')).toContainText('No Bead client on this page yet.');
    await expect(page.locator('#empty')).toContainText('devtools: false');
    await page.click('#empty button');
    expect((await fakeOf(page)).reloads).toBe(1);
  });

  test("shows Bead's mascot listening, still, while no client announced itself, and lets it go as the first one does", async ({
    page,
  }) => {
    await openPanel(page);

    const calls = page.locator('#empty svg.bead-moon');

    await expect(calls).toHaveAttribute('data-face', 'listening');
    await expect(calls).toHaveAttribute('aria-hidden', 'true'); // still: nothing on the panel moves it, nor any button of its own
    expect(await page.locator('.bead-mascot').count()).toBe(0);

    await page.click('[data-tab="metrics"]');
    await expect(page.locator('#metrics svg.bead-moon')).toHaveAttribute('data-face', 'listening');

    await deliver(page, { sources: [{ id: 1, protocol: 1, side: 'client' }], type: 'sources' });
    await expect(page.locator('#metrics svg.bead-moon')).toHaveCount(0);
    await page.click('[data-tab="calls"]');
    await expect(calls).toHaveCount(0);
  });

  test('opens filter syntax without changing the filter, dismisses it, and keeps it inside a narrow panel', async ({
    page,
  }) => {
    await page.setViewportSize({ height: 600, width: 400 });
    await openWithTraffic(page);
    await page.fill('#filter', 'whoami');

    const button = page.getByRole('button', { name: 'Filter syntax' });
    const help = page.locator('#filter-help');

    await button.click();
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await expect(help).toBeVisible();
    await expect(help).toContainText('d(rx)');
    await expect(page.locator('#filter')).toHaveValue('whoami');
    await expect(rowOf(page, 'whoami')).toBeVisible();

    const box = await help.boundingBox();

    expect(box).not.toBeNull();
    expect(box?.x).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(400);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(600);

    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(button).toBeFocused();
    await button.click();
    await page.keyboard.press('/');
    await expect(help).toBeHidden();
    await expect(page.locator('#filter')).toBeFocused();
    await button.click();
    await page.locator('#filter').click();
    await expect(help).toBeHidden();
    await button.click();
    await page.locator('#filter').focus();
    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();
    await expect(page.locator('#filter')).toBeFocused();
    await expect(page.locator('#filter')).toHaveValue('whoami');
  });

  test('keeps its filter syntax open while focus stays in the field or the help, and closes it as focus leaves', async ({
    page,
  }) => {
    await openWithTraffic(page);

    const button = page.getByRole('button', { name: 'Filter syntax' });
    const help = page.locator('#filter-help');

    await button.click();
    await page.locator('#filter').focus();
    await expect(help).toBeVisible();
    await help.click();
    await expect(help).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(help).toBeHidden();
    await expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  test('stands every control and group of its bars at one height, and centres the icons of record and clear', async ({
    page,
  }) => {
    await openWithTraffic(page);

    const measured = await page.evaluate(() => {
      const boxOf = (selector: string) => {
        return document.querySelector(selector)!.getBoundingClientRect();
      };
      const heights = Object.fromEntries(
        [
          '#record',
          '#clear',
          '#source',
          '#filter',
          'header .group',
          '.list-bar .group',
          '#layout',
        ].map((selector) => {
          return [selector, boxOf(selector).height];
        })
      );
      const offsets = ['#record', '#clear'].map((selector) => {
        const button = boxOf(selector);
        const icon = boxOf(`${selector} svg`);

        return {
          x: icon.left + icon.width / 2 - (button.left + button.width / 2),
          y: icon.top + icon.height / 2 - (button.top + button.height / 2),
        };
      });

      return { heights, offsets };
    });

    expect(new Set(Object.values(measured.heights)).size, JSON.stringify(measured.heights)).toBe(1);
    for (const offset of measured.offsets) {
      expect(Math.abs(offset.x)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(offset.y)).toBeLessThanOrEqual(0.5);
    }
  });

  for (const themeName of THEMES) {
    test(`centres each select's selected text and its chevron within its control, in DevTools' ${themeName} theme`, async ({
      page,
    }) => {
      await openWithTraffic(page, { themeName });

      // * the selected text and the chevron live in the select's user-agent shadow tree, which
      // only the DevTools protocol reads
      const session = await page.context().newCDPSession(page);
      const { root } = await session.send('DOM.getDocument', { depth: -1, pierce: true });
      const nodes: (typeof root)[] = [];
      const walk = (node: typeof root): void => {
        nodes.push(node);
        for (const child of [
          ...(node.shadowRoots ?? []),
          ...(node.children ?? []),
          ...(node.pseudoElements ?? []),
        ]) {
          walk(child);
        }
      };
      walk(root);
      const spanOf = async (nodeId: number) => {
        const { quads } = await session.send('DOM.getContentQuads', { nodeId });
        const ys = (quads[0] ?? []).filter((_, index) => {
          return index % 2 === 1;
        });

        return { top: Math.min(...ys), bottom: Math.max(...ys) };
      };

      for (const { id, text } of [
        { id: 'source', text: 'All clients' },
        { id: 'layout', text: 'Auto' },
      ]) {
        const select = nodes.find((node) => {
          return node.nodeName === 'SELECT' && node.attributes?.includes(id);
        });
        const inner = nodes.find((node) => {
          return (
            node.attributes?.includes('-internal-select-inner-element') &&
            select?.shadowRoots?.[0]?.children?.includes(node)
          );
        });
        const icon = select?.pseudoElements?.find(({ pseudoType }) => {
          return pseudoType === 'picker-icon';
        });

        expect(inner?.children?.[0]?.nodeValue).toBe(text);

        const control = await spanOf(select!.nodeId);
        const selected = await spanOf(inner!.children![0]!.nodeId);
        // the chevron is the lower half of its rotated square, from its side corners down
        const square = await spanOf(icon!.nodeId);
        const chevron = { top: (square.top + square.bottom) / 2, bottom: square.bottom };
        const middleOf = ({ top, bottom }: { top: number; bottom: number }) => {
          return (top + bottom) / 2;
        };

        expect(Math.abs(middleOf(selected) - middleOf(control)), id).toBeLessThanOrEqual(1);
        expect(Math.abs(middleOf(chevron) - middleOf(control)), id).toBeLessThanOrEqual(1);
      }
    });
  }

  test('gives each control edge at least 3:1 contrast against its surfaces in both themes', async ({
    page,
  }) => {
    for (const themeName of THEMES) {
      await openWithTraffic(page, { themeName });
      await rowOf(page, 'whoami').click();
      await page.mouse.move(0, 0);
      await page.keyboard.press('Tab');
      await page.locator('#splitter').focus();

      const edges = await page.evaluate(() => {
        const channelsOf = (color: string): number[] => {
          return (color.match(/[\d.]+/gu) ?? []).map(Number);
        };
        const blend = (color: number[], ground: number[]): number[] => {
          const alpha = color[3] ?? 1;

          return color.slice(0, 3).map((value, index) => {
            return value * alpha + (ground[index] ?? 0) * (1 - alpha);
          });
        };
        const backgroundOf = (element: Element | null): number[] => {
          const layers: number[][] = [];

          for (let held = element; held !== null; held = held.parentElement) {
            layers.unshift(channelsOf(getComputedStyle(held).backgroundColor));
          }

          return layers.reduce(
            (ground, color) => {
              return blend(color, ground);
            },
            [255, 255, 255]
          );
        };
        const luminanceOf = (rgb: number[]): number => {
          const [red = 0, green = 0, blue = 0] = rgb.map((value) => {
            const share = value / 255;

            return share <= 0.040_45 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
          });

          return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
        };
        const contrastOf = (color: number[], ground: number[]): number => {
          const [darker = 0, lighter = 0] = [luminanceOf(color), luminanceOf(ground)].sort(
            (one, other) => {
              return one - other;
            }
          );

          return (lighter + 0.05) / (darker + 0.05);
        };

        return [...document.querySelectorAll('button, input, select, #splitter')].flatMap(
          (element) => {
            if (element.getClientRects().length === 0) {
              return [];
            }

            const style = getComputedStyle(element);
            const inside = backgroundOf(element);
            const outside = backgroundOf(element.parentElement);
            const properties = ['border-top', 'border-right', 'border-bottom', 'border-left'];

            if (element.id === 'splitter' && element.matches(':focus-visible')) {
              properties.push('outline');
            }

            return properties.flatMap((property) => {
              const color = channelsOf(style.getPropertyValue(`${property}-color`));
              const width = Number.parseFloat(style.getPropertyValue(`${property}-width`));
              const edgeStyle = style.getPropertyValue(`${property}-style`);

              if (width === 0 || edgeStyle === 'none' || (color[3] ?? 1) === 0) {
                return [];
              }

              const edge = blend(color, inside);

              return [
                {
                  id: element.id,
                  inside: contrastOf(edge, inside),
                  name: `${element.id || element.textContent.trim()} ${property}`,
                  outside: contrastOf(edge, outside),
                },
              ];
            });
          }
        );
      });

      await test.info().attach(`control-edges-${themeName}`, {
        body: JSON.stringify(edges, null, 2),
        contentType: 'application/json',
      });

      for (const id of ['record', 'clear', 'source', 'filter', 'layout', 'splitter']) {
        expect(
          edges.some((edge) => {
            return edge.id === id;
          }),
          `${themeName}: ${id} has a measured edge`
        ).toBe(true);
      }

      for (const edge of edges) {
        expect(edge.inside, `${themeName}: ${edge.name} against its fill`).toBeGreaterThanOrEqual(
          3
        );
        expect(
          edge.outside,
          `${themeName}: ${edge.name} against its surround`
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  for (const themeName of THEMES) {
    test(`keeps a hovered tab apart from the selected one, and the selected one as it is under the mouse, in DevTools' ${themeName} theme`, async ({
      page,
    }) => {
      await openWithTraffic(page, { themeName });
      await rowOf(page, 'whoami').click();

      for (const [selected, other] of TAB_PAIRS) {
        await page.mouse.move(0, 0);

        const atRest = await lookOf(page, selected);

        await page.hover(other);

        const hovered = await lookOf(page, other);

        expect({ tint: hovered.tint, underline: hovered.underline }).not.toEqual({
          tint: atRest.tint,
          underline: atRest.underline,
        });
        await page.hover(selected);
        expect(await lookOf(page, selected)).toEqual(atRest);
      }
    });

    test(`reads its selected tab at least as clearly as the others, in DevTools' ${themeName} theme`, async ({
      page,
    }) => {
      await openWithTraffic(page, { themeName });
      await rowOf(page, 'whoami').click();
      await page.mouse.move(0, 0);

      for (const [selected, other] of TAB_PAIRS) {
        const contrast = await contrastOf(page, selected);

        expect(contrast).toBeGreaterThanOrEqual(4.5);
        expect(contrast).toBeGreaterThanOrEqual(await contrastOf(page, other));
      }
    });

    test(`draws the focus ring of the list and of the detail inside them, where their scrolling keeps it, in DevTools' ${themeName} theme`, async ({
      page,
    }) => {
      await openWithTraffic(page, { themeName });
      await rowOf(page, 'whoami').click();

      await page.locator('[data-tab="calls"]').focus();
      await page.keyboard.press('Tab');
      await expect(page.locator('#list')).toBeFocused();
      expect(await outlineOf(page, '#list')).toEqual({
        isFocusVisible: true,
        isInside: true,
        style: 'solid',
      });

      await page.locator('[data-detail="overview"]').focus();
      await page.keyboard.press('Tab');
      await expect(page.locator('#detail')).toBeFocused();
      expect(await outlineOf(page, '#detail')).toEqual({
        isFocusVisible: true,
        isInside: true,
        style: 'solid',
      });
    });
  }

  test("places its detail as DevTools' Elements panel does, beside a split wider than 680 px and under it otherwise, and where its Detail choice says", async ({
    page,
  }) => {
    await page.setViewportSize({ height: 800, width: 1280 });
    await openWithTraffic(page);
    await expect(page.getByRole('combobox', { name: 'Detail' })).toHaveValue('auto');

    for (const [width, height, placement, orientation] of [
      [1280, 800, 'right', 'vertical'],
      [900, 950, 'right', 'vertical'],
      [681, 500, 'right', 'vertical'],
      [680, 500, 'bottom', 'horizontal'],
      [600, 900, 'bottom', 'horizontal'],
    ] as const) {
      await resize(page, { height, width });
      expect(await placementOf(page)).toBe(placement);
      expect((await splitterOf(page)).orientation).toBe(orientation);
    }

    await resize(page, { height: 500, width: 680 });
    await page.getByRole('combobox', { name: 'Detail' }).selectOption('right');
    await expect
      .poll(() => {
        return placementOf(page);
      })
      .toBe('right');

    await page.setViewportSize({ height: 800, width: 1280 });
    await page.getByRole('combobox', { name: 'Detail' }).selectOption('bottom');
    await expect
      .poll(() => {
        return placementOf(page);
      })
      .toBe('bottom');
  });

  test("keeps the detail's tab bar whole beside the list, as Auto places it and with the detail at its least", async ({
    page,
  }) => {
    await page.setViewportSize({ height: 600, width: 760 });
    await openWithTraffic(page);
    await expect
      .poll(() => {
        return placementOf(page);
      })
      .toBe('right');
    expect(await isWholeOf(page, '.detail-tabs')).toBe(true);

    await page.locator('#splitter').focus();
    await page.keyboard.press('End');
    expect(await isWholeOf(page, '.detail-tabs')).toBe(true);

    await resize(page, { height: 800, width: 1280 });
    await page.keyboard.press('End');
    await expect(page.locator('#splitter')).not.toHaveAttribute('aria-valuenow', '60');
    expect(await isWholeOf(page, '.detail-tabs')).toBe(true);
  });

  test('keeps the list its rows first in a tight panel, and its status bar on one line', async ({
    page,
  }) => {
    await openWithTraffic(page);

    // the rows the panel showed at these sizes before its type grew
    for (const [width, height, rows] of [
      [690, 400, 5],
      [600, 500, 8],
    ] as const) {
      await resize(page, { height, width });
      expect(await rowsShownOf(page)).toBeGreaterThanOrEqual(rows);
    }

    await resize(page, { height: 600, width: 400 });

    const bar = await page.locator('.statusbar').evaluate((statusbar) => {
      const counts = statusbar.querySelector('#footer') as HTMLElement;
      const choice = statusbar.querySelector('label') as HTMLElement;

      return {
        isCut: counts.scrollWidth > counts.clientWidth,
        isOneLine:
          Math.abs(counts.getBoundingClientRect().top - choice.getBoundingClientRect().top) < 8,
        right: choice.getBoundingClientRect().right,
      };
    });

    expect(bar.isCut).toBe(true);
    expect(bar.isOneLine).toBe(true);
    expect(bar.right).toBeLessThanOrEqual(400);
  });

  test('keeps the calls table within its list on a wide panel', async ({ page }) => {
    await openWithTraffic(page);

    for (const width of [1280, 1366]) {
      await resize(page, { height: 800, width });
      expect(await isWholeOf(page, '#list')).toBe(true);
    }
  });

  test('scrolls no page sideways in a narrow panel, and brings each tab into sight as it is focused', async ({
    page,
  }) => {
    await openWithTraffic(page);

    for (const width of [360, 320]) {
      await resize(page, { height: 640, width });
      expect(await isWholeOf(page, 'html')).toBe(true);
      // a bar narrower than its tabs, as a platform's wider type may make it, scrolls within itself
      expect(await isEveryTabInSightAsFocused(page)).toBe(true);
    }
  });

  test('moves its splitter by keyboard and by pointer, within the least each side keeps', async ({
    page,
  }) => {
    await page.setViewportSize({ height: 800, width: 1280 });
    await openWithTraffic(page);

    const splitter = page.getByRole('separator', { name: 'Calls list' });

    await expect(splitter).toHaveAttribute('aria-valuenow', '60');
    await splitter.focus();
    await page.keyboard.press('ArrowRight');
    await expect(splitter).toHaveAttribute('aria-valuenow', '65');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect(splitter).toHaveAttribute('aria-valuenow', '55');

    // Enter collapses the list to its least, and restores the share it had
    await page.keyboard.press('Enter');

    const collapsed = await splitterOf(page);

    expect(collapsed.now).toBe(collapsed.min);
    await page.keyboard.press('Enter');
    await expect(splitter).toHaveAttribute('aria-valuenow', '55');

    await page.keyboard.press('Home');

    const atLeast = await splitterOf(page);

    expect(atLeast.now).toBe(atLeast.min);
    expect((await splitOf(page)).list).toBeGreaterThanOrEqual(240);
    expect((await splitOf(page)).list).toBeLessThan(240 + 3);

    await page.keyboard.press('End');

    const atMost = await splitterOf(page);

    expect(atMost.now).toBe(atMost.max);
    expect((await splitOf(page)).detail).toBeGreaterThanOrEqual(260);

    const box = await splitter.boundingBox();

    if (box === null) {
      throw new Error('the splitter has no box');
    }

    await page.mouse.move(box.x, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(400, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();
    expect(Math.abs((await splitOf(page)).list - 400)).toBeLessThan(3);

    await page.mouse.move(400, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(1270, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();

    const dragged = await splitterOf(page);

    expect(dragged.now).toBe(dragged.max);
    expect((await splitOf(page)).detail).toBeGreaterThanOrEqual(260);

    await page.getByRole('combobox', { name: 'Detail' }).selectOption('bottom');
    await splitter.focus();
    await page.keyboard.press('ArrowRight');
    await expect(splitter).toHaveAttribute('aria-valuenow', '60');
    await page.keyboard.press('ArrowDown');
    await expect(splitter).toHaveAttribute('aria-valuenow', '65');
  });

  test("keeps its layout and each placement's split, a share dragged among them, across a reload of its page", async ({
    page,
  }) => {
    await page.setViewportSize({ height: 800, width: 1280 });
    await openPanel(page);

    const splitter = page.locator('#splitter');

    await splitter.focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect(splitter).toHaveAttribute('aria-valuenow', '50');
    await page.getByRole('combobox', { name: 'Detail' }).selectOption('bottom');
    await splitter.focus();
    await page.keyboard.press('ArrowDown');
    await expect(splitter).toHaveAttribute('aria-valuenow', '65');

    await page.reload();
    await expect(page.getByRole('combobox', { name: 'Detail' })).toHaveValue('bottom');
    await expect
      .poll(() => {
        return placementOf(page);
      })
      .toBe('bottom');
    await expect(splitter).toHaveAttribute('aria-valuenow', '65');
    await page.getByRole('combobox', { name: 'Detail' }).selectOption('right');
    await expect(splitter).toHaveAttribute('aria-valuenow', '50');

    const box = await splitter.boundingBox();

    if (box === null) {
      throw new Error('the splitter has no box');
    }

    await page.mouse.move(box.x, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(500, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();

    const dragged = (await splitterOf(page)).now;

    expect(dragged).not.toBe(50);
    await page.reload();
    await expect(splitter).toHaveAttribute('aria-valuenow', String(dragged));
  });

  test("resizes a column by its grip, fits it on a double click, and keeps each table's widths across a reload of its page", async ({
    page,
  }) => {
    await page.setViewportSize({ height: 800, width: 1600 });
    await openWithTraffic(page);

    const widthOf = async (name: string): Promise<number> => {
      return page.locator(`th[data-column="${name}"]:visible`).evaluate((heading) => {
        return Math.round(heading.getBoundingClientRect().width);
      });
    };
    const procedure = page.getByRole('separator', { name: 'Width of Procedure' });
    const natural = await widthOf('procedure');
    const box = await procedure.boundingBox();

    if (box === null) {
      throw new Error('the grip has no box');
    }

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 90, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();
    expect(Math.abs((await widthOf('procedure')) - natural - 90)).toBeLessThanOrEqual(1);

    await procedure.dblclick();
    expect(await widthOf('procedure')).toBeLessThanOrEqual(natural);

    const fitted = await widthOf('procedure');

    await page.getByRole('radio', { name: 'Envelopes' }).click();
    await page.getByRole('separator', { name: 'Width of Time' }).press('ArrowRight');

    const time = await widthOf('time');

    await page.reload();
    await deliver(page, { type: 'page-connected' });
    await deliver(page, { sources: [{ id: 1, protocol: 1, side: 'client' }], type: 'sources' });
    await deliver(page, { dropped: 0, records: [...TRAFFIC], type: 'records' });
    expect(await widthOf('procedure')).toBe(fitted);
    await page.getByRole('radio', { name: 'Envelopes' }).click();
    expect(await widthOf('time')).toBe(time);
  });

  test("keeps its defaults, and its choices for the page's life, when its storage refuses", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get: () => {
          throw new DOMException('refused', 'SecurityError');
        },
      });
    });
    await page.setViewportSize({ height: 800, width: 1280 });
    await openPanel(page);

    const splitter = page.locator('#splitter');

    await expect(page.getByRole('combobox', { name: 'Detail' })).toHaveValue('auto');
    await expect(splitter).toHaveAttribute('aria-valuenow', '60');
    await page.getByRole('combobox', { name: 'Detail' }).selectOption('bottom');
    await expect
      .poll(() => {
        return placementOf(page);
      })
      .toBe('bottom');
    await splitter.focus();
    await page.keyboard.press('ArrowDown');
    await expect(splitter).toHaveAttribute('aria-valuenow', '65');

    await page.reload();
    await expect(page.getByRole('combobox', { name: 'Detail' })).toHaveValue('auto');
    await expect
      .poll(() => {
        return placementOf(page);
      })
      .toBe('right');
    await expect(splitter).toHaveAttribute('aria-valuenow', '60');
  });

  test('moves between views and detail tabs with arrows and Home and End, keeping one tab stop in each', async ({
    page,
  }) => {
    await openWithTraffic(page);
    await rowOf(page, 'whoami').click();
    await page.locator('[data-tab="calls"]').focus();
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('[data-tab="wire"]')).toBeFocused();
    await expect(page.locator('[data-view="wire"]')).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-tab="calls"]')).toBeFocused();
    await expect(page.locator('[data-view="calls"]')).toBeVisible();
    await page.keyboard.press('End');
    await expect(page.locator('[data-tab="wire"]')).toBeFocused();
    await page.keyboard.press('Home');
    await expect(page.locator('[data-tab="calls"]')).toBeFocused();
    await expect(page.locator('.tabs [tabindex="0"]')).toHaveCount(1);
    // ! the view comes back at the next frame: a tab of its detail takes no focus while hidden
    await expect(page.locator('[data-view="calls"]')).toBeVisible();

    await page.locator('[data-detail="overview"]').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-detail="payload"]')).toBeFocused();
    await expect(page.locator('#detail .tree')).toBeVisible();
    await expect(page.locator('#detail')).toHaveAttribute('aria-labelledby', 'payload-tab');
    await page.keyboard.press('End');
    await expect(page.locator('[data-detail="trace"]')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-detail="overview"]')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Home');
    await expect(page.locator('[data-detail="overview"]')).toBeFocused();
    await expect(page.locator('.detail-tabs [tabindex="0"]')).toHaveCount(1);
    await page.keyboard.press('Tab');
    await expect(page.locator('#detail')).toBeFocused();
  });

  for (const themeName of THEMES) {
    test(`filters by client through the styled select, including a client with no calls, in DevTools' ${themeName} theme`, async ({
      page,
    }) => {
      await openWithTraffic(page, { themeName });
      await deliver(page, {
        sources: [
          { id: 1, protocol: 1, side: 'client' },
          { id: 2, protocol: 1, side: 'client' },
        ],
        type: 'sources',
      });

      const source = page.locator('#source');

      await source.click();
      await expect(page.locator('#source:open')).toBeVisible();

      for (const name of ['All clients', 'Client 1', 'Client 2']) {
        await expect(source.getByRole('option', { name, exact: true })).toBeVisible();
      }

      const picker = await source.evaluate((element) => {
        const style = getComputedStyle(element, '::picker(select)');
        const paper = getComputedStyle(document.body);

        return {
          background: style.backgroundColor,
          border: style.borderTopStyle,
          color: style.color,
          paper: paper.backgroundColor,
          shadow: style.boxShadow,
          text: paper.color,
        };
      });

      expect(picker.background).toBe(picker.paper);
      expect(picker.color).toBe(picker.text);
      expect(picker.border).toBe('solid');
      expect(picker.shadow).not.toBe('none');
      await source.getByRole('option', { name: 'Client 2', exact: true }).click();
      await expect(page.locator('#source:open')).toHaveCount(0);
      await expect(page.locator('#calls tr.call')).toHaveCount(0);
      await source.click();
      await source.getByRole('option', { name: 'Client 1', exact: true }).click();
      await expect(page.locator('#calls tr.call')).toHaveCount(10);
      await source.click();
      await source.getByRole('option', { name: 'All clients', exact: true }).click();
      await expect(page.locator('#calls tr.call')).toHaveCount(10);
    });
  }

  test('shows a call a row, newest first, its outcome in words, a command read the right way round', async ({
    page,
  }) => {
    await openWithTraffic(page);

    await expect(page.locator('#status')).toHaveText('connected to the page');
    await expect(page.locator('#source option')).toHaveText(['All clients', 'Client 1']);
    await expect(page.locator('#calls tr.call')).toHaveCount(10);
    await expect(page.locator('#calls tr.call').first()).toContainText('stats');
    await expect(rowOf(page, 'increment')).toContainText('ACCESS_DENIED, beyond 1 relay');
    await expect(rowOf(page, 'increment')).toContainText('→ dest 7');
    await expect(rowOf(page, 'slow')).toContainText('cancelled');
    await expect(rowOf(page, 'counter')).toContainText('2 heard · ended by the server');
    await expect(rowOf(page, 'clock')).toContainText('command, in');
    await expect(rowOf(page, 'clock')).toContainText('"14:03:13"');
    await expect(rowOf(page, 'download')).toContainText('↓ 2.5 MiB');
    await expect(page.locator('#footer')).toContainText('10 calls');
    await expect(page.locator('#footer')).toContainText('3 failed');
    await expect(page.locator('#footer')).toContainText('1 subscription, 0 open');
    await deliver(page, { dropped: 1, records: [], type: 'records' });
    await expect(page.locator('#footer')).toContainText('1 record let go');
    await expect(page.locator('#calls tr.marker.gap')).toContainText('1 record let go here');
  });

  test('keeps a subscription one row once its list is cleared, its notifications in it', async ({
    page,
  }) => {
    await openWithTraffic(page);

    await page.click('#clear');
    await expect(page.locator('#calls tr.call')).toHaveCount(0);
    // the counter's two notifications, each with its credit
    await deliver(page, { dropped: 0, records: TRAFFIC_HEARD_LATE.slice(0, 6), type: 'records' });
    await expect(page.locator('#calls tr.call')).toHaveCount(1);
    await expect(rowOf(page, 'counter')).toContainText('subscription, paced');
    await expect(rowOf(page, 'counter')).toContainText('2 heard');
    await expect(page.locator('#footer')).toContainText('1 subscription, 1 open');

    await rowOf(page, 'counter').click();
    await page.click('[data-detail="payload"]');
    await expect(page.locator('#detail')).toContainText(
      'Not heard: it went before the panel listened.'
    );
  });

  test('unfolds a call into its envelopes in words, and lists every envelope in its Envelopes mode', async ({
    page,
  }) => {
    await openWithTraffic(page);

    await rowOf(page, 'download').locator('[data-twist]').click();
    await expect(page.locator('#calls tr.envelope')).toHaveText([
      /→ REQUEST/,
      /← RESULT · opens a transfer of 2\.5 MiB/,
      /→ CREDIT · up to 2\.5 MiB/,
      /← CHUNK · at 1 MiB · more/,
      /← CHUNK · at 2 MiB · last/,
    ]);

    await page.click('[data-mode="envelopes"]');
    await expect(page.locator('#envelopes tr')).toHaveCount(25);
    await page.fill('#filter', 'e(credit)');
    await expect(page.locator('#envelopes tr')).toHaveCount(3);
  });

  test('chooses between Calls and Envelopes as a radio group, by a click and by the arrow keys, the focus with the choice', async ({
    page,
  }) => {
    await openWithTraffic(page);
    await rowOf(page, 'whoami').click();

    const calls = page.locator('[data-mode="calls"]');
    const envelopes = page.locator('[data-mode="envelopes"]');
    const selected = page.locator('#calls tr[aria-selected="true"]');

    await expect(page.locator('.list-bar [role="radiogroup"]')).toHaveAccessibleName('Show');
    await expect(calls).toHaveAttribute('aria-checked', 'true');
    await expect(envelopes).toHaveAttribute('tabindex', '-1');
    await expect(selected).toContainText('whoami');

    await calls.focus();
    await page.keyboard.press('ArrowRight');
    await expect(envelopes).toHaveAttribute('aria-checked', 'true');
    await expect(envelopes).toBeFocused();
    await expect(calls).toHaveAttribute('tabindex', '-1');
    await expect(page.locator('#envelopes')).toBeVisible();

    // * the group's arrows are its own: the list's selection does not step with them
    await page.keyboard.press('ArrowDown');
    await expect(calls).toHaveAttribute('aria-checked', 'true');
    await expect(calls).toBeFocused();
    await expect(selected).toContainText('whoami');

    await envelopes.click();
    await expect(envelopes).toHaveAttribute('aria-checked', 'true');
  });

  test('keeps the call whose envelope was clicked selected in the Envelopes mode, each of its envelopes marked', async ({
    page,
  }) => {
    await openWithTraffic(page);
    await page.click('[data-mode="envelopes"]');
    await page.locator('#envelopes tr', { hasText: 'download' }).last().click();

    const selected = page.locator('#envelopes tr[aria-selected="true"]');
    const backgroundOf = (row: ReturnType<Page['locator']>): Promise<string> => {
      return row
        .locator('td')
        .first()
        .evaluate((cell) => {
          return getComputedStyle(cell).backgroundColor;
        });
    };

    await expect(selected).toHaveCount(5);
    await expect(selected).toContainText(
      Array.from({ length: 5 }, () => {
        return 'download';
      })
    );
    expect(await backgroundOf(selected.first())).not.toBe(
      await backgroundOf(page.locator('#envelopes tr[aria-selected="false"]').first())
    );
  });

  test("steps through the envelopes shown with ↑ and ↓ in the Envelopes mode, the call's mark following", async ({
    page,
  }) => {
    await page.setViewportSize({ height: 500, width: 1280 });
    await openWithTraffic(page);
    await page.click('[data-mode="envelopes"]');

    const rows = page.locator('#envelopes tr[data-key]');

    // ! the rows drawn, all in one pass, before their keys are read: read at once, a slower runner
    // finds none, and every step lands on the first row
    await expect(rows.nth(1)).toBeVisible();

    const keys = await rows.evaluateAll((elements) => {
      return elements.map((element) => {
        return (element as HTMLElement).dataset['key'];
      });
    });
    const stepped = [0];

    // each step lands on the next row of another call
    for (let step = 0; step < 12; step += 1) {
      const from = stepped.at(-1) ?? 0;
      const next = keys.findIndex((key, at) => {
        return at > from && key !== keys[from];
      });

      stepped.push(next < 0 ? from : next);
    }

    await rows.first().click();

    for (const at of stepped.slice(1)) {
      await page.keyboard.press('ArrowDown');
      await expect(rows.nth(at)).toHaveAttribute('aria-selected', 'true');
    }

    await expect(rows.nth(stepped.at(-1) ?? 0)).toBeInViewport();
    await page.keyboard.press('ArrowUp');
    await expect(rows.nth(stepped.at(-1) ?? 0)).toHaveAttribute('aria-selected', 'false');
  });

  test("filters as the package's filter does, keeps the last filter that held when one is refused, and says why", async ({
    page,
  }) => {
    await openWithTraffic(page);

    await page.click('[data-quick="t(command)"]');
    await expect(page.locator('#filter')).toHaveValue('t(command)');
    await expect(page.locator('#calls tr.call')).toHaveCount(1);
    await expect(page.locator('#calls tr.call')).toContainText('#2');

    await page.fill('#filter', 'd(up)');
    await expect(page.locator('#filter')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#filter-state')).toContainText('not "up"');
    await expect(page.locator('#calls tr.call')).toHaveCount(1);

    await page.fill('#filter', '');
    await page.click('[data-quick="failed"]');
    await expect(page.locator('#calls tr.call')).toHaveCount(3);
  });

  test('lets a selection go, with a word, once the filter hides it', async ({ page }) => {
    await openWithTraffic(page);

    await rowOf(page, 'whoami').click();
    await expect(page.locator('#detail')).toContainText('#3');
    await page.fill('#filter', '-whoami');
    await expect(page.locator('#detail')).toContainText(
      'The call selected is hidden by the filter'
    );
  });

  test('details a call: its overview, its payload as a tree, its thread, what changed, and the stack that made it', async ({
    page,
  }) => {
    await openWithTraffic(page);

    await rowOf(page, 'increment').click();
    await expect(page.locator('#detail')).toContainText('raised beyond 1 relay, for destination 7');
    await page.click('[data-detail="exchange"]');
    await expect(page.locator('#detail .thread circle')).toHaveCount(2);
    await expect(page.locator('#detail .thread')).toContainText('not seen from the page');

    await rowOf(page, 'whoami').click();
    await page.click('[data-detail="payload"]');
    await expect(page.locator('#detail .tree')).toContainText('"role": "writer"');
    await page.click('[data-detail="trace"]');
    await expect(page.locator('#detail .frames').first()).toContainText('onWhoami');
    await page.locator('#detail .frames button', { hasText: 'src/page.ts:42:7' }).click();
    expect((await fakeOf(page)).opened).toEqual([['http://localhost:5173/src/page.ts', 41]]);

    await rowOf(page, 'counter').click();
    await page.click('[data-detail="diff"]');
    await expect(page.locator('#detail .diff .added').first()).toHaveText('+   "value": 47');
  });

  test('shows a peer failure and its call without raw formatting controls', async ({ page }) => {
    await openWithTraffic(page);
    await deliver(page, { dropped: 0, records: [...PEER_FAILURE], type: 'records' });

    const row = rowOf(page, String.raw`check\u202e\u2066\ntext`);
    await expect(row).toHaveAttribute('title', /on link\\u202e\\u2066\\nend/u);
    await row.click();
    await expect(page.locator('#detail .outcome-box')).toContainText(
      String.raw`first\u202e\u2066\nsecond`
    );
  });

  test("tables the violations of a call its client's validates refused before it went, wide and narrow", async ({
    page,
  }) => {
    await openWithTraffic(page);
    await deliver(page, { dropped: 0, records: [...REFUSED_INVALID], type: 'records' });

    await rowOf(page, 'submit counted').click();

    const table = page.locator('#detail .outcome-box table.violations');

    await expect(page.locator('#detail .outcome-box')).toContainText('Failed: PAYLOAD_INVALID.');
    await expect(table.locator('caption')).toHaveText('2 violations, in their order');
    await expect(table.locator('tbody tr').first()).toHaveText(
      'fromint32.ltemust be less than or equal to 10{"lte":10}'
    );
    await expect(page.locator('#detail .outcome-box .note')).toHaveText('and 3 more');

    await rowOf(page, 'submit wordless').click();
    await expect(table.locator('tbody tr')).toHaveCount(6);

    for (const width of [360, 1280]) {
      await resize(page, { height: 640, width });
      expect(await isWholeOf(page, 'html')).toBe(true);
      expect(await isWholeOf(page, '#detail')).toBe(true);
    }
  });

  test('rebuilds the state at a moment the cursor stands on, replaying nothing', async ({
    page,
  }) => {
    await openWithTraffic(page);
    await page.click('[data-tab="state"]');

    await expect(page.locator('#state')).toContainText('a session, OPAQUE, announced by whoami #3');
    await expect(page.locator('#state')).toContainText('ended by the server');

    await page.locator('#at').evaluate((range: HTMLInputElement, at) => {
      range.focus();
      range.value = String(at);
      range.dispatchEvent(new Event('input'));
    }, T0 + 1_430);
    await expect(page.locator('#state .sect').nth(1)).toContainText(
      `download #${String(IDS.download)}`
    );
    await expect(page.locator('#state .sect').nth(2)).toContainText('open');
    await expect(page.locator('#live')).toHaveAttribute('aria-pressed', 'false');
  });

  test('draws every call a row on a time axis, opens one in Calls, and bounds the list to the span dragged across it', async ({
    page,
  }) => {
    await openWithTraffic(page);
    await page.click('[data-tab="timeline"]');

    const rows = page.locator('#timeline tbody tr[data-key]');

    await expect(rows).toHaveCount(10);

    const key = await rows.nth(1).getAttribute('data-key');

    await rows.nth(1).locator('td.name').click();
    await expect(page.locator('[data-tab="calls"]')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator(`#calls tr[data-key="${String(key)}"]`)).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(page.locator('#detail')).toBeFocused();
    await page.click('[data-tab="timeline"]');
    await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');

    const box = await page.locator('#timeline thead .track').boundingBox();

    if (box === null) {
      throw new Error('the timeline has no box');
    }

    await page.mouse.move(box.x + box.width * 0.8, box.y + 40);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.99, box.y + 40, { steps: 4 });
    await page.mouse.up();
    await expect(rows).not.toHaveCount(10);
    await page.click('[data-tab="calls"]');
    await expect(page.locator('#range .chip')).toBeVisible();
    await expect(page.locator('#calls tr.call')).not.toHaveCount(10);
    await page.click('#range .chip');
    await expect(page.locator('#calls tr.call')).toHaveCount(10);
  });

  test("marks the records let go where they were, and keeps the page's state apart from them", async ({
    page,
  }) => {
    await openWithTraffic(page);
    await deliver(page, { dropped: 1_834, records: [], type: 'records' });

    await expect(page.locator('#calls tr.marker.gap')).toContainText('1,834 records let go here');
    await expect(page.locator('#footer')).toContainText('1,834 records let go');
    await expect(page.locator('#status')).toHaveText('connected to the page');

    await deliver(page, { type: 'page-gone' });
    await expect(page.locator('#status')).toHaveText(
      'the page is gone: its calls stay until you clear them'
    );
    await expect(page.locator('#calls tr.call')).toHaveCount(10);
    await deliver(page, { type: 'page-connected' });
    await expect(page.locator('#calls tr.call')).toHaveCount(0);
  });

  test('pauses, preserves its log across a reload, and exports its records and imports them back', async ({
    page,
  }) => {
    await openWithTraffic(page);

    await page.check('#preserve');
    await deliver(page, { type: 'page-gone' });
    await deliver(page, { type: 'page-connected' });
    await expect(page.locator('#calls tr.marker.reload')).toContainText('Page reloaded');
    await expect(page.locator('#calls tr.call')).toHaveCount(10);

    await page.keyboard.press('Control+e');
    await expect(page.getByRole('button', { exact: true, name: 'Record' })).toHaveAttribute(
      'aria-pressed',
      'false'
    );
    await deliver(page, { dropped: 0, records: TRAFFIC.slice(0, 1), type: 'records' });
    await expect(page.locator('#footer')).toContainText('paused: 1 record not recorded');
    await deliver(page, { dropped: 0, records: TRAFFIC.slice(1, 4), type: 'records' });
    await expect(page.locator('#footer')).toContainText('paused: 4 records not recorded');
    await expect(page.locator('#calls tr.call')).toHaveCount(10);

    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
    const saved = await download.path();
    const log = JSON.parse(await readFile(saved, 'utf8')) as { format: string; records: unknown[] };

    expect(log.format).toBe('bead-devtools-log');
    expect(log.records).toHaveLength(TRAFFIC.length);

    await page.keyboard.press('Control+l');
    await expect(page.locator('#calls tr.call')).toHaveCount(0);
    await page.locator('#import-file').setInputFiles(saved);
    await expect(page.locator('#calls tr.call')).toHaveCount(10);
    await expect(page.locator('#toast')).toContainText('Imported 46 records');
  });

  test('answers to the keyboard and to a context menu, and copies a call as code', async ({
    page,
  }) => {
    await openWithTraffic(page);

    await rowOf(page, 'stats').click();
    await page.keyboard.press('ArrowDown');
    await expect(rowOf(page, 'read')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowRight');
    await expect(rowOf(page, 'read').locator('[data-twist]')).toHaveAttribute(
      'aria-expanded',
      'true'
    );

    await rowOf(page, 'increment').click({ button: 'right' });
    await expect(page.locator('#menu')).toBeVisible();
    await page.locator('#menu button', { hasText: 'Hide increment' }).click();
    await expect(page.locator('#filter')).toHaveValue('-increment');
    await expect(page.locator('#calls tr.call')).toHaveCount(9);

    await rowOf(page, 'whoami').click({ button: 'right' });
    await page.locator('#menu button', { hasText: 'Copy as code' }).click();
    await expect(page.locator('#toast')).toHaveText('Copied');

    await page.keyboard.press('/');
    await expect(page.locator('#filter')).toBeFocused();
  });

  test('shows what a registry counts and its calls a second, and says when a client was given none', async ({
    page,
  }) => {
    await openPanel(page);
    await deliver(page, {
      sources: [
        { id: 1, protocol: 1, side: 'client' },
        { id: 2, protocol: 1, side: 'client' },
      ],
      type: 'sources',
    });
    await deliver(page, {
      expositions: [
        {
          source: 1,
          text: [
            'bead_client_call_started_total{rpc_method="1/read"} 2',
            'bead_client_call_handled_total{rpc_method="1/read",rpc_status_code="OK"} 1',
            'bead_client_call_handled_total{rpc_method="1/read",error_type="SESSION_REQUIRED",rpc_status_code="SESSION_REQUIRED"} 1',
            'rpc_client_call_duration_seconds_bucket{rpc_system_name="bead",rpc_method="1/read",rpc_status_code="OK",le="0.001"} 1',
            'rpc_client_call_duration_seconds_bucket{rpc_system_name="bead",rpc_method="1/read",rpc_status_code="OK",le="+Inf"} 1',
            'rpc_client_call_duration_seconds_count{rpc_system_name="bead",rpc_method="1/read",rpc_status_code="OK"} 1',
            'rpc_client_call_duration_seconds_bucket{rpc_system_name="bead",rpc_method="1/read",error_type="SESSION_REQUIRED",rpc_status_code="SESSION_REQUIRED",le="0.001"} 1',
            'rpc_client_call_duration_seconds_bucket{rpc_system_name="bead",rpc_method="1/read",error_type="SESSION_REQUIRED",rpc_status_code="SESSION_REQUIRED",le="+Inf"} 1',
            'rpc_client_call_duration_seconds_count{rpc_system_name="bead",rpc_method="1/read",error_type="SESSION_REQUIRED",rpc_status_code="SESSION_REQUIRED"} 1',
            '',
          ].join('\n'),
        },
        { source: 2, text: null },
      ],
      type: 'expositions',
    });
    await page.click('[data-tab="metrics"]');

    await expect(page.locator('#metrics tr[data-procedure="read"]')).toContainText('made');
    await expect(page.locator('#metrics tr[data-procedure="read"] .spark')).toBeVisible();
    await expect(page.locator('#metrics .chip.failure')).toHaveText('1 SESSION_REQUIRED');
    await expect(page.locator('#metrics')).toContainText(
      'This client was given no metrics registry'
    );

    await page.locator('#metrics tr[data-procedure="read"] button').click();
    await expect(page.locator('[data-tab="calls"]')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#filter')).toHaveValue('read');
  });

  test('keeps an exposition opened and scrolled as its reader left it while each reading redraws the view', async ({
    page,
  }) => {
    const expositionOf = (count: number): string => {
      return Array.from({ length: 300 }, (_, at) => {
        return `bead_client_call_started_total{rpc_method="1/p${String(at)}"} ${String(count)}`;
      }).join('\n');
    };
    const placeOf = () => {
      return page.locator('#metrics details.raw').evaluate((details) => {
        return {
          isOpen: (details as HTMLDetailsElement).open,
          top: details.querySelector('pre')?.scrollTop,
        };
      });
    };

    await openPanel(page);
    await deliver(page, { sources: [{ id: 1, protocol: 1, side: 'client' }], type: 'sources' });
    await deliver(page, {
      expositions: [{ source: 1, text: expositionOf(1) }],
      type: 'expositions',
    });
    await page.click('[data-tab="metrics"]');
    await page.locator('#metrics details.raw summary').click();
    await page.locator('#metrics details.raw pre').evaluate((pre) => {
      pre.scrollTop = 200;
    });

    await deliver(page, {
      expositions: [{ source: 1, text: expositionOf(2) }],
      type: 'expositions',
    });
    await expect(page.locator('#metrics details.raw pre')).toContainText('"1/p0"} 2');
    expect(await placeOf()).toEqual({ isOpen: true, top: 200 });

    await page.locator('#metrics details.raw summary').click();
    await deliver(page, {
      expositions: [{ source: 1, text: expositionOf(3) }],
      type: 'expositions',
    });
    await expect(page.locator('#metrics details.raw pre')).toContainText('"1/p0"} 3');
    expect((await placeOf()).isOpen).toBe(false);
  });

  test("keeps what its reader folded in a call's detail while that call stays shown, and draws another call's whole", async ({
    page,
  }) => {
    const isFoldedOf = () => {
      return page
        .locator('#detail .tree details')
        .first()
        .evaluate((details) => {
          return !(details as HTMLDetailsElement).open;
        });
    };

    await openWithTraffic(page);
    await rowOf(page, 'whoami').click();
    await page.click('[data-detail="payload"]');
    await page.locator('#detail .tree summary').first().click();
    expect(await isFoldedOf()).toBe(true);

    // * the tree drawn so far is marked, so that the redraw is seen to have drawn another
    await page.locator('#detail .tree').evaluate((tree) => {
      tree.setAttribute('data-drawn', 'before');
    });
    await deliver(page, { dropped: 0, records: TRAFFIC.slice(0, 1), type: 'records' });
    await expect(page.locator('#detail .tree[data-drawn]')).toHaveCount(0);
    await expect(page.locator('#detail .tree')).toBeVisible();
    expect(await isFoldedOf()).toBe(true);

    await rowOf(page, 'increment').click();
    await rowOf(page, 'whoami').click();
    await page.click('[data-detail="payload"]');
    expect(await isFoldedOf()).toBe(false);
  });

  test("reads the HTTP transport's exchanges from the Network panel's entries, with the package's codec, names learned from calls", async ({
    page,
  }) => {
    const request = writeEnvelope({
      header: { callId: 1, kind: EnvelopeKind.REQUEST, procedureId: 12, serviceId: 1 },
      kind: EnvelopeKind.REQUEST,
      payload: encoder.encode('hello'),
    });
    const result = writeEnvelope({
      header: { callId: 1, kind: EnvelopeKind.RESULT },
      kind: EnvelopeKind.RESULT,
      payload: encoder.encode('hi'),
    });
    const batch = new Uint8Array(4 + result.length);

    new DataView(batch.buffer).setUint32(0, result.length);
    batch.set(result, 4);

    await openWithTraffic(page);
    await page.evaluate(
      ([requestText, responseBase64]) => {
        const { fake } = globalThis as unknown as { fake: IFake };

        fake.finish({
          getContent: (callback: (content: string, encoding: string) => void) => {
            callback(responseBase64, 'base64');
          },
          request: {
            method: 'POST',
            postData: { mimeType: 'application/prs.bead', text: requestText },
            url: 'http://localhost:8080/bead',
          },
          response: { content: { mimeType: 'application/prs.bead' }, status: 200 },
          startedDateTime: '2026-10-04T12:00:00.000Z',
        });
        fake.finish({
          getContent: (callback: (content: string, encoding: string) => void) => {
            callback('', 'base64');
          },
          request: { method: 'POST', url: 'http://localhost:8080/bead' },
          response: { content: { mimeType: 'application/prs.bead' }, status: 200 },
          startedDateTime: '2026-10-04T12:00:01.000Z',
        });
        fake.finish({
          getContent: () => {},
          request: { method: 'GET', url: 'http://localhost:8080/page.js' },
          response: { content: { mimeType: 'text/javascript' }, status: 200 },
          startedDateTime: '2026-10-04T12:00:00.000Z',
        });
      },
      [latin1Of(request), btoa(latin1Of(batch))] as const
    );
    await page.click('[data-tab="wire"]');

    await expect(page.locator('#wire .exchange')).toHaveCount(2);
    await expect(page.locator('#wire .request-line').first()).toHaveText('POST /bead');
    await expect(page.locator('#wire .exchange').first()).toContainText('nothing: a listen');
    await expect(page.locator('#wire .exchange').last()).toContainText(
      '→ REQUEST · #1 · token · 5 bytes'
    );
    await expect(page.locator('#wire .exchange').last()).toContainText('← RESULT · #1 · 2 bytes');
    await page
      .locator('#wire .exchange')
      .last()
      .locator('button', { hasText: 'Copy as conversation' })
      .click();
    await expect(page.locator('#toast')).toHaveText('Copied');
  });
});

test('round-trips participant retention and pause gaps with the initial reading and counts an imported unknown kind', async ({
  page,
}) => {
  await openPanel(page);
  const inspection = {
    id: 'ada',
    inbox: ['bead', 'i', 'ada'],
    incarnation: '0102',
    isLinked: true,
    names: ['echo'],
    gauges: { counts: { partsBytes: 0 }, ceilings: { partsBytes: 64 }, anomalies: [] },
  };
  await deliver(page, {
    type: 'sources',
    sources: [{ id: 5, protocol: 1, side: 'participant', inspection }],
  });
  const records = Array.from({ length: 1002 }, (_, index) => {
    return {
      kind: 'participant' as const,
      source: 5,
      at: 100 + index,
      event: 'parcel' as const,
      direction: 'rx' as const,
      parcelKind: 'PING',
      bytes: 28,
      sequence: index + 1,
      connection: 1,
      verdict: 'taken' as const,
    };
  });
  await deliver(page, { type: 'records', dropped: 0, droppedParticipants: 2, records });
  await page.click('[data-tab="broker"]');
  await expect(page.locator('#broker')).toContainText('4 let go');
  await page.click('#record');
  await deliver(page, {
    type: 'records',
    dropped: 0,
    droppedParticipants: 1,
    records: records.slice(0, 2),
  });
  await expect(page.locator('#broker')).toContainText('7 let go');
  await deliver(page, { type: 'sources', sources: [] });
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  const log = JSON.parse(await readFile(await download.path(), 'utf8')) as ILog;
  expect(log.version).toBe(2);
  expect(log.droppedParticipants).toBe(7);
  expect(log.records).toHaveLength(1000);
  expect(log.sources[0]?.inspection).toEqual(inspection);
  await page.locator('#import-file').setInputFiles({
    name: 'participant-log.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({ ...log, records: [...log.records, { kind: 'future', source: 5 }] })
    ),
  });
  await expect(page.locator('#toast')).toContainText('1 unknown records skipped');
  await expect(page.locator('#broker')).toContainText('ada · up');
  await expect(page.locator('#broker')).toContainText('7 let go');
  await deliver(page, {
    type: 'participants',
    inspections: [{ source: 5, inspection: { ...inspection, id: 'live-reading' } }],
  });
  await expect(page.locator('#broker')).not.toContainText('live-reading');
  await expect(page.locator('#broker tbody tr[data-event="link"]')).toHaveCount(0);
});

test('tells a stale page hook by an unanswered participant reading and by a protocol mismatch', async ({
  page,
}) => {
  await page.clock.install();
  await openPanel(page);
  await deliver(page, { type: 'page-connected' });
  await deliver(page, { type: 'sources', sources: [{ id: 1, side: 'participant', protocol: 1 }] });
  await expect(page.locator('#hook-notice')).toBeHidden();
  await page.clock.runFor(2_100);
  await expect(page.locator('#hook-notice')).toContainText(
    'reload the extension in chrome://extensions, then the page'
  );
  await deliver(page, { type: 'participants', inspections: [] });
  await expect(page.locator('#hook-notice')).toBeHidden();
  await deliver(page, { type: 'sources', sources: [{ id: 1, side: 'client', protocol: 99 }] });
  await expect(page.locator('#hook-notice')).toBeVisible();
});

test('reads runtime.lastError as its port closes, and says it reconnects', async ({ page }) => {
  await page.clock.install();
  await openPanel(page);
  await deliver(page, { type: 'page-connected' });
  await page.evaluate(() => {
    (globalThis as unknown as { fake: IFake }).fake.drop(
      'The page keeping the extension port is moved into back/forward cache'
    );
  });
  await expect(page.locator('#status')).toHaveText('reconnecting…');
  expect((await fakeOf(page)).lastErrorReads).toBe(1);
});

test('holds Broker selection, focus, pane scroll and keyed rows across the second and records added, newest first', async ({
  page,
}) => {
  await page.clock.install();
  await openPanel(page);
  await deliver(page, { type: 'page-connected' });
  await deliver(page, { type: 'sources', sources: [{ id: 1, side: 'participant', protocol: 1 }] });
  const records = Array.from({ length: 160 }, (_, index) => {
    return {
      kind: 'participant' as const,
      source: 1,
      event: 'parcel' as const,
      direction: 'tx' as const,
      parcelKind: 'DATA',
      sequence: index + 3,
      more: false,
      connection: 1,
      connectionHandle: 'server',
      topic: ['bead', 'i', 'reader'],
      at: T0 + index,
      bytes: 32,
      carriedBytes: 4,
    };
  });
  await deliver(page, { type: 'records', dropped: 0, records });
  await page.click('[data-tab="broker"]');
  const pane = page.getByRole('region', { name: 'Parcels, newest first' });
  const sequenceOf = (row: string) => {
    return page.locator(`#broker tbody tr${row} td:nth-child(6)`);
  };
  await expect(sequenceOf(':first-child')).toHaveText('162');
  await expect(sequenceOf(':last-child')).toHaveText('3');
  expect(
    await pane.evaluate((node) => {
      return node.scrollTop;
    })
  ).toBe(0);
  await deliver(page, {
    type: 'records',
    dropped: 0,
    records: [{ ...records[0], sequence: 163, at: T0 + 163 } as (typeof records)[number]],
  });
  await expect(page.locator('#broker tbody tr')).toHaveCount(161);
  await expect(sequenceOf(':first-child')).toHaveText('163');
  expect(
    await pane.evaluate((node) => {
      return node.scrollTop;
    })
  ).toBe(0);
  await pane.evaluate((node) => {
    node.scrollTop = 200;
    node.scrollLeft = 80;
  });
  await deliver(page, {
    type: 'records',
    dropped: 0,
    records: [{ ...records[0], sequence: 164, at: T0 + 164 } as (typeof records)[number]],
  });
  await expect(page.locator('#broker tbody tr')).toHaveCount(162);
  expect(
    await pane.evaluate((node) => {
      return node.scrollTop;
    })
  ).toBe(200);
  await page.locator('#broker tbody tr').nth(8).click();
  await expect(page.locator('#broker tr[aria-selected="true"]')).toHaveCount(1);
  await pane.evaluate((node) => {
    node.scrollTop = 200;
    node.scrollLeft = 80;
  });
  await page.locator('.participant-detail').evaluate((node) => {
    node.scrollTop = 40;
  });
  const before = await page.evaluate(() => {
    const pane = document.querySelector('.participant-table') as HTMLElement;
    const row = document.querySelector('#broker tr[aria-selected="true"]') as HTMLElement;
    Object.assign(globalThis, { heldParcel: row });
    return {
      key: row.dataset['row'],
      top: pane.scrollTop,
      left: pane.scrollLeft,
      detail: document.querySelector('.participant-detail')?.scrollTop,
    };
  });
  await page.clock.runFor(1_100);
  await deliver(page, { type: 'participants', inspections: [] });
  await deliver(page, {
    type: 'records',
    dropped: 0,
    records: [{ ...records[0], sequence: 200, at: T0 + 200 } as (typeof records)[number]],
  });
  await expect(page.locator('#broker tbody tr')).toHaveCount(163);
  expect(
    await page.evaluate(() => {
      const pane = document.querySelector('.participant-table') as HTMLElement;
      const row = document.querySelector('#broker tr[aria-selected="true"]') as HTMLElement;
      return {
        key: row.dataset['row'],
        top: pane.scrollTop,
        left: pane.scrollLeft,
        detail: document.querySelector('.participant-detail')?.scrollTop,
        same: row === (globalThis as unknown as { heldParcel: Element }).heldParcel,
        focused: document.activeElement === pane,
      };
    })
  ).toEqual({ ...before, same: true, focused: true });
  await pane.press('End');
  await expect(sequenceOf('[aria-selected="true"]')).toHaveText('3');
  await pane.press('Home');
  await expect(sequenceOf('[aria-selected="true"]')).toHaveText('200');
  await pane.press('ArrowDown');
  await expect(sequenceOf('[aria-selected="true"]')).toHaveText('164');
  await pane.press('Enter');
  await expect(page.locator('.participant-detail')).toBeFocused();
  await page.locator('.participant-detail').press('Escape');
  await expect(pane).toBeFocused();
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => {
      document.documentElement.dataset['colorScheme'] = value;
    }, theme);
    expect(await contrastOf(page, '#broker tr[aria-selected="true"]')).toBeGreaterThanOrEqual(4.5);
    expect(await contrastOf(page, '#broker .participant-controls button')).toBeGreaterThanOrEqual(
      4.5
    );
    for (const width of [1280, 480]) {
      await page.setViewportSize({ width, height: 800 });
      expect(
        await page.locator('#broker').evaluate((node) => {
          return node.scrollHeight <= node.clientHeight;
        })
      ).toBe(true);
      expect(
        await page.evaluate(() => {
          return document.documentElement.scrollHeight <= innerHeight;
        })
      ).toBe(true);
      // * every column within its pane at 1280 px, none scrolled to
      if (width === 1280) {
        expect(
          await pane.evaluate((node) => {
            return node.scrollWidth - node.clientWidth;
          })
        ).toBeLessThanOrEqual(0);
      }
      await page.screenshot({
        path: test
          .info()
          .outputPath(`broker-panel-${theme}-${width === 1280 ? 'wide' : 'narrow'}.png`),
      });
    }
  }
});

test('filters State and Metrics by procedure and tells their hidden counts while selectors keep unlabelled series', async ({
  page,
}) => {
  await openWithTraffic(page);
  await deliver(page, {
    type: 'expositions',
    expositions: [
      {
        source: 1,
        text: [
          'bead_client_call_started_total{rpc_method="1/metrics"} 2',
          'bead_client_call_started_total{rpc_method="1/reader"} 1',
          'hello_connections 3',
        ].join('\n'),
      },
    ],
  });
  await page.click('[data-tab="metrics"]');
  for (const [spec, visible] of [
    ['-metrics', ['reader']],
    ['metrics', ['metrics']],
    ['d(rx)', ['metrics', 'reader']],
    ['e(result)', ['metrics', 'reader']],
  ] as const) {
    await page.fill('#filter', spec);
    await expect(page.locator('#metrics tbody tr')).toHaveCount(visible.length);
    for (const name of visible) {
      await expect(page.locator(`#metrics tr[data-procedure="${name}"]`)).toHaveCount(1);
    }
    await expect(page.locator('#metrics .filter-count')).toHaveText(
      `${String(2 - visible.length)} hidden by the filter`
    );
    await expect(page.locator('#metrics pre')).toContainText('hello_connections 3');
  }
  await page.click('[data-tab="state"]');
  await page.fill('#filter', '-counter');
  await expect(page.locator('#state')).not.toContainText('counter #');
  await expect(page.locator('#state .filter-count')).toHaveText('1 hidden by the filter');
  await page.fill('#filter', 'counter');
  await expect(page.locator('#state')).toContainText('counter #');
  await expect(page.locator('#state')).not.toContainText('download #');
});

test('applies the one filter across Calls, Timeline and Broker, counts hidden rows, and exports every record through import', async ({
  page,
}) => {
  await openPanel(page);
  await deliver(page, { type: 'page-connected' });
  await deliver(page, {
    type: 'sources',
    sources: [
      { id: 1, side: 'client', protocol: 1 },
      { id: 10, side: 'participant', protocol: 1 },
    ],
  });
  const records: ActivityRecord[] = [];
  for (const [index, name] of ['stats', 'reader'].entries()) {
    const at = T0 + index * 10;
    const callId = index + 1;
    const step = {
      kind: 'call' as const,
      source: 1,
      callId,
      connectionHandle: 'server',
      procedureId: callId,
      procedureName: name,
      serviceId: 1,
      serviceRevision: 1,
      type: 'request',
      startedAt: at,
    };
    records.push({ ...step, direction: 'tx' });
    for (const direction of ['tx', 'rx'] as const) {
      const envelope = {
        kind: 'envelope' as const,
        source: 1,
        connectionHandle: 'server',
        direction,
        at: at + (direction === 'tx' ? 1 : 2),
        header: {
          kind: direction === 'tx' ? EnvelopeKind.REQUEST : EnvelopeKind.RESULT,
          callId,
          ...(direction === 'tx' ? { procedureId: callId, serviceId: 1, serviceRevision: 1 } : {}),
        },
      };
      const parcel = {
        kind: 'participant' as const,
        source: 10,
        event: 'parcel' as const,
        direction,
        connection: 1,
        connectionHandle: 'server',
        parcelKind: 'DATA',
        sequence: index + 3,
        more: false,
        at: envelope.at + (direction === 'tx' ? 0.1 : -0.1),
        verdict: direction === 'rx' ? ('taken' as const) : undefined,
      };
      records.push(...(direction === 'tx' ? [envelope, parcel] : [parcel, envelope]));
    }
    records.push({ ...step, direction: 'rx', duration: 3 });
  }
  records.push({
    kind: 'participant',
    source: 10,
    event: 'parcel',
    direction: 'tx',
    connection: 1,
    connectionHandle: 'server',
    parcelKind: 'PING',
    sequence: 5,
    at: T0 + 30,
  });
  await deliver(page, { type: 'records', dropped: 0, records });
  await page.click('[data-tab="broker"]');
  for (const spec of ['-stats', 'reader', 'd(rx)', 'e(result)']) {
    await page.fill('#filter', spec);
    await expect(page.locator('#broker tbody tr')).toHaveCount(3);
    await expect(page.locator('#broker .filter-count')).toHaveText('2 hidden by the filter');
    await expect(page.locator('#broker tbody')).toContainText('PING');
  }
  await page.fill('#filter', '-stats');
  await expect(page.locator('#broker tr[data-procedure="reader"]')).toHaveCount(2);
  await expect(page.locator('#broker tr[data-procedure="stats"]')).toHaveCount(0);
  await page.click('[data-tab="calls"]');
  await expect(page.locator('#calls tr.call')).toHaveCount(1);
  await expect(page.locator('#footer .filter-count')).toHaveText('1 hidden by the filter');
  await page.locator('#calls [data-twist]').click();
  await page.fill('#filter', 'reader,e(result)');
  await expect(page.locator('#calls tr.envelope')).toHaveCount(1);
  await expect(page.locator('#footer .filter-count')).toHaveText('2 hidden by the filter');
  await page.fill('#filter', '-stats');
  await page.click('[data-tab="timeline"]');
  await expect(page.locator('#timeline')).toContainText('reader');
  await expect(page.locator('#timeline')).not.toContainText('stats');
  await expect(page.locator('#timeline .filter-count')).toHaveText('1 hidden by the filter');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  const log = JSON.parse(await readFile(await download.path(), 'utf8')) as ILog;
  expect(log.records).toHaveLength(records.length);
  await page.locator('#import-file').setInputFiles({
    name: 'capture.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(log)),
  });
  await page.click('[data-tab="broker"]');
  await expect(page.locator('#broker tbody tr')).toHaveCount(3);
  await page.locator('#import-file').setInputFiles({
    name: 'gap.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...log, droppedParticipants: 1 })),
  });
  await expect(page.locator('#broker tbody tr')).toHaveCount(5);
  await expect(page.locator('#broker .filter-count')).toHaveText('0 hidden by the filter');
});

for (const [tab, selector] of [
  ['calls', '#calls tr.call .twist'],
  ['timeline', '#timeline button'],
  ['state', '#live'],
  ['metrics', '#metrics tbody button'],
  ['wire', '#wire .exchange button'],
] as const) {
  test(`keeps the ${tab} view's focused element through the second and records added`, async ({
    page,
  }) => {
    await page.clock.install();
    await openWithTraffic(page);
    await deliver(page, {
      type: 'expositions',
      expositions: [
        {
          source: 1,
          text: 'bead_client_call_started_total{rpc_method="1/reader"} 1',
        },
      ],
    });
    await page.evaluate(() => {
      (globalThis as unknown as { fake: IFake }).fake.finish({
        startedDateTime: new Date().toISOString(),
        request: {
          method: 'POST',
          url: 'http://localhost/bead',
          postData: { mimeType: 'application/prs.bead', text: '' },
        },
        response: { status: 200, content: { mimeType: 'application/prs.bead' } },
        getContent: (callback: (text: string, encoding: string) => void) => {
          callback('', '');
        },
      });
    });
    await page.click(`[data-tab="${tab}"]`);
    const element = page.locator(selector).first();
    await element.focus();
    await element.evaluate((node) => {
      Object.assign(globalThis, { heldFocus: node });
    });
    await deliver(page, {
      type: 'records',
      dropped: 0,
      records: [
        {
          kind: 'call',
          source: 1,
          callId: 999,
          connectionHandle: 'server',
          procedureName: 'flight',
          procedureId: 999,
          serviceId: 1,
          serviceRevision: 1,
          type: 'request',
          direction: 'tx',
          startedAt: Date.now(),
        },
      ],
    });
    await page.clock.runFor(1_100);
    if (tab === 'metrics') {
      await deliver(page, {
        type: 'expositions',
        expositions: [
          {
            source: 1,
            text: 'bead_client_call_started_total{rpc_method="1/reader"} 2',
          },
        ],
      });
    }
    await expect
      .poll(async () => {
        return page.evaluate(() => {
          const { heldFocus } = globalThis as unknown as { heldFocus: Element };
          return heldFocus.isConnected && document.activeElement === heldFocus;
        });
      })
      .toBe(true);
  });
}
