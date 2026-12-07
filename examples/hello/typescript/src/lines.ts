// ── Lines ────────────────────────────────────────────────────────────────────

// What a line of the client's or the server's shows of an error, which the C# and Rust halves show
// alike (spec 7.7).

// dependencies

import { escapedOf, FailureError } from '@francisdesjardins/bead/client';

// definition

/** An error's line: a failure's message as the library wrote it, escaped already; any other escaped. */
export const lineOf = (error: unknown): string => {
  return error instanceof FailureError
    ? error.message
    : escapedOf(error instanceof Error ? error.message : String(error));
};
