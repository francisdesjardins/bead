// ── A table's columns, resized ────────────────────────────────────────────────

// Each heading that names a column, `data-column`, takes a grip at its right edge: WAI-ARIA APG's
// Window Splitter, its value the column's width in pixels. A drag or the arrows move it, a double
// click or Enter fits the column to what it holds, and Home sends it to its least, its heading
// whole. A column nobody resized keeps the width its table gives it. The rows are drawn again and
// again, so a width is a rule of a sheet, never a style of a cell.

// dependencies

import { make } from './dom';

// interfaces

/** The widths a reader gave a table's columns, by the name each heading has. */
export type ColumnWidths = Readonly<Record<string, number>>;

export interface IColumnsOptions {
  /** Told the widths each time a reader is done with one. */
  onWidths?: ((widths: ColumnWidths) => void) | undefined;
  /** The widths to start from. */
  widths?: ColumnWidths | undefined;
}

// constants

/** The least a column goes to, whatever its heading: a grip's own reach, twice. */
const LEAST = 48;

/** The most a reader gives a column, by hand or by its fit. */
const MOST = 2_000;

/** What an arrow moves a grip by. */
const STEP = 10;

/** What a fitted column leaves of the list beside it, so its grip stays in sight. */
const BESIDE = 24;

// helpers

const isWidth = (value: unknown): value is number => {
  return typeof value === 'number' && Number.isFinite(value) && value >= LEAST && value <= MOST;
};

const clamp = (value: number, { max, min }: { max: number; min: number }): number => {
  return Math.round(Math.min(max, Math.max(min, value)));
};

// what a heading keeps beside its words: its padding, and at its right all its grip covers
const besideWordsOf = (heading: HTMLElement): number => {
  const { paddingLeft, paddingRight } = getComputedStyle(heading);
  const covered = heading.querySelector<HTMLElement>('.grip')?.offsetWidth ?? 0;

  return Number.parseFloat(paddingLeft) + Math.max(Number.parseFloat(paddingRight), covered);
};

/** The least a column goes to: its heading whole, clear of its grip. */
const leastOf = (heading: HTMLElement): number => {
  const words = document.createRange();

  words.selectNodeContents(heading.firstChild ?? heading);

  return Math.max(LEAST, Math.ceil(words.getBoundingClientRect().width + besideWordsOf(heading)));
};

// definition

/** The widths `text` holds for the table `id`, as {@link widthsTextOf} wrote them; none otherwise. */
export const widthsOf = (text: string | null, id: string): ColumnWidths => {
  try {
    const tables = JSON.parse(text ?? '{}') as Record<string, Record<string, unknown>> | null;

    return Object.fromEntries(
      Object.entries(tables?.[id] ?? {}).filter((entry): entry is [string, number] => {
        return isWidth(entry[1]);
      })
    );
  } catch {
    return {};
  }
};

/** Every table's widths as text, by its id. */
export const widthsTextOf = (tables: Readonly<Record<string, ColumnWidths>>): string => {
  return JSON.stringify(tables);
};

