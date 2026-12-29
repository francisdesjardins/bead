// ── Subprotocols ──────────────────────────────────────────────────────────────

// ! a page's client reads this module, so it imports nothing of Node's, nor a module that does

// constants

// a `token` (RFC 9110 §5.6.2)
const TOKEN = /^[\d!#$%&'*+\-.^_`|~A-Za-z]+$/u;

// definition

/** Whether `value` is a `token` (RFC 9110 §5.6.2), as a subprotocol's name is. */
export const isToken = (value: string): boolean => {
  return TOKEN.test(value);
};

/** Whether a client offers these tokens, each distinct in any ASCII case (spec 15.2). */
export const isOfferedList = (protocols: unknown): boolean => {
  if (protocols === undefined) {
    return true;
  }

  if (!Array.isArray(protocols)) {
    return false;
  }

  const seen = new Set<string>();

  for (const protocol of protocols) {
    if (typeof protocol !== 'string' || !isToken(protocol)) {
      return false;
    }

    const key = protocol.toLowerCase();

    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
  }

  return true;
};
