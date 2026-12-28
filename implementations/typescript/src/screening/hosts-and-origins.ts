// ── Hosts and origins ─────────────────────────────────────────────────────────

// dependencies

import { isIPv6 } from 'node:net';
import { ProgrammerError } from '../transport/errors';

// interfaces

/**
 * A request's target as HTTP reads it (RFC 9112 §3.2): its authority when it is in absolute-form,
 * its path, and its query, the text after its first `?`.
 */
export interface IRequestTarget {
  readonly authority: string | undefined;
  readonly path: string;
  readonly query: string;
}

/** A request's authority (spec 15.12), once HTTP took its form; `undefined` when it names none. */
export interface IAuthority {
  readonly authority: string | undefined;
}

// constants

/** The refusal of a request that names a host the server does not take (spec 15.12). */
export const HOST_REFUSAL = 'host-refused';

/** The refusal of a request whose `Origin` is neither the server's own nor among those it takes. */
export const ORIGIN_REFUSAL = 'origin-refused';

/**
 * The `hosts` entry that takes every host, an empty one and none, alone in its list, and makes none
 * of their origins its own (spec 15.12).
 */
export const EVERY_HOST = '*';

// a `name` of spec 15.12's grammar, an IPv4 address and the empty name among them: RFC 3986's
// `reg-name` with no percent-encoded octet, nor `*`, `+`, `,`, `;` or `=`
const NAME = /^[A-Za-z\d\-._~!$&'()]*$/u;

// an IP literal, an IPv6 address alone in its brackets (RFC 3986 §3.2.2), read apart
const IP_LITERAL = /^\[(?<literal>[^\]]*)\]$/u;

// RFC 3986's `IPv4address`: four `dec-octet`, none with a leading zero
const DEC_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]\\d|\\d)';
const IPV4_ADDRESS = new RegExp(`^${DEC_OCTET}(?:\\.${DEC_OCTET}){3}$`, 'u');

/**
 * An IPv4-mapped address (RFC 4291 §2.5.5.2) as the URL Standard serializes it, its IPv4 address in
 * two hexadecimal pieces; `::ffff:a`, one piece alone, is another address.
 */
export const IPV4_MAPPED_PIECES = /^::ffff:(?<high>[\da-f]{1,4}):(?<low>[\da-f]{1,4})$/u;

// a port of one digit at least
const PORT = /^\d+$/u;

// a `Content-Length` of one or more ASCII digits and nothing else (RFC 9110 §8.6)
const LENGTH = /^\d+$/u;

// the largest number a `Content-Length` may name: 2⁶³ − 1, the largest signed 64-bit count
// ! a bigint: a double reads 2⁶³ − 1 and 2⁶³ as one number
const MAXIMUM_LENGTH = 2n ** 63n - 1n;

// a field value of visible ASCII, spaces and tabs alone, none at either end (RFC 9110 §5.5, RFC 9113
// §8.2.1)
const VISIBLE_FIELD = /^(?:[!-~](?:[\t -~]*[!-~])?)?$/u;
// the same, with the octets past ASCII, `obs-text`, which a request carries as the characters of
// their Latin-1 codes
const OPAQUE_FIELD =
  /^(?:[!-~\u{80}-\u{10ffff}](?:[\t -~\u{80}-\u{10ffff}]*[!-~\u{80}-\u{10ffff}])?)?$/u;

/**
 * The fields a server reads, in lower case, beside every field whose name begins with `bead-`: the
 * `readFields` of `spec/transports.json` (spec 15.12).
 */
// ! a field read and left out of this list lets an octet past ASCII reach what reads it
export const READ_FIELDS = Object.freeze([
  'host',
  'origin',
  'authorization',
  'connection',
  'upgrade',
  'keep-alive',
  'proxy-connection',
  'content-length',
  'transfer-encoding',
  'te',
  'expect',
  'content-type',
  'content-encoding',
  'accept',
  'if-none-match',
  'last-event-id',
  'x-forwarded-for',
  'access-control-request-method',
  'access-control-request-headers',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
] as const);

