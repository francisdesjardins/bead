// ── URL path ──────────────────────────────────────────────────────────────────

import { escapedOf } from '../failures/escaped';

// constants

// what the URL Standard removes from a URL's text before it parses: a tab and a line break
const TAB_OR_NEWLINE = /[\t\n\r]/gu;

// what a path percent-encodes past the C0 controls and below DEL: the URL Standard's path
// percent-encode set, and `[`, `]` and `|`, which RFC 3986 §3.3 leaves out of a path
const PATH_ENCODED: ReadonlySet<string> = new Set(' "#<>?[]^`{|}');

// what a broker's query percent-encodes there: the special-query percent-encode set, and what RFC
// 3986 §3.4 leaves out of a query
const QUERY_ENCODED: ReadonlySet<string> = new Set(' "#\'<>[]^`{|}');

// a `%` that opens no escape (RFC 3986 §2.1)
const LONE_PERCENT = /%(?![0-9A-Fa-f]{2})/gu;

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

/** `text`, each code point of `encoded` or past `~` as its UTF-8 octets' escapes, in upper case. */
const writtenOf = (text: string, encoded: ReadonlySet<string>): string => {
  let written = '';

  // ! by code point: a pair's two halves are one character, and a lone surrogate is U+FFFD's octets
  for (const character of text.replace(LONE_PERCENT, '%25')) {
    const code = character.codePointAt(0) ?? 0;

    if (code <= 0x1f || code > 0x7e || encoded.has(character)) {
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

/** The path `text` writes (spec 15.40), a `%00` kept as given. */
export const writtenPathOf = (text: string): string => {
  const removed = text.replace(TAB_OR_NEWLINE, '');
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
      path.push(writtenOf(segment, PATH_ENCODED));
    }
  }

  return `/${path.join('/')}`;
};

/**
 * The path a transport's `pathname` writes (spec 15.40): what the URL Standard's `pathname` setter
 * writes for a special URL's path, held to RFC 3986 §3.3. It is ported by hand, so no engine changes
 * it. Tabs and line breaks are removed first. A first `/` or `\` opens the path, every other `\`
 * reads as `/`, and the dot segments are resolved, `%2e` in any case among their spellings. Each
 * code point of the path percent-encode set is written as the escapes of its UTF-8 octets, in upper
 * case, and so are `[`, `]`, `|` and a `%` that opens no escape, which the setter keeps. Every other
 * character is kept, an escape as given. None when the written path holds `%00`, which no Bead
 * server takes.
 *
 * @see https://url.spec.whatwg.org/#dom-url-pathname
 * @see https://url.spec.whatwg.org/#path-state
 * @see https://url.spec.whatwg.org/#path-percent-encode-set
 */
export const pathnameOf = (pathname: string): string | undefined => {
  const written = writtenPathOf(pathname);

  return written.includes(NUL_ESCAPE) ? undefined : written;
};

/**
 * The request target a broker's WebSocket `url` writes (spec 15.26), `url` of the form its adapter
 * judged: its path written as {@link pathnameOf} writes one, `%00` among what it may hold, then its
 * query, each in RFC 3986's grammar, its fragment left out.
 *
 * @see https://url.spec.whatwg.org/#special-query-percent-encode-set
 */
export const brokerTargetOf = (url: string): string => {
  const removed = url.replace(TAB_OR_NEWLINE, '');
  let end = removed.length;

  while (end > 0 && removed.charCodeAt(end - 1) <= 0x20) {
    end -= 1;
  }

  const text = removed.slice(removed.indexOf('://') + 3, end).split('#', 1)[0] ?? '';
  const query = text.indexOf('?');
  const [named, asked] = query === -1 ? [text, ''] : [text.slice(0, query), text.slice(query + 1)];
  const slash = named.indexOf('/');
  const path = writtenPathOf(slash === -1 ? '' : named.slice(slash));

  return query === -1 ? path : `${path}?${writtenOf(asked, QUERY_ENCODED)}`;
};

/** The words that refuse a `pathname` whose written path holds `%00`, named escaped (spec 7.7). */
export const pathnameRefusalOf = (pathname: string): string => {
  return `the pathname "${escapedOf(pathname)}" writes a path that holds %00, which no Bead server takes`;
};
