// ── Lines ─────────────────────────────────────────────────────────────────────

// How the C# and the Rust targets write their code: as lines of text, one level of indentation
// `INDENT`, four spaces, as `dotnet format` and rustfmt indent alike. A template gathers its lines
// in arrays, a level's indentation written before each line; a body written a line at a time is
// `printerOf`'s, each line at its depth; a statement whose value spans lines is `statementOf`'s.
// The TypeScript target writes through protoplugin's `GeneratedFile` instead. What `init` writes in
// each language is lines too: `joined` and `indented`. This module imports nothing.

// constants

/** One level of indentation, `dotnet format`'s and rustfmt's. */
export const INDENT = '    ';

// definition

/** A printer into `lines`: each line at `depth` levels of `INDENT`, an empty line left empty. */
export const printerOf = (lines: string[]): ((depth: number, line: string) => void) => {
  return (depth, line) => {
    lines.push(line === '' ? '' : `${INDENT.repeat(depth)}${line}`);
  };
};

/** `lines` one level of `indent` in, each line of a joined piece among them, an empty one kept empty. */
export const indented = (indent: string, lines: readonly string[]): string[] => {
  return lines.flatMap((line) => {
    return line.split('\n').map((each) => {
      return each === '' ? '' : `${indent}${each}`;
    });
  });
};

/** `details.lines`, an expression's, after `head` on its first line, then `tail` on its last. */
export const joined = (
  head: string,
  details: { readonly lines: readonly string[]; readonly tail: string }
): string[] => {
  const [first, ...rest] = details.lines;

  return rest.length === 0
    ? [`${head}${String(first)}${details.tail}`]
    : [`${head}${String(first)}`, ...rest.slice(0, -1), `${String(rest.at(-1))}${details.tail}`];
};

/**
 * A statement, `head` then a value of several lines at `details.indent`, its last line ending it
 * with `;`: `head` and a value of one line on one line.
 */
export const statementOf = (
  head: string,
  details: { readonly value: readonly string[]; readonly indent: string }
): string[] => {
  return joined(`${details.indent}${head}`, { lines: details.value, tail: ';' });
};