/** A field a server reads, by its name in lower case. */
export type ReadField = (typeof READ_FIELDS)[number] | `bead-${string}`;

const READ_NAMES: ReadonlySet<string> = new Set(READ_FIELDS);

// a target of visible ASCII alone, a URI's characters (RFC 3986 §2)
const VISIBLE_TARGET = /^[!-~]*$/u;

// what a page's browser always percent-encodes in a path, and in a query, by the URL Standard's
// path and query percent-encode sets: a URI leaves each out (RFC 3986 §2), and a `#`, which no
// form of a request-target carries (RFC 9112 §3.2)
const ENCODED_IN_PATH = /["#<>^`{}]/u;
const ENCODED_IN_QUERY = /["#<>]/u;

// the two schemes whose target in absolute-form names the request's authority, read in any case
// (RFC 3986 §3.1)
const ABSOLUTE_FORM = /^https?:\/\//iu;

// any other scheme's target in absolute-form, which no HTTP server serves
const OTHER_SCHEME = /^[A-Za-z][A-Za-z\d+\-.]*:\/\//u;

// the default port of each scheme a browser serializes an origin of without it (RFC 6454 §6.2)
const DEFAULT_PORTS: Readonly<Record<string, string>> = Object.freeze({
  http: '80',
  https: '443',
  ws: '80',
  wss: '443',
});

// an origin as RFC 6454 §6.2 serializes it: a scheme in lower case, `://`, a host, and a port
// without a leading zero
const SERIALIZED_ORIGIN =
  /^(?<scheme>[a-z][a-z\d+\-.]*):\/\/(?<host>\[[^\]]*\]|[^:/?#[\]]*)(?::(?<port>0|[1-9]\d*))?$/u;

// helpers

// a field's value without the spaces and tabs around it (RFC 9110 §5.5)
const trimmed = (value: string): string => {
  return value.replaceAll(/^[\t ]+|[\t ]+$/gu, '');
};

// whether `value` is a `host` of spec 15.12's grammar: an IPv6 address in brackets, bare, with no
// zone; or a `name`, an IPv4 address and the empty name among them
const isHost = (value: string): boolean => {
  const literal = IP_LITERAL.exec(value)?.groups?.['literal'];

  if (literal === undefined) {
    return NAME.test(value);
  }

  return !literal.includes('%') && isIPv6(literal);
};

// an authority split at its port's colon: the bracketed literal, or the text before its first `:`;
// what follows a literal but a port stays with it, which is then no host
const partsOf = (authority: string): { host: string; port: string | undefined } => {
  if (!authority.startsWith('[')) {
    const colon = authority.indexOf(':');

    return colon === -1
      ? { host: authority, port: undefined }
      : { host: authority.slice(0, colon), port: authority.slice(colon + 1) };
  }

  const end = authority.indexOf(']') + 1;
  const rest = end === 0 ? '' : authority.slice(end);

  return rest.startsWith(':')
    ? { host: authority.slice(0, end), port: rest.slice(1) }
    : { host: authority, port: undefined };
};

// a host or an origin in ASCII lower case: A to Z alone, every other character as it is
const asciiLowerCase = (text: string): string => {
  return text.replaceAll(/[A-Z]+/gu, (letters) => {
    return letters.toLowerCase();
  });
};

// whether a host is one every server takes, a name no page can rebind to its address (spec
// 15.12): `localhost`, a name ending in `.localhost`, an IPv6 address in brackets, an `IPv4address`
const isTakenByEveryServer = (host: string): boolean => {
  const lowered = asciiLowerCase(host);

  return (
    lowered === 'localhost' ||
    lowered.endsWith('.localhost') ||
    host.startsWith('[') ||
    isIPv4Address(host)
  );
};

// definition

/**
 * Whether `value` is RFC 3986's `IPv4address`, four `dec-octet` with no leading zero: by the
 * grammar alone, never as a platform's parser reads one, which takes `127.1` or `0177.0.0.1`.
 */
export const isIPv4Address = (value: string): boolean => {
  return IPV4_ADDRESS.test(value);
};

/**
 * Whether `value` is an IP address a server may listen on (spec 15.12): RFC 3986's `IPv4address`
 * or `IPv6address`, bare, with no zone, and not IPv4-mapped — an IPv4 node's address is written as
 * one (RFC 4291 §2.5.5.2). By the grammar alone, never as a platform's parser reads one, which takes
 * `127.1`, `0` or `[::1]`.
 */
export const isIPAddress = (value: string): boolean => {
  if (isIPv4Address(value)) {
    return true;
  }

  if (value.includes('%') || !isIPv6(value)) {
    return false;
  }

  const hostname = URL.parse(`http://[${value}]/`)?.hostname;

  return hostname !== undefined && !IPV4_MAPPED_PIECES.test(hostname.slice(1, -1));
};

/**
 * Refuses, with a {@link ProgrammerError} naming it, an address a server cannot listen on (spec
 * 15.12): any that {@link isIPAddress} does not take but `localhost`, exactly, the keyword for both
 * loopbacks, never resolved; any other name among them, `LOCALHOST`, `localhost.` and a name under
 * `.localhost` too, which another host would resolve otherwise. A bracketed IPv6 address is told how
 * to write itself.
 */
export const assertListeningAddress = (address: string): void => {
  if (address === 'localhost' || isIPAddress(address)) {
    return;
  }

  const literal = IP_LITERAL.exec(address)?.groups?.['literal'];
  const hint =
    literal !== undefined && isIPAddress(literal) ? `: write ${literal}, not ${address}` : '';

  throw new ProgrammerError(
    `a server listens on an IP address, or on localhost, both loopbacks, not "${address}"${hint}`
  );
};

/**
 * Whether a field value is one a server reads (spec 15.12): visible ASCII, spaces and tabs alone,
 * none of them at either end. A control character but a tab, `DEL` among them, and an octet past
 * ASCII, which a request carries as the character of its Latin-1 code, are none (RFC 9110 §5.5); so
 * is a value that starts or ends with a space or a tab, which HTTP/1.1's parser strips and HTTP/2
 * calls malformed (RFC 9113 §8.2.1).
 */
export const isVisibleField = (value: string): boolean => {
  return VISIBLE_FIELD.test(value);
};

/**
 * The credential an `Authorization` carries (spec 15.1), over HTTP a `POST`'s and over a WebSocket
 * its upgrade's: its first line's value whole, its auth-scheme included, without the spaces and tabs
 * around it (RFC 9110 §5.5); none when it has no line, or when nothing is left. Two lines are
 * refused before it is read, as no list to combine (RFC 9110 §5.3).
 */
export const credentialOf = (lines: readonly string[]): string | undefined => {
  const [value = ''] = lines;
  let start = 0;
  let end = value.length;

  while (start < end && (value[start] === ' ' || value[start] === '	')) {
    start += 1;
  }

  while (end > start && (value[end - 1] === ' ' || value[end - 1] === '	')) {
    end -= 1;
  }

  return start === end ? undefined : value.slice(start, end);
};

/**
 * Whether a server takes `value` in a field it does not read (spec 15.12): what
 * {@link isVisibleField} takes, and the octets past ASCII, which are opaque data there (RFC 9110
 * §5.5).
 */
export const isOpaqueField = (value: string): boolean => {
  return OPAQUE_FIELD.test(value);
};

// whether a server reads the field `name`, in any case; a pseudo-header of HTTP/2, which
// `rawHeaders` holds among the fields, is one it reads
const isRead = (name: string): boolean => {
  const lowered = name.toLowerCase();

  return READ_NAMES.has(lowered) || lowered.startsWith('bead-') || lowered.startsWith(':');
};

/**
 * Whether a server takes `value` in the field `name` (spec 15.12): visible ASCII, by
 * {@link isVisibleField}, in a field it reads, and by {@link isOpaqueField} in any other.
 */
export const isTakenField = (name: string, value: string): boolean => {
  return isVisibleField(value) || (!isRead(name) && isOpaqueField(value));
};

/**
 * Whether a server takes every field of a request, as it came, each name before its value, by
 * {@link isTakenField}. A request that holds another is answered 400 unmarked, as HTTP answers a
 * malformed field, or over HTTP/2 its stream reset, before anything else of it is judged.
 */
export const hasTakenFields = (rawHeaders: readonly string[]): boolean => {
  for (let index = 1; index < rawHeaders.length; index += 2) {
    if (!isTakenField(rawHeaders[index - 1] ?? '', rawHeaders[index] ?? '')) {
      return false;
    }
  }

  return true;
};

/**
 * Whether a request's target, as it came, is one a server reads (spec 15.12): visible ASCII alone,
 * a URI's characters (RFC 3986 §2), in its path and its query, in origin-form or absolute-form, and
 * a path whose percent-decoding holds no NUL. A control character, HTAB and a bare CR among them,
 * DEL, a space and an octet past ASCII, which a request carries as the character of its Latin-1
 * code, are none, wherever they stand. Nor is a `#` anywhere, since no form of a request-target
 * carries a fragment (RFC 9112 §3.2), nor a visible character a URI leaves out that a page's
 * browser always percent-encodes where it stands — `"`, `<` or `>` in a path or a query, `^`,
 * `` ` ``, `{` or `}` in a path, by the URL Standard's path and query percent-encode sets, which
 * hold `#` too. Any percent-encoded octet is otherwise taken, `%01`, `%7F` and `%23` among them, and
 * `%00` in a query; and so are the other visible characters a URI leaves out, `\` and `|`, and `^`,
 * `` ` ``, `{` and `}` in a query, as they came. A page's browser sends each of them unencoded in a
 * query. In a path no page sends `\`, which the URL Standard reads as `/`, and a Chromium page sends
 * `|` as `%7C`, as every Bead client writes it (spec 15.40). A request that holds another is
 * answered 400 unmarked, or over HTTP/2 its stream reset, before anything else of it is judged
 * (RFC 9112 §3).
 */
export const isVisibleTarget = (target: string | undefined): boolean => {
  if (target === undefined) {
    return true;
  }

  const index = target.indexOf('?');
  const path = index === -1 ? target : target.slice(0, index);
  const query = index === -1 ? '' : target.slice(index + 1);

  return (
    VISIBLE_TARGET.test(target) &&
    !ENCODED_IN_PATH.test(path) &&
    !ENCODED_IN_QUERY.test(query) &&
    !path.includes('%00')
  );
};

/**
 * Whether a request's `Transfer-Encoding`, its field lines as they came, frames its body as spec
 * 15.12 takes it: none at all; or, over HTTP/1.1, a list whose one coding is `chunked`, in any
 * ASCII case, its last element (RFC 9112 §6.3 item 4). An empty element before it is ignored
 * (RFC 9110 §5.6.1.2). A coding before it is one no side decodes (RFC 9112 §6.1), and anything
 * after it, another `chunked` or an empty element among it, is not taken. One an HTTP/1.0 request
 * carries is none either, its framing faulty (RFC 9112 §6.1). A request whose `Transfer-Encoding`
 * is not taken is answered 400 unmarked and its connection closed, before anything else of it is
 * judged.
 */
export const isTransferEncodingFramed = (
  httpVersion: string,
  lines: readonly string[]
): boolean => {
  if (lines.length === 0) {
    return true;
  }

  const elements = lines.flatMap((line) => {
    return line.split(',').map(trimmed);
  });
  const last = elements.length - 1;

  return (
    httpVersion !== '1.0' &&
    elements.every((element, index) => {
      return index === last ? asciiLowerCase(element) === 'chunked' : element === '';
    })
  );
};

/**
 * Whether `value`, one `Content-Length` field line's value as the parser handed it on, is a count
 * spec 15.12 takes: one or more ASCII digits and nothing else, whose number is 2⁶³ − 1 at most,
 * read by value, so its leading zeros count for nothing (RFC 9110 §8.6). A request whose
 * `Content-Length` is not counted is answered 400 unmarked, or over HTTP/2 its stream reset, before
 * anything else of it is judged. Node's parser answers one past 2⁶⁴ − 1 itself, and hands on one
 * between 2⁶³ and 2⁶⁴ − 1; nghttp2 resets the stream of one past 2⁶³ − 1.
 */
export const isCountedLength = (value: string): boolean => {
  return LENGTH.test(value) && BigInt(value) <= MAXIMUM_LENGTH;
};

/**
 * A request's `Origin` as a refusal tells it (spec 15.1): its field lines as they came, joined by
 * `, ` (RFC 9110 §5.3); none when it sends none.
 */
export const originOf = (lines: readonly string[]): string | undefined => {
  return lines.length === 0 ? undefined : lines.join(', ');
};

/**
 * Whether `value` is an authority of spec 15.12's grammar: empty, or a host, then an optional `:`
 * and a port of one digit at least. A percent-encoded octet, `*`, `+`, `,`, `;` or `=` in a name,
 * an `IPvFuture` literal, a zone, an empty name before a port and a colon with no port are none.
 */
export const isAuthority = (value: string): boolean => {
  const { host, port } = partsOf(value);

  return isHost(host) && (port === undefined || (host !== '' && PORT.test(port)));
};

/**
 * An authority's host, its port aside (RFC 9110 §4.2.3): the bracketed literal, or the text before
 * its first `:`.
 */
export const hostPartOf = (authority: string): string => {
  return partsOf(authority).host;
};

/**
 * A request's target as HTTP reads it (spec 15.12), nothing of it cut: in absolute-form, its scheme
 * `http` or `https`, in any case (RFC 3986 §3.1), then `://` and an authority as it came (RFC 9112
 * §3.2.2), then its path, `/` when it names none; otherwise its path whole, `/` when there is none.
 * `undefined` for a target HTTP refuses: another scheme's absolute-form, or an authority that is no
 * host, a userinfo, an empty name before a port, a colon with no port and an empty one among them
 * (RFC 9110 §4.2.1, §4.2.4).
 * Read by hand, never by a URL parser, so no target throws: one that holds a `#` is read as it came,
 * and {@link isVisibleTarget} refuses it.
 */
export const requestTargetOf = (target: string | undefined): IRequestTarget | undefined => {
  const given = target ?? '/';
  const scheme = ABSOLUTE_FORM.exec(given)?.[0];

  if (scheme === undefined) {
    if (OTHER_SCHEME.test(given)) {
      return undefined;
    }

    const index = given.indexOf('?');

    return index === -1
      ? { authority: undefined, path: given, query: '' }
      : { authority: undefined, path: given.slice(0, index), query: given.slice(index + 1) };
  }

  const rest = given.slice(scheme.length);
  const end = rest.search(/[/?]/u);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const after = end === -1 ? '' : rest.slice(end);
  const index = after.indexOf('?');
  const path = index === -1 ? after : after.slice(0, index);

  if (authority === '' || !isAuthority(authority)) {
    return undefined;
  }

  return {
    authority,
    path: path === '' ? '/' : path,
    query: index === -1 ? '' : after.slice(index + 1),
  };
};

/**
 * Whether a request's `Host` is one HTTP takes (RFC 9112 §3.2), from its field lines as they came:
 * one line at most, none only where `isRequired` is false, as in an HTTP/1.0 request; its value,
 * without the spaces and tabs around it, an authority of spec 15.12's grammar. An empty value is
 * one, and so is a name of invalid punycode, which {@link isTakenHost} judges. A request this
 * refuses is answered 400 before anything else of it is read.
 */
export const isWellFormedHost = (
  lines: readonly string[],
  { isRequired }: { isRequired: boolean }
): boolean => {
  const [line, ...others] = lines;

  if (line === undefined) {
    return !isRequired;
  }

  return others.length === 0 && isAuthority(trimmed(line));
};

/**
 * An HTTP/1 request's authority (spec 15.12), from its `Host` field lines as they came and its
 * target as {@link requestTargetOf} reads it: an absolute-form target's, its `Host` ignored but
 * for being one line, or none where `isRequired` is false; otherwise its `Host`, when
 * {@link isWellFormedHost} takes it, and none when it has none. `undefined` for what HTTP answers
 * 400 of its own.
 */
export const authorityOf = (
  hostLines: readonly string[],
  { isRequired, target }: { isRequired: boolean; target: IRequestTarget | undefined }
): IAuthority | undefined => {
  if (target === undefined) {
    return undefined;
  }

  if (target.authority !== undefined) {
    return hostLines.length === 1 || (hostLines.length === 0 && !isRequired)
      ? { authority: target.authority }
      : undefined;
  }

  if (!isWellFormedHost(hostLines, { isRequired })) {
    return undefined;
  }

  const [line] = hostLines;

  return { authority: line === undefined ? undefined : trimmed(line) };
};

/**
 * Whether a request that names `authority` is taken (spec 15.12), by its host, its port aside,
 * compared ASCII case-insensitively (RFC 9110 §4.2.3): every server takes `localhost`, a name that
 * ends in `.localhost`, an IPv6 address in brackets and an `IPv4address`; `hosts` takes those it
 * lists besides, and {@link EVERY_HOST}, alone in it, every host, an empty one and none. Any other,
 * an empty one and none are refused.
 */
export const isTakenHost = (
  authority: string | undefined,
  hosts: readonly string[] | undefined
): boolean => {
  if (hosts?.[0] === EVERY_HOST) {
    return true;
  }

  const host = authority === undefined ? '' : hostPartOf(authority);

  if (host === '') {
    return false;
  }

  return (
    isTakenByEveryServer(host) ||
    (hosts ?? []).some((taken) => {
      return asciiLowerCase(taken) === asciiLowerCase(host);
    })
  );
};

/**
 * The authority a server's own origin is made of (spec 15.12): the request's, when its host is one
 * the server takes by name — one every server takes, or one `hosts` lists — and none when only
 * {@link EVERY_HOST} takes it, which vouches for no name: a page that rebinds its name to the
 * server's address names its own `Host`, and is no origin of the server's by it.
 */
export const ownAuthorityOf = (
  authority: string | undefined,
  hosts: readonly string[] | undefined
): string | undefined => {
  const named = (hosts ?? []).filter((host) => {
    return host !== EVERY_HOST;
  });

  return isTakenHost(authority, named) ? authority : undefined;
};

/**
 * Whether a request from `origin` is taken: one without an `Origin` comes from no page, and from
 * anywhere; one among `origins`, exactly; or the server's own, `http://` or `https://` followed by
 * the authority it is given, {@link ownAuthorityOf}'s, compared ASCII case-insensitively. The field
 * is read as the serialized origin it carries (RFC 6454 §6.2; Fetch, "serializing a request
 * origin"), never parsed as a URL: a browser writes it and the `Host` from one URL alike. Any other
 * is none of its own, `null` and every other scheme among them, as is any `Origin` of a request
 * without an authority of its own.
 */
export const isTakenOrigin = (
  origin: string | undefined,
  { host, origins }: { host: string | undefined; origins: readonly string[] }
): boolean => {
  if (origin === undefined || origins.includes(origin)) {
    return true;
  }

  if (host === undefined || host === '') {
    return false;
  }

  const serialized = asciiLowerCase(origin);
  const own = asciiLowerCase(host);

  return serialized === `http://${own}` || serialized === `https://${own}`;
};

/**
 * Whether `origin` is among `origins`, exactly, as {@link isTakenOrigin} compares them: the pages the
 * server answers CORS to (spec 15.12). None is never listed, and the server's own is listed only
 * when named.
 */
export const isListedOrigin = (origin: string | undefined, origins: readonly string[]): boolean => {
  return origin !== undefined && origins.includes(origin);
};

/**
 * Refuses, with a {@link ProgrammerError} naming the entry, a `hosts` that holds an entry with a
 * port, an empty one, one that is no host of spec 15.12's grammar — a Unicode IDN among them, which
 * the field never carries — or {@link EVERY_HOST} beside another. `[]` and none take the hosts every
 * server takes alone; `['*']` takes every host and makes none of their origins its own: a page that
 * rebinds its name to the server's address passes the host's test, and the origin's refuses it.
 */
export const assertHosts = (hosts: readonly string[] | undefined): void => {
  for (const entry of hosts ?? []) {
    if (entry === EVERY_HOST) {
      if (hosts?.length !== 1) {
        throw new ProgrammerError(`hosts takes ${EVERY_HOST} alone, which takes every host`);
      }
    } else if (entry === '') {
      throw new ProgrammerError('a hosts entry is a host, not an empty one');
    } else if (isHost(entry)) {
      continue;
    } else if (isAuthority(entry)) {
      throw new ProgrammerError(
        `a hosts entry is a host without its port, compared on any port: ${hostPartOf(entry)}, not ${entry}`
      );
    } else {
      throw new ProgrammerError(
        `a hosts entry is a host as the Host field carries it, an IDN host in punycode: not ${entry}`
      );
    }
  }
};

/**
 * Refuses, with a {@link ProgrammerError} naming the entry, an `origins` entry that is not an origin
 * as RFC 6454 §6.2 serializes it — a scheme in lower case, `://`, a host of spec 15.12's grammar, a
 * port of 0 to 65535 with no leading zero, nothing after; for `http`, `https`, `ws` and `wss`, the
 * host in lower case and no port where it is the scheme's default, another scheme's taken as
 * written — since a browser writes `Origin` so, and an entry is compared exactly. `*` is none: no
 * origin wildcard exists. Nor is `null`, which a browser sends for every page with no origin of its
 * own, a sandboxed frame of any site among them: naming it would take them all (RFC 6454 §6.2). `[]`
 * and none take a page of the server's own alone.
 */
export const assertOrigins = (origins: readonly string[] | undefined): void => {
  for (const entry of origins ?? []) {
    if (entry === '*') {
      throw new ProgrammerError(
        "origins has no wildcard, not *: it names each origin a page comes from besides the server's own"
      );
    }

    if (entry === 'null') {
      throw new ProgrammerError(
        'origins does not take null: a browser sends it for every page with no origin of its own, a sandboxed frame of any site among them; serve the page from an origin, and name that one'
      );
    }

    const { host = '', port, scheme = '' } = SERIALIZED_ORIGIN.exec(entry)?.groups ?? {};

    if (
      host === '' ||
      !isHost(host) ||
      (DEFAULT_PORTS[scheme] !== undefined &&
        (host !== asciiLowerCase(host) || DEFAULT_PORTS[scheme] === port)) ||
      Number(port ?? 0) > 65_535
    ) {
      throw new ProgrammerError(
        `an origins entry is an origin as a browser serializes it, scheme://host[:port] in lower case, no default port, nothing after: not ${entry}`
      );
    }
  }
};
