// constants

// the characters JSON writes short, by their UTF-16 unit
const SHORT_ESCAPES: ReadonlyMap<number, string> = new Map([
  [0x08, '\\b'],
  [0x09, '\\t'],
  [0x0a, '\\n'],
  [0x0c, '\\f'],
  [0x0d, '\\r'],
  [0x22, '\\"'],
  [0x5c, '\\\\'],
]);

// helpers

/**
 * Whether a UTF-16 unit is written `\u` and four digits: C0, DEL, C1, the line and paragraph
 * separators and UAX #9's explicit formatting characters (spec 7.7).
 */
const isEscaped = (unit: number): boolean => {
  return (
    unit <= 0x1f ||
    (unit >= 0x7f && unit <= 0x9f) ||
    (unit >= 0x2028 && unit <= 0x202e) ||
    (unit >= 0x2066 && unit <= 0x2069)
  );
};

/**
 * `text` escaped as a failure's message writes its detail (spec 7.7). `"` and `\` take a backslash,
 * and the five controls JSON writes short are written so. The rest of C0, DEL, C1, U+2028, U+2029,
 * U+202A to U+202E and U+2066 to U+2069 are written `\u` and four lower-case hexadecimal digits.
 * Between quotation marks, the result reads back as a JSON string's body. A surrogate alone passes
 * as it is, and a UTF-8 writer writes it as U+FFFD.
 */
export const escapedOf = (text: string): string => {
  return writtenOf(text, () => {
    return true;
  });
};

/** `text` with each unit `takes` takes, of those spec 7.7 names, written as its escape. */
export const writtenOf = (text: string, takes: (unit: number) => boolean): string => {
  let escaped = '';
  let from = 0;

  // every escaped code point is in the BMP, so a UTF-16 unit is enough
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    const written =
      SHORT_ESCAPES.get(unit) ??
      (isEscaped(unit) ? `\\u${unit.toString(16).padStart(4, '0')}` : undefined);

    if (written !== undefined && takes(unit)) {
      escaped += text.slice(from, index) + written;
      from = index + 1;
    }
  }

  return from === 0 ? text : escaped + text.slice(from);
};
