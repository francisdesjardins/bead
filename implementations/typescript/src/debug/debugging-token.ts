// ── Debugging token ───────────────────────────────────────────────────────────

// Who reads a debugging point (debugging 14.11; decision 0065): the token its application gives, as
// the credentials any server of Bead's takes. It knows no source, no record and no transport.

// dependencies

import { createHash, timingSafeEqual } from 'node:crypto';
import type { ICredentials } from '../router/types';
import type { IClock } from '../runtime/clock';
import { ProgrammerError } from '../transport/errors';

// constants

/** The least a point's token holds (debugging 14.11). */
const LEAST_TOKEN_LENGTH = 32;

/** RFC 6750 §2.1: a `b64token`, as spec 13.13 reads one. */
const TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/;

/** How long the session a token opens lasts, in seconds: a day. */
const SESSION_SECONDS = 86_400;

/** Who the point's sessions are of, and for: names of its own, since it alone reads them. */
const AUDIENCE = 'bead-debugging';
const SUBJECT = 'tool';

// helpers

const digestOf = (text: string): Buffer => {
  return createHash('sha256').update(text).digest();
};

// definition

/**
 * The credentials of a point read with `token` alone. A {@link ProgrammerError} for one too short or
 * off its grammar, whose words never hold it.
 */
export const debuggingCredentialsOf = (token: string, clock: IClock): ICredentials => {
  if (token.length < LEAST_TOKEN_LENGTH || !TOKEN.test(token)) {
    throw new ProgrammerError(
      `a debugging point's token is ${String(LEAST_TOKEN_LENGTH)} characters at least, of an access token's grammar`
    );
  }

  // ! digests, compared in constant time: neither the token's text nor its length shows in how long
  // a refusal takes
  const expected = digestOf(token);

  return {
    audiences: [AUDIENCE],
    verifyAccessToken: (given) => {
      return timingSafeEqual(digestOf(given), expected)
        ? {
            aud: AUDIENCE,
            exp: Math.floor(clock.Date.now() / 1_000) + SESSION_SECONDS,
            iss: AUDIENCE,
            sub: SUBJECT,
          }
        : undefined;
    },
  };
};