/** Gives each column `table` names a grip, and the width its reader last gave it. */
export const resizeColumns = (table: HTMLTableElement, options?: IColumnsOptions): void => {
  const sheet = new CSSStyleSheet();
  const widths = new Map(Object.entries(options?.widths ?? {}));
  const headings = [...table.querySelectorAll<HTMLElement>('th[data-column]')];

  const cellsOf = (heading: HTMLElement): string => {
    const place = [...(heading.parentElement?.children ?? [])].indexOf(heading) + 1;

    return `#${table.id} tr > :nth-child(${String(place)}):not([colspan])`;
  };

  // * the column that fills its table takes a width as its least, and the panel's sheet says what
  // stands beside it: `is-filled` and `--fill-width` tell it
  const apply = (): void => {
    const rules = headings.flatMap((heading) => {
      const width = widths.get(heading.dataset['column'] ?? '');

      if (width === undefined) {
        return [];
      }

      const px = `${String(width)}px`;

      return [
        heading.dataset['fills'] === undefined
          ? `${cellsOf(heading)} { overflow: hidden; width: ${px}; min-width: ${px}; max-width: ${px}; text-overflow: ellipsis; }`
          : `${cellsOf(heading)} { min-width: ${px}; }`,
      ];
    });
    const filling = headings.find(({ dataset }) => {
      return dataset['fills'] !== undefined;
    });
    const fill = widths.get(filling?.dataset['column'] ?? '');

    sheet.replaceSync(rules.join('\n'));
    table.classList.toggle('is-filled', fill !== undefined);
    table.style.setProperty('--fill-width', fill === undefined ? '' : `${String(fill)}px`);
  };

  // what a column holds at its widest, read with its table drawn as narrow as its cells let it
  const fitOf = (heading: HTMLElement): number => {
    const list = table.parentElement;
    const scrolled = list?.scrollLeft ?? 0;

    table.classList.remove('is-filled');
    sheet.replaceSync(
      `#${table.id} { width: 0; } ${cellsOf(heading)} { width: auto; min-width: 0; max-width: none; }`
    );

    const { width } = heading.getBoundingClientRect();

    apply();

    // a table that narrow scrolled its list back to its start
    if (list !== null) {
      list.scrollLeft = scrolled;
    }

    return Math.ceil(width);
  };

  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  apply();

  for (const heading of headings) {
    const column = heading.dataset['column'] ?? '';
    const words = heading.textContent.trim();
    const grip = make('span', {
      attributes: {
        'aria-label': `Width of ${words}`,
        'aria-orientation': 'vertical',
        'aria-valuemax': String(MOST),
        role: 'separator',
        tabindex: '0',
        title: 'Drag to resize, double-click to fit',
      },
      className: 'grip',
    });
    let drag: { from: number; isMoved: boolean; width: number } | undefined;

    const widthNow = (): number => {
      return heading.getBoundingClientRect().width;
    };
    const tell = (): void => {
      grip.setAttribute('aria-valuemin', String(leastOf(heading)));
      grip.setAttribute('aria-valuenow', String(Math.round(widthNow())));
    };
    const give = (width: number): void => {
      widths.set(column, clamp(width, { max: MOST, min: leastOf(heading) }));
      apply();
      tell();
    };
    const done = (): void => {
      options?.onWidths?.(Object.fromEntries(widths));
    };
    const fit = (): void => {
      const room = (table.parentElement?.clientWidth ?? MOST) - BESIDE;

      give(Math.min(fitOf(heading), room));
      done();
    };

    grip.addEventListener('focus', tell);
    grip.addEventListener('dblclick', fit);
    grip.addEventListener('keydown', (event) => {
      const next =
        event.key === 'ArrowLeft'
          ? widthNow() - STEP
          : event.key === 'ArrowRight'
            ? widthNow() + STEP
            : event.key === 'Home'
              ? 0
              : undefined;

      if (next === undefined && event.key !== 'Enter') {
        return;
      }

      event.preventDefault();
      // ! the list's own arrows step through its rows: a grip's are the grip's alone
      event.stopPropagation();

      if (next === undefined) {
        fit();
      } else {
        give(next);
        done();
      }
    });
    grip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) {
        return;
      }

      event.preventDefault();
      grip.focus({ focusVisible: false });
      grip.setPointerCapture(event.pointerId);
      grip.classList.add('is-dragging');
      drag = { from: event.clientX, isMoved: false, width: widthNow() };
    });
    grip.addEventListener('pointermove', (event) => {
      if (drag === undefined || (!drag.isMoved && event.clientX === drag.from)) {
        return;
      }

      drag.isMoved = true;
      give(drag.width + event.clientX - drag.from);
    });
    grip.addEventListener('lostpointercapture', () => {
      const isMoved = drag?.isMoved === true;

      drag = undefined;
      grip.classList.remove('is-dragging');

      if (isMoved) {
        done();
      }
    });
    // its own words name it, without its grip's
    heading.setAttribute('aria-label', words);
    heading.append(grip);
    tell();
  }
};
