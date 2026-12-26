// ── An error's line ───────────────────────────────────────────────────────────

// dependencies

import { writtenOf } from './escaped';
import { thrownMessage } from '../runtime/thrown-message';

// helpers

/** An `Error`'s message, or `error` itself where it is none or cannot be read. */
const messageOf = (error: unknown): unknown => {
  // ! a message may be a getter that throws, and a revoked proxy throws on `instanceof`
  try {
    return error instanceof Error ? error.message : error;
  } catch {
    return error;
  }
};

// definition

/**
 * An error, or any thrown value, as one line of a program shows it: its message alone, each
 * character that would break the line or act on a terminal written as `escapedOf` writes it. `"` and
 * `\` stay as they are, so a message whose text is escaped already, a failure's among them (spec
 * 7.7), is given back as it is. A thrown value that is no `Error` is written as itself where it is a
 * primitive but a symbol, and `Non-error thrown` otherwise.
 *
 * It is a line of its own: a log that puts it in a field, quoted or JSON, encodes it as that format asks,
 * as it does any text, since a `"` in it closes a quoted field.
 */
export const errorLineOf = (error: unknown): string => {
  return writtenOf(thrownMessage(messageOf(error)), (unit) => {
    return unit !== 0x22 && unit !== 0x5c;
  });
};
