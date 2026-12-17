// ── Written of ────────────────────────────────────────────────────────────────

// helpers

// whether `value` is an array; a revoked proxy throws on the question, and is written as an object
const isArray = (value: unknown): boolean => {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
};

// definition

/**
 * A refused value as a refusal writes it, never throwing: a whole number in plain digits, past 2⁵³
 * too, never an exponent, another number as JavaScript writes it, a bigint with its `n`, `undefined`
 * as `undefined`, and a string, a boolean or `null` as JSON writes it. Anything else is written by
 * its kind, `an array`, `an object`, `a function` or `a symbol`, so a value that would read as a
 * number its range takes is never written as one.
 *
 * @example
 * writtenOf(1e21); // '1000000000000000000000'
 * writtenOf(64n); // '64n'
 * writtenOf('64'); // '"64"'
 * writtenOf(new Number(64)); // 'an object'
 */
export const writtenOf = (value: unknown): string => {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(BigInt(value)) : String(value);
  }

  if (typeof value === 'bigint') {
    return `${String(value)}n`;
  }

  if (value === undefined) {
    return 'undefined';
  }

  // ! JSON.stringify sees a primitive alone: an object's toJSON, a bigint in it or a cycle would
  // write a number its range takes, or throw
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }

  if (typeof value === 'function') {
    return 'a function';
  }

  if (typeof value === 'symbol') {
    return 'a symbol';
  }

  return isArray(value) ? 'an array' : 'an object';
};
