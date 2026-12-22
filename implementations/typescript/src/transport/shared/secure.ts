// ── Secure ────────────────────────────────────────────────────────────────────

// constants

// an IPv4 address as a URL's host is written once parsed: four decimal numbers
const IPV4 = /^(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u;

// the schemes under TLS
const SECURE_SCHEMES: ReadonlySet<string> = new Set(['https:', 'wss:']);

// what the URL parser reads around a host, where the host parser refuses it: a tab or a newline,
// which it removes, and what ends a host or opens its userinfo
const AROUND_A_HOST = /[\t\n\r/?#\\@]/u;

// what the URL Standard removes from a URL's text before it parses: a tab and a line break
const TAB_OR_NEWLINE = /[\t\n\r]/gu;

// a scheme and its colon, as a URL's text opens with one (RFC 3986 §3.1)
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/u;

// what ends an authority: a path, a query or a fragment
const PAST_AN_AUTHORITY = /[/?#]/u;

// a host name's label as the host parser writes it: 1 to 63 octets of letters, digits, `-` and `_`,
// no `-` at either end (RFC 1123 §2.1, RFC 2181 §11)
const LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/u;

// the octets of a host name, its final dot left out (RFC 2181 §11)
const LONGEST_NAME = 253;

// the prefix of a label that holds Punycode (RFC 5890 §2.3.2.5)
const ACE_PREFIX = 'xn--';

// RFC 3492 §5's parameters for IDNA
const PUNYCODE = Object.freeze({
  base: 36,
  damp: 700,
  initialBias: 72,
  initialN: 0x80,
  skew: 38,
  tMax: 26,
  tMin: 1,
});

// the bound RFC 3492 §6.2 checks its integers' overflow against
const MAXIMUM_INTEGER = 0x7f_ff_ff_ff;

// the highest Unicode code point
const HIGHEST_CODE_POINT = 0x10_ff_ff;

// helpers

/**
 * Whether a code point is set aside before a URL's text: a C0 control, a space, U+00A0 or U+FEFF;
 * every side names these alone, never its platform's trim.
 */
const isLeading = (code: number): boolean => {
  return code <= 0x20 || code === 0xa0 || code === 0xfeff;
};

/** Whether the span of `text` from `start` holds an `@`: past its run of `/` and `\`, to its end. */
const spanHoldsAt = (text: string, start: number): boolean => {
  let from = start;

  while (text[from] === '/' || text[from] === '\\') {
    from += 1;
  }

  const rest = text.slice(from);
  const end = rest.search(PAST_AN_AUTHORITY);

  return (end === -1 ? rest : rest.slice(0, end)).includes('@');
};

/** RFC 3492 §6.1's bias adaptation. */
const adaptedOf = (delta: number, options: { firstTime: boolean; points: number }): number => {
  const { base, damp, skew, tMax, tMin } = PUNYCODE;
  let scaled = Math.floor(options.firstTime ? delta / damp : delta / 2);
  let k = 0;

  scaled += Math.floor(scaled / options.points);

  while (scaled > ((base - tMin) * tMax) / 2) {
    scaled = Math.floor(scaled / (base - tMin));
    k += base;
  }

  return k + Math.floor(((base - tMin + 1) * scaled) / (scaled + skew));
};

/** A Punycode digit's value (RFC 3492 §5), or the base where the character is none. */
const digitOf = (code: number): number => {
  if (code >= 0x30 && code <= 0x39) {
    return code - 22;
  }

  if (code >= 0x41 && code <= 0x5a) {
    return code - 0x41;
  }

  if (code >= 0x61 && code <= 0x7a) {
    return code - 0x61;
  }

  return PUNYCODE.base;
};

/**
 * What Punycode decodes `encoded` to, by RFC 3492 §6.2: none where it holds a character outside
 * its digits, ends inside a number, overflows or names no code point. A page has no `punycode`
 * module, so this side decodes by its own.
 */
const decodedPunycodeOf = (encoded: string): string | undefined => {
  const { base, initialBias, initialN, tMax, tMin } = PUNYCODE;
  const delimiter = encoded.lastIndexOf('-');
  const output: number[] = [];
  let n: number = initialN;
  let i = 0;
  let bias: number = initialBias;
  // ! a delimiter that opens the input copies nothing and is read as a digit, which fails
  let at = delimiter > 0 ? delimiter + 1 : 0;

  // the basic code points before the last delimiter, copied as they are
  for (let copied = 0; copied < delimiter; copied += 1) {
    const code = encoded.charCodeAt(copied);

    if (code >= initialN) {
      return undefined;
    }

    output.push(code);
  }

  while (at < encoded.length) {
    const before = i;
    let weight = 1;

    for (let k = base; ; k += base) {
      if (at >= encoded.length) {
        return undefined;
      }

      const digit = digitOf(encoded.charCodeAt(at));

      at += 1;

      if (digit >= base || digit > Math.floor((MAXIMUM_INTEGER - i) / weight)) {
        return undefined;
      }

      i += digit * weight;

      const threshold = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;

      if (digit < threshold) {
        break;
      }

      if (weight > Math.floor(MAXIMUM_INTEGER / (base - threshold))) {
        return undefined;
      }

      weight *= base - threshold;
    }

    const points = output.length + 1;

    bias = adaptedOf(i - before, { firstTime: before === 0, points });

    if (Math.floor(i / points) > MAXIMUM_INTEGER - n) {
      return undefined;
    }

    n += Math.floor(i / points);
    i %= points;

    // ! `String.fromCodePoint` throws past the highest code point
    if (n > HIGHEST_CODE_POINT) {
      return undefined;
    }

    output.splice(i, 0, n);
    i += 1;
  }

  return String.fromCodePoint(...output);
};

// definition

/**
 * Whether a host the URL Standard's host parser read, in ASCII lower case, is a host name a client
 * dials (spec 13.4): an IPv6 address, in brackets, or labels joined by `.` with at most one final
 * `.`, an IPv4 address among them. Each label is 1 to 63 octets of letters, digits, `-` and `_`,
 * with no `-` at either end (RFC 1123 §2.1, RFC 2181 §11), and the name is at most 253 octets, its
 * final dot left out. A label in `xn--` holds Punycode (RFC 3492) that decodes to a label with no
 * `-` at either end, and the host parser reads the name so decoded back to the reading.
 */
export const isHostName = (read: string): boolean => {
  if (read.startsWith('[')) {
    return true;
  }

  const name = read.endsWith('.') ? read.slice(0, -1) : read;
  const labels = name.split('.');

  if (
    name.length === 0 ||
    name.length > LONGEST_NAME ||
    !labels.every((label) => {
      return LABEL.test(label);
    })
  ) {
    return false;
  }

  if (
    !labels.some((label) => {
      return label.startsWith(ACE_PREFIX);
    })
  ) {
    return true;
  }

  const decoded = labels.map((label) => {
    return label.startsWith(ACE_PREFIX) ? decodedPunycodeOf(label.slice(ACE_PREFIX.length)) : label;
  });

  if (
    decoded.some((label) => {
      return label === undefined || label.startsWith('-') || label.endsWith('-');
    })
  ) {
    return false;
  }

  // ! the global `URL`, looked up at each call, so a page reads by its browser's: Node and a page
  // read a label in `xn--` as written, and only its decoded name read back holds it to Punycode
  return URL.parse(`http://${decoded.join('.')}/`)?.hostname === name;
};

/**
 * Whether a host the URL Standard's host parser read is on the loopback (spec 13.4): `localhost`, a
 * name in `.localhost`, 127.0.0.0/8 or `[::1]`. None is not.
 */
export const isLoopback = (host: string | undefined): boolean => {
  if (host === undefined) {
    return false;
  }

  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    IPV4.exec(host)?.[1] === '127'
  );
};

/**
 * The server name a client sends under TLS and checks its server's certificate against, for a host
 * as the URL Standard's host parser read it, or that host bare (spec 13.4). A name loses one final
 * `.`, which marks the DNS root's empty label (RFC 1034 §3.1). An IP address gets none, as RFC 6066
 * §3 asks: a host that opens with `[`, holds `:`, or is four dotted decimal numbers.
 */
export const tlsServerNameOf = (read: string): string | undefined => {
  if (read.startsWith('[') || read.includes(':') || IPV4.test(read)) {
    return undefined;
  }

  return read.endsWith('.') ? read.slice(0, -1) : read;
};

/**
 * A host as a URL's authority names it: one that holds `:` and does not open with `[` is an IPv6
 * address, bracketed, or its colons would read as the port's (RFC 3986 §3.2.2).
 */
export const bracketedOf = (host: string): string => {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
};

/**
 * Whether the URL parser would read `host` otherwise than the host parser does, before either reads
 * it: it holds a tab, a line break, `/`, `?`, `#`, `\` or `@`, or its authority opens with `[` and
 * does not end with `]`. Each is a host the host parser fails on, which the URL parser would trim,
 * cut short or read as user information.
 */
export const isAroundAHost = (host: string): boolean => {
  const bracketed = bracketedOf(host);

  return AROUND_A_HOST.test(host) || (bracketed.startsWith('[') && !bracketed.endsWith(']'));
};

/**
 * The host `url` names, read once as the WHATWG URL Standard's host parser reads a special scheme's
 * host, whatever its URL's scheme (spec 13.4): an IPv4 address through its IPv4 parser, `127.1` and
 * `127.0.0.1.` as `127.0.0.1`, a name percent-decoded and in ASCII lower case, an IPv6 address
 * bracketed. None where either parse fails: a URL that does not parse, or a host the parser fails
 * on, `foo.123` or `x%20.localhost`. An `mqtt:` or `amqp:` URL, whose scheme is not special, keeps
 * its host opaque, as given, which this reads as `http:` reads it.
 */
export const urlHostOf = (url: string): string | undefined => {
  try {
    // ! a path after it, so that the URL parser trims nothing off the host's end
    return new URL(`http://${new URL(url).host}/`).hostname;
  } catch {
    return undefined;
  }
};

/** The scheme a URL's text opens with, in ASCII lower case, or none (RFC 3986 §3.1). */
export const schemeOf = (url: string): string | undefined => {
  const text = url.replace(TAB_OR_NEWLINE, '');
  let leading = 0;

  while (leading < text.length && isLeading(text.charCodeAt(leading))) {
    leading += 1;
  }

  return SCHEME.exec(text.slice(leading))?.[0].slice(0, -1).toLowerCase();
};

/** Whether a broker URL's text has the form of spec 15.26, before a parser reads it. */
export const isBrokerUrlWellFormed = (url: string): boolean => {
  const removed = url.replace(TAB_OR_NEWLINE, '');
  let from = 0;
  let to = removed.length;

  while (from < to && removed.charCodeAt(from) <= 0x20) {
    from += 1;
  }

  while (to > from && removed.charCodeAt(to - 1) <= 0x20) {
    to -= 1;
  }

  const text = removed.slice(from, to);
  const scheme = SCHEME.exec(text)?.[0];

  if (scheme === undefined || text.includes('\\') || !text.slice(scheme.length).startsWith('//')) {
    return false;
  }

  const rest = text.slice(scheme.length + 2);
  const end = rest.search(PAST_AN_AUTHORITY);
  const authority = end === -1 ? rest : rest.slice(0, end);

  if (authority.length === 0) {
    return false;
  }

  let port: string | undefined;

  if (authority.startsWith('[')) {
    const closing = authority.indexOf(']');
    const suffix = authority.slice(closing + 1);

    if (closing === -1 || (suffix !== '' && !suffix.startsWith(':'))) {
      return false;
    }

    port = suffix === '' ? undefined : suffix.slice(1);
  } else {
    const colon = authority.lastIndexOf(':');

    port = colon === -1 ? undefined : authority.slice(colon + 1);
  }

  return (
    port === undefined ||
    port === '' ||
    (/^[0-9]+$/u.test(port) && Number(port) >= 1 && Number(port) <= 65_535)
  );
};

/**
 * Whether a broker's `url` holds user information, read from its text before any parser does (spec
 * 15.26): its tabs and line breaks removed, as the URL Standard removes them, an `@` in either of
 * two spans. The first follows its first `:`, or opens the text where it holds none. The second
 * follows its scheme (RFC 3986 §3.1) where the text opens with one once its leading C0 controls,
 * spaces, U+00A0 and U+FEFF are set aside, and opens the text otherwise, so that `//user@host` is
 * read as a network-path reference (RFC 3986 §4.2). Each span starts past the run of `/` and `\`
 * that opens it and ends before the next `/`, `?` or `#`.
 */
export const holdsUserInformation = (url: string): boolean => {
  const text = url.replace(TAB_OR_NEWLINE, '');
  const colon = text.indexOf(':');

  if (spanHoldsAt(text, colon + 1)) {
    return true;
  }

  let leading = 0;

  while (leading < text.length && isLeading(text.charCodeAt(leading))) {
    leading += 1;
  }

  const rest = text.slice(leading);
  const scheme = schemeOf(url);

  return spanHoldsAt(rest, scheme === undefined ? 0 : scheme.length + 1);
};

/**
 * Whether the address a server listens on is on the loopback (spec 13.4), as the W3C's Secure
 * Contexts judges an origin potentially trustworthy, by what it is given, never by what a name
 * resolves to: in 127.0.0.0/8, or `::1`, bare or bracketed. Read as the WHATWG URL Standard's host
 * parser reads a host — `localhost` or a name that ends in `.localhost` among the loopback's, which
 * a listening transport never takes (spec 15.12); a host the parser refuses, one followed by a
 * space among them, is none.
 */
export const isLoopbackHost = (host: string): boolean => {
  if (isAroundAHost(host)) {
    return false;
  }

  // ! a path after it, so that the URL parser trims nothing off the host's end
  return isLoopback(urlHostOf(`http://${bracketedOf(host)}/`));
};

/**
 * Whether a transport that reaches `url` is secure for a bearer credential (spec 13.4, RFC 6750
 * §5.3): under TLS, its scheme `wss` or `https`; or on the loopback, its host read by
 * {@link urlHostOf}, whatever its scheme. Any other leaves the machine in the clear, and so does a
 * URL that does not parse or a host the parser fails on.
 */
export const isSecureUrl = (url: string): boolean => {
  const host = urlHostOf(url);

  return host !== undefined && (SECURE_SCHEMES.has(new URL(url).protocol) || isLoopback(host));
};

/**
 * Whether the host `url` names is on the loopback, read by {@link urlHostOf} whatever its scheme, as
 * {@link isSecureUrl} judges it: what a client's dialer connects to the loopback itself (spec 13.4).
 */
export const isLoopbackUrl = (url: string): boolean => {
  return isLoopback(urlHostOf(url));
};
