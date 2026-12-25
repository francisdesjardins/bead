// ── Field value ───────────────────────────────────────────────────────────────

// constants

// a field's value, and so a credential an `Authorization` carries (RFC 9110 §5.5): visible ASCII,
// spaces and tabs alone, none first or last, which a field cannot keep
const FIELD_VALUE = /^(?:[!-~](?:[\t -~]*[!-~])?)?$/u;

// definition

/**
 * Whether `value` is a field value (RFC 9110 §5.5), as a credential every client writes must be
 * (spec 15.5): visible ASCII, spaces and tabs alone, none first or last, which a field cannot keep
 * and a server would read trimmed.
 */
export const isFieldValue = (value: string): boolean => {
  return FIELD_VALUE.test(value);
};
