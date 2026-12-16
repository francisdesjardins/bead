// ── URL path ──────────────────────────────────────────────────────────────────

import { escapedOf } from '../../router/shared/errors';

// constants

// what the URL Standard removes from a URL's text before it parses: a tab and a line break
const TAB_OR_NEWLINE = /[\t\n\r]/gu;

// the path percent-encode set's members past the C0 controls and below DEL, `|` among them
const ENCODED: ReadonlySet<string> = new Set([
  ' ',
  '"',
  '#',
  '<',
  '>',
  '?',
  '^',
  '`',
  '{',
  '|',
  '}',
]);

// a segment's spellings that read as `.` and as `..`, in ASCII lower case
const SINGLE_DOTS: ReadonlySet<string> = new Set(['.', '%2e']);
const DOUBLE_DOTS: ReadonlySet<string> = new Set(['..', '.%2e', '%2e.', '%2e%2e']);

// what a written path must never hold: the escape of NUL, which every Bead server refuses
const NUL_ESCAPE = '%00';

const encoder = new TextEncoder();

// helpers

/** `text` in ASCII lower case, every other character as it is. */
const asciiLowerOf = (text: string): string => {
  return text.replaceAll(/[A-Z]/gu, (letter) => {
    return letter.toLowerCase();
  });
};

/** Whether a code point is in the path percent-encode set, or is `|`. */
const isEncoded = (character: string): boolean => {
  const code = character.codePointAt(0) ?? 0;

  return code <= 0x1f || code > 0x7e || ENCODED.has(character);
};

/** A segment, each code point of the set written as its UTF-8 octets' escapes, in upper case. */
const segmentOf = (segment: string): string => {
  let written = '';

  // ! by code point: a pair's two halves are one character, and a lone surrogate is U+FFFD's octets
  for (const character of segment) {
    if (isEncoded(character)) {
      for (const octet of encoder.encode(character)) {
        written += `%${octet.toString(16).toUpperCase().padStart(2, '0')}`;
      }
    } else {
      written += character;
    }
  }

  return written;
};

// definition

/**
 * The path a transport's `pathname` writes (spec 15.40): what the URL Standard's `pathname` setter
 * writes for a special URL's path, but with `|` written `%7C`, as a Chromium page writes it. It is
 * ported by hand, so no engine changes it. Tabs and line breaks are removed first. A first `/` or
 * `\` opens the path, every other `\` reads as `/`, and the dot segments are resolved, `%2e` in any
 * case among their spellings. Each code point of the path percent-encode set is written as the
 * escapes of its UTF-8 octets, in upper case. Every other character is kept, a `%` among them. None
 * when the written path holds `%00`, which no Bead server takes.
 *
 * @see https://url.spec.whatwg.org/#dom-url-pathname
 * @see https://url.spec.whatwg.org/#path-state
 * @see https://url.spec.whatwg.org/#path-percent-encode-set
 */
export const pathnameOf = (pathname: string): string | undefined => {
  const removed = pathname.replace(TAB_OR_NEWLINE, '');
  const opened = removed.startsWith('/') || removed.startsWith('\\') ? removed.slice(1) : removed;
  const segments = opened.split(/[/\\]/u);
  const path: string[] = [];

  for (const [index, segment] of segments.entries()) {
    const isLast = index === segments.length - 1;
    const spelled = asciiLowerOf(segment);

    if (DOUBLE_DOTS.has(spelled)) {
      path.pop();
    }

    if (DOUBLE_DOTS.has(spelled) || SINGLE_DOTS.has(spelled)) {
      // a final dot segment leaves the path ending in `/`
      if (isLast) {
        path.push('');
      }
    } else {
      path.push(segmentOf(segment));
    }
  }

  const written = `/${path.join('/')}`;

  return written.includes(NUL_ESCAPE) ? undefined : written;
};

/** The words that refuse a `pathname` whose written path holds `%00`, named escaped (spec 7.7). */
export const pathnameRefusalOf = (pathname: string): string => {
  return `the pathname "${escapedOf(pathname)}" writes a path that holds %00, which no Bead server takes`;
};
