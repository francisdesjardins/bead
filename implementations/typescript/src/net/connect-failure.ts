// ── A connect's failure ───────────────────────────────────────────────────────

// helpers

/** The error at the end of `reason`'s causes, the first address's where a host has several. */
const innermostOf = (reason: Error): Error => {
  const seen = new Set<Error>();
  let at = reason;

  // ! a chain an application's fetch gives may close on itself
  while (!seen.has(at)) {
    seen.add(at);

    const next: unknown = at instanceof AggregateError ? at.errors[0] : at.cause;

    if (!(next instanceof Error)) {
      break;
    }

    at = next;
  }

  return at;
};

// definition

/**
 * What a connect that opened no connection says: `said`, then the words of `reason`'s innermost
 * cause where `said` does not hold them: `fetch failed: getaddrinfo ENOTFOUND nowhere.invalid`. A
 * page's fetch and WebSocket give none. A URL named there loses its user and its password.
 */
export const connectWordsOf = (said: string, reason: unknown): string => {
  const cause = reason instanceof Error ? innermostOf(reason).message : '';

  const words = cause === '' || said.includes(cause) ? said : `${said}: ${cause}`;

  // ! an application's fetch may name a proxy by its whole URL, its password in it (RFC 3986 §3.2.1)
  return words.replace(/:\/\/[^\s/?#]*@/gu, '://');
};
