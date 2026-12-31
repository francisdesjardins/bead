// ── HTTP server fields ────────────────────────────────────────────────────────

// dependencies

import type { IClock } from '../runtime/clock';
import {
  BEAD_MEDIA_TYPE,
  CONNECTION_UNKNOWN,
  LISTEN_HEADER,
  REFUSAL_HEADER,
} from '../transport/constants';
import { BARE_ITEM_TYPES, type BareItem, parseItem } from '../screening/structured-fields';
import {
  authorityOf,
  HOST_REFUSAL,
  ORIGIN_REFUSAL,
  isAuthority,
  isCountedLength,
  isTransferEncodingFramed,
  requestTargetOf,
  type IAuthority,
  type ReadField,
} from '../screening/hosts-and-origins';
import { followAnswerOf, lingerOn } from '../transport/server-bounds';
import type {
  IHTTPRequestLike,
  IHTTPResponseLike,
  IHTTPServerLike,
} from '../transport/server-types';

// interfaces

/** An exchange as the listener meets it: its request, and the response it writes. */
export interface IExchangeIn {
  request: IHTTPRequestLike;
  response: IHTTPResponseLike;
}

/** How an exchange ends, when the transport ends it: its status, its reason, its headers. */
export interface IEnd {
  headers?: Record<string, string> | undefined;
  /** The reason a refusal of the transport's own is marked with; none for a 201 or a 204. */
  reason?: string | undefined;
  status: number;
}

// a request over HTTP/2, Node's compatibility one: its stream, which says whether its HEADERS frame
// ended it
interface IHTTP2RequestLike extends IHTTPRequestLike {
  readonly stream?: { readonly endAfterHeaders?: boolean | undefined } | undefined;
}

// a response Node hands to `checkContinue` or `checkExpectation`: its status, whether its answer
// ended, and over HTTP/1 the field that says a 100 is still owed
interface IExpectedResponseLike extends IHTTPResponseLike {
  _expect_continue?: boolean | undefined;
  statusCode: number;
  readonly writableEnded?: boolean | undefined;
}

// a request Node hands on: its stream's own read, which a route's first read of its body calls
interface IReadableRequestLike extends IHTTPRequestLike {
  _read?: ((size: number) => void) | undefined;
}

// the part of a server its `Expect` events reach: Node's `EventEmitter`, which a server of a test's
// may lack
interface IExpectingServerLike {
  // oxlint-disable-next-line bead/options-last -- Node's own, `emit(event, ...args)`
  emit(event: 'request', request: IHTTPRequestLike, response: IHTTPResponseLike): boolean;
  listenerCount?(event: 'checkContinue' | 'checkExpectation'): number;
  on(
    event: 'checkContinue' | 'checkExpectation',
    listener: (request: IHTTPRequestLike, response: IExpectedResponseLike) => void
  ): unknown;
}

// the part of an HTTP/1 socket its read's bound touches: Node's `net.Socket` has each, a test's fake
// may lack any, and is then held to the counts alone
interface IPausableSocketLike {
  destroy?(): unknown;
  on?(event: 'resume', listener: () => void): unknown;
  once?(event: 'close', listener: () => void): unknown;
  pause?(): unknown;
  removeListener?(event: 'finish' | 'resume', listener: () => void): unknown;
  resume?(): unknown;
}

// what one HTTP/1 socket holds unserved: its count, whether the count goes toward the process's
// total, which a socket that tells its close alone releases, and, while Bead holds it paused, the
// listener that pauses it again
interface IUnserved {
  count: number;
  readonly isTotalled: boolean;
  repause: (() => void) | undefined;
}

// constants

/**
 * What the transport reads of an envelope, and nothing else (0020), in the prefix 0001 lays out and
 * every layout from 0xA1 to 0xAF keeps: the layout in its first byte, the kind in its second, the
 * call id in its fifth to eighth.
 */
export const ENVELOPE_PREFIX = Object.freeze({
  bytes: 8,
  firstLayout: 0xa1,
  lastLayout: 0xaf,
});

/** The kinds the transport tells apart: a request waits for its answer; a cancel ends one. */
export const ENVELOPE_KINDS = Object.freeze({
  REQUEST: 0x10,
  RESULT: 0x11,
  FAILURE: 0x12,
  CANCEL: 0x16,
});

/** The reasons each refusal of the transport's own is marked with, in `bead-refusal`. */
export const HTTP_REFUSALS = Object.freeze({
  BUSY: 'busy',
  CALL_WAITING: 'call-waiting',
  CONNECTION_UNKNOWN,
  HOST: HOST_REFUSAL,
  LISTEN_UNDECLARED: 'listen-undeclared',
  MALFORMED: 'malformed',
  METHOD: 'method-refused',
  ORIGIN: ORIGIN_REFUSAL,
  PATH: 'path-unknown',
  TOO_LARGE: 'too-large',
  TOO_SLOW: 'too-slow',
  TYPE: 'type-refused',
});

// what every response on the path carries: never stored, never sniffed, and which one a request
// gets turns on its Origin; HTTP's own 400 carries none of these
export const RESPONSE_HEADERS = Object.freeze({
  'cache-control': 'no-store',
  vary: 'Origin',
  'x-content-type-options': 'nosniff',
});

// the methods the transport's path takes, which its preflight's answer names (spec 15.12)
const TRANSPORT_METHODS = Object.freeze(['GET', 'POST', 'DELETE']);

// how long a browser keeps a preflight's answer, in seconds: what every one of them carries
const PREFLIGHT_MAX_AGE = '7200';

// HTTP/2's error code of a malformed request, which resets its stream (RFC 9113 §7, §8.1.1)
const PROTOCOL_ERROR = 0x1;

// HTTP/2's error code of an answer its server cuts, which resets its stream (RFC 9113 §7)
const INTERNAL_ERROR = 0x2;

/**
 * The requests one HTTP/1 socket holds unserved, pipelined behind an answer under way or behind one
 * that closes its connection, before its read stops (spec 15.12). Node's parser hands on every
 * request a read holds, so the socket holds these and the rest of the read that brought the one past
 * them. Its read resumes once half are left, and the socket is kept: its client is paced by its TCP
 * window meanwhile.
 */
export const MAXIMUM_UNSERVED_REQUESTS = 32;

/**
 * The requests held unserved across the process's HTTP/1 sockets. Past it, the socket whose request
 * would pass it is destroyed. Node's parser holds about 2 KB of heap for a request it parsed, so the
 * budget is about 128 MiB, half of `bodyBytesBudget`'s default.
 */
export const UNSERVED_REQUESTS_BUDGET = 65_536;

// the 404 that tells a client its connection is gone
export const UNKNOWN_CONNECTION: IEnd = Object.freeze({
  reason: HTTP_REFUSALS.CONNECTION_UNKNOWN,
  status: 404,
});

// helpers

// the first line of the field `name` as Node keeps it in `headers`: read for a field's presence
// and for what HTTP holds to one line, never for a field spec 15.12 joins
export const headerOf = (
  request: IHTTPRequestLike,
  name: ReadField | ':authority'
): string | undefined => {
  const value = request.headers[name];

  return Array.isArray(value) ? value[0] : value;
};

// the path a request names, an absolute-form target's among them, its query read by no exchange;
// none for a target HTTP refuses
export const targetOf = (request: IHTTPRequestLike): { path: string } | undefined => {
  const target = requestTargetOf(request.url);

  return target === undefined ? undefined : { path: target.path };
};

// whether a request says it has a body: a length above 0, as RFC 9110 §8.6 reads its digits, or a
// transfer coding
export const hasBody = (request: IHTTPRequestLike): boolean => {
  return (
    Number(headerOf(request, 'content-length') ?? '0') > 0 ||
    headerOf(request, 'transfer-encoding') !== undefined
  );
};

// the values of every line of the field `name` a request carries, as they came: `headers` keeps
// the first of two, so they are counted where each stands
export const linesOf = (request: IHTTPRequestLike, name: ReadField): string[] => {
  const values: string[] = [];
  const { rawHeaders } = request;

  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === name) {
      values.push(rawHeaders[index + 1] ?? '');
    }
  }

  return values;
};

// whether a request's `Transfer-Encoding` is one spec 15.12 takes: none, or one that frames its body
// with no `Content-Length` beside it (RFC 9112 §6.1, §6.3 item 3)
// ! Node's parser refuses the pair, but not a server's built with `insecureHTTPParser`
export const isTransferEncodingTaken = (request: IHTTPRequestLike): boolean => {
  const codings = linesOf(request, 'transfer-encoding');

  return (
    codings.length === 0 ||
    (linesOf(request, 'content-length').length === 0 &&
      isTransferEncodingFramed(request.httpVersion, codings))
  );
};

// whether a request's `te` is one spec 15.12 takes: any over HTTP/1; over HTTP/2, `trailers` in
// lower case in each line (RFC 9113 §8.2.2), compared byte for byte as h2 and Kestrel compare it
// ! nghttp2 resets every other value itself, but hands `trailers` on in any case
export const isTeTaken = (request: IHTTPRequestLike): boolean => {
  return (
    request.httpVersionMajor === 1 ||
    linesOf(request, 'te').every((value) => {
      return value === 'trailers';
    })
  );
};

// whether every line of a request's `Content-Length` is one spec 15.12 counts: digits alone whose
// number is 2⁶³ − 1 at most, read by value (RFC 9110 §8.6)
// ! Node's parser counts to 2⁶⁴ − 1 and hands on what lies between 2⁶³ and that
export const isContentLengthCounted = (request: IHTTPRequestLike): boolean => {
  return linesOf(request, 'content-length').every(isCountedLength);
};

// a field's lines joined in their order by `, ` (RFC 9110 §5.3, spec 15.12); none without a line
// ! from `rawHeaders`: over HTTP/2, `headers` keeps a single-value field's first line alone
export const joinedOf = (request: IHTTPRequestLike, name: ReadField): string | undefined => {
  const lines = linesOf(request, name);

  return lines.length === 0 ? undefined : lines.join(', ');
};

// whether a request's `Expect` is `100-continue` alone: its lines joined, trimmed of OWS, compared
// in any case; a list, a parameter or two lines is not
const isLoneContinue = (request: IHTTPRequestLike): boolean => {
  return (
    joinedOf(request, 'expect')
      ?.replace(/^[\t ]+|[\t ]+$/gu, '')
      .toLowerCase() === '100-continue'
  );
};

// whether a request declares a body (spec 15.12): over HTTP/1, as `hasBody` reads it; over HTTP/2,
// a stream its HEADERS frame did not end, with no `content-length` that reads as 0
const declaresBody = (request: IHTTPRequestLike): boolean => {
  const { stream } = request as IHTTP2RequestLike;

  if (stream === undefined) {
    return hasBody(request);
  }

  const length = headerOf(request, 'content-length');

  return stream.endAfterHeaders !== true && (length === undefined || Number(length) > 0);
};

// whether a request's `Expect` holds a member: a character other than OWS and commas in its lines
// joined, an empty element being none (RFC 9110 §5.6.1.2)
const holdsMember = (request: IHTTPRequestLike): boolean => {
  return /[^\t ,]/u.test(joinedOf(request, 'expect') ?? '');
};

/**
 * Whether a request `routeExpectations` handed on is answered 417 (spec 15.12): its `Expect` holds
 * a member and is not `100-continue` alone. A request it did not hand on is never: an HTTP/1.0
 * one, which Node never routes, one an application's own listener took, or one on a server nothing
 * routes.
 */
export const isExpectationFailed = (request: IHTTPRequestLike): boolean => {
  return routedRequests.has(request) && holdsMember(request) && !isLoneContinue(request);
};

/**
 * Sends the 100 a request is owed as its body's first byte is awaited, every gate before it passed,
 * and once at most (spec 15.12, RFC 9110 §10.1.1). A request owes none that `routeExpectations` did
 * not mark: one without `Expect: 100-continue`, one that declares no body, or one an application's
 * own listener answered.
 */
export const continueBody = ({ response }: IExchangeIn): void => {
  if (expectingContinue.delete(response) && !continued.has(response)) {
    // * the response's own, or the one `routeExpectations` wraps, which adds it to `continued`
    response.writeContinue?.();
    continued.add(response);
  }
};

// a request owed a 100 gets it at its body's first read, whoever reads it, and once, whichever of
// that read and its route's own `writeContinue` comes first; a head set before that read goes then
const continueOnRead = (request: IReadableRequestLike, response: IExpectedResponseLike): void => {
  // ! `_read` is Node's stream method, which every read of the body calls first: the tests of an
  // application route's 100 fail if Node stops calling it. Over HTTP/1, `writeInformation` throws
  // once headers went, so no 100 follows them
  const read = request._read;
  const writeContinue = response.writeContinue?.bind(response);

  if (typeof read === 'function') {
    request._read = (size) => {
      request._read = read;

      if (response.headersSent) {
        expectingContinue.delete(response);

        // * Node's own `_read`, as it drops a body unread once the answer finished, sends nothing
        if (response.writableEnded !== true) {
          response.flushHeaders?.();
        }
      } else {
        continueBody({ request, response });
      }

      read.call(request, size);
    };
  }

  if (typeof writeContinue === 'function') {
    response.writeContinue = () => {
      expectingContinue.delete(response);

      if (!continued.has(response)) {
        continued.add(response);
        writeContinue();
      }
    };
  }
};

/**
 * Routes `Expect` on a Node server that mounts a gateway (spec 15.12). Call it once before or
 * after the server listens. Calling it again has no effect. Each route sends its 100 as the body
 * is first read when a request declares a body and its sole expectation is `100-continue`.
 * Other expectations reach the application's request listeners, which can answer them. Node
 * otherwise answers them 417 itself. Over HTTP/1.1, a final response to a `100-continue` request
 * whose body is left unread closes its connection, since the client may still send that body.
 * An event with an application listener of its own stays with that listener.
 */
export const routeExpectations = (instance: IHTTPServerLike): void => {
  // * its `on` overloads name none of the events taken here, which Node's servers emit all the same
  const server = instance as unknown as Partial<IExpectingServerLike>;
  const { emit, on } = server;

  if (routedServers.has(instance) || typeof on !== 'function' || typeof emit !== 'function') {
    return undefined;
  }

  routedServers.add(instance);

  // judged as the event fires, an application's listener added after this one among them
  const isAlone = (event: 'checkContinue' | 'checkExpectation'): boolean => {
    return (server.listenerCount?.(event) ?? 1) <= 1;
  };

  const take = (request: IHTTPRequestLike, response: IExpectedResponseLike): void => {
    routedRequests.add(request);

    if (isLoneContinue(request) && declaresBody(request)) {
      expectingContinue.add(response);
      continueOnRead(request, response);
    } else if (request.httpVersionMajor === 1 && !declaresBody(request)) {
      // ! Node's own and undocumented: set before `checkContinue`, it closes the socket of a final
      // status no 100 went before. A request that declares no body keeps its socket (RFC 9112
      // §9.5); the case's `kept` and `empty` steps fail if Node renames it
      response._expect_continue = false;
    }

    emit.call(server, 'request', request, response);
  };

  on.call(server, 'checkContinue', (request, response) => {
    if (isAlone('checkContinue')) {
      take(request, response);
    } else {
      followAnswerOf(instance, { request, response });
    }
  });
  on.call(server, 'checkExpectation', (request, response) => {
    if (isAlone('checkExpectation')) {
      take(request, response);
    } else {
      followAnswerOf(instance, { request, response });
    }
  });

  return undefined;
};

/**
 * Takes a server's `checkContinue` and `checkExpectation` and hands each request on as any request,
 * with no 100 and no 417: at a WebSocket's address, `Expect` is ignored (spec 15.2), every answer
 * there coming from its head.
 */
export const ignoreExpectations = (instance: object): void => {
  const server = instance as unknown as Partial<IExpectingServerLike>;
  const { emit, on } = server;

  if (typeof on !== 'function' || typeof emit !== 'function') {
    return undefined;
  }

  const handOn = (request: IHTTPRequestLike, response: IExpectedResponseLike): void => {
    // ! Node's own, as `routeExpectations` clears it: a request that declares no body keeps its
    // socket after a final status no 100 went before
    if (request.httpVersionMajor === 1 && !declaresBody(request)) {
      response._expect_continue = false;
    }

    emit.call(server, 'request', request, response);
  };

  on.call(server, 'checkContinue', handOn);
  on.call(server, 'checkExpectation', handOn);

  return undefined;
};

/**
 * Answers 417 a request whose `Expect` `isExpectationFailed` refuses, as HTTP refuses of its own
 * (spec 15.6, 15.12): unmarked, its body empty, none of the path's fields, no refusal told. Over
 * HTTP/1 it closes its connection, in stages where its request declares a body, as `closingOf`
 * closes it, bounded on `clock`, its stack's platform clock; over HTTP/2, the `resetOn` its request
 * was taken with resets its stream behind it.
 */
export const refuseExpectation = (exchange: IExchangeIn, { clock }: { clock: IClock }): void => {
  const { request, response } = exchange;

  if (request.httpVersionMajor !== 1) {
    response.writeHead(417, { 'content-length': '0' });
  } else if (declaresBody(request)) {
    response.writeHead(417, { 'content-length': '0', ...closingOf(exchange, { clock }) });
  } else {
    response.writeHead(417, { 'content-length': '0', connection: 'close' });
  }

  response.end();
};

// whether a body is sent as it is (spec 15.12): a Content-Encoding that lists no coding, or
// `identity` once in any case, its empty elements ignored (RFC 9110 §5.6.1.2), as an absent one
export const isUnencoded = (request: IHTTPRequestLike): boolean => {
  const codings = linesOf(request, 'content-encoding')
    .join(',')
    .split(',')
    .map((coding) => {
      return coding.replace(/^[\t ]+|[\t ]+$/gu, '');
    })
    .filter((coding) => {
      return coding !== '';
    });

  return codings.length === 0 || (codings.length === 1 && codings[0]?.toLowerCase() === 'identity');
};

// a field a request carries read as an Item of RFC 9651, its lines joined by `, ` first (§4.2, RFC
// 9110 §5.3): its bare item, its parameters ignored (§2.3); `null` when the request carries none,
// `undefined` when it does not parse, two lines of it among them
const bareItemOf = (request: IHTTPRequestLike, name: ReadField): BareItem | null | undefined => {
  const lines = linesOf(request, name);

  return lines.length === 0 ? null : parseItem(lines.join(', '))?.bareItem;
};

// a count a listen gives (spec 15.9): an Integer of 0 or more, anything else none; left out, 0, or
// none where it `isRequired`
export const countOf = (
  request: IHTTPRequestLike,
  name: ReadField,
  { isRequired = false }: { isRequired?: boolean } = {}
): number | undefined => {
  const bareItem = bareItemOf(request, name);

  if (bareItem === null) {
    return isRequired ? undefined : 0;
  }

  return bareItem?.type === BARE_ITEM_TYPES.INTEGER && bareItem.value >= 0
    ? bareItem.value
    : undefined;
};

// whether a connect says its client listens: a Boolean, absent being false; anything else is none
export const listeningOf = (request: IHTTPRequestLike): boolean | undefined => {
  const bareItem = bareItemOf(request, LISTEN_HEADER);

  if (bareItem === null) {
    return false;
  }

  return bareItem?.type === BARE_ITEM_TYPES.BOOLEAN ? bareItem.value : undefined;
};

// a preflight's answer (spec 15.12): the methods its path takes, the transport's by default;
// `authorization`, which no wildcard covers (Fetch §4.8); the names asked, for a browser that caches
// names and no wildcard; then `*`. No `Vary`: no cache stores an answer to `OPTIONS` (RFC 9110 §9.3.7)
export const preflightOf = (
  request: IHTTPRequestLike,
  { methods = TRANSPORT_METHODS }: { methods?: readonly string[] } = {}
): IEnd => {
  const asked = linesOf(request, 'access-control-request-headers').join(', ');
  const allowed = ['authorization', ...(asked === '' ? [] : [asked]), '*'];

  return {
    headers: {
      'access-control-allow-headers': allowed.join(', '),
      'access-control-allow-methods': methods.join(', '),
      'access-control-max-age': PREFLIGHT_MAX_AGE,
    },
    status: 204,
  };
};

// a request's authority (spec 15.12): over HTTP/2, its `:authority`, else its `host` in one line,
// judged by its form; over HTTP/1, as `authorityOf` reads it. None for what HTTP refuses of its own
export const authorityNamedBy = (request: IHTTPRequestLike): IAuthority | undefined => {
  if (request.httpVersionMajor !== 1) {
    const hosts = linesOf(request, 'host');
    // ! over HTTP/2 an empty authority is no host, nor a host in two lines; a host beside
    // :authority names none (spec 15.12; RFC 9110 §4.2.1, §7.2)
    const authority =
      headerOf(request, ':authority') ?? (hosts.length === 1 ? hosts[0] : undefined);

    return authority !== undefined && authority !== '' && isAuthority(authority)
      ? { authority }
      : undefined;
  }

  return authorityOf(linesOf(request, 'host'), {
    isRequired: request.httpVersion === '1.1',
    target: requestTargetOf(request.url),
  });
};

// a body of Bead's media type, parameters aside, in one field line, and sent as it is (spec 15.12)
export const isBeadBody = (request: IHTTPRequestLike): boolean => {
  // ! a singleton field (RFC 9110 §8.3): two Content-Type lines are no type, whatever the first
  const types = linesOf(request, 'content-type');
  const type = types.length === 1 ? types[0]?.split(';')[0]?.trim().toLowerCase() : undefined;

  return type === BEAD_MEDIA_TYPE && isUnencoded(request);
};

/**
 * The fields of an answer that carries no length, a 204's, a 304's or a HEAD's: where Node closes a
 * connection kept alive for want of one, over HTTP/1.0, `connection: keep-alive`, as its request
 * asks (RFC 9112 §9.3); none otherwise, Node's own fields standing.
 */
export const keptAliveOf = (response: IHTTPResponseLike): Readonly<Record<string, string>> => {
  // ! Node's own condition: it keeps an answer of no length only where it would chunk one
  return response.shouldKeepAlive === true && response.useChunkedEncodingByDefault === false
    ? { connection: 'keep-alive' }
    : {};
};

// writes an exchange's end, once: its status and headers, marked when it is a refusal
// ! never tells: the 404 of a connection that closes is section 15.7's close, told by `close`, and
// no refusal; a refusal the transport judges goes through `finish`, which tells it
export const endWith = (response: IHTTPResponseLike, { headers, reason, status }: IEnd): void => {
  if (!response.headersSent) {
    response.writeHead(status, {
      ...RESPONSE_HEADERS,
      // * its length, 0, so its connection is kept over HTTP/1.0 and its end framed by no chunk
      // (RFC 9110 §8.6); a 204, a 304 or a HEAD's carries none, kept alive as its request asks
      ...(status === 204 || status === 304 || response.req?.method === 'HEAD'
        ? keptAliveOf(response)
        : { 'content-length': '0' }),
      ...headers,
      ...(reason === undefined ? {} : { [REFUSAL_HEADER]: reason }),
    });
  }

  response.end();
};

/**
 * Writes the end of an exchange whose body may still come, as `endWith` does; over HTTP/1 it says
 * `connection: close`, and its socket closes in stages, its write side first, reading on and
 * dropping what still comes, so its client reads it before the close (RFC 9112 §9.6), bounded on
 * `clock`, its stack's platform clock. Over HTTP/2, its stream is reset `NO_ERROR` behind it, by
 * `resetOn`.
 */
export const endClosing = (
  { request, response }: IExchangeIn,
  end: IEnd,
  { clock }: { clock: IClock }
): void => {
  if (request.httpVersionMajor !== 1) {
    return (endWith(response, end), undefined);
  }

  const { socket } = request;

  // a socket of the platform's alone: a fake of a test's lingers nothing
  if (typeof socket.removeListener === 'function' && typeof socket.destroy === 'function') {
    lingerOn(socket as Parameters<typeof lingerOn>[0], response, { clock });
  }

  endWith(response, { ...end, headers: { ...end.headers, connection: 'close' } });

  return undefined;
};

/**
 * The fields of an answer that closes its connection behind a body it does not read whole: over
 * HTTP/1, `connection: close`, its socket closing in stages as `endClosing`'s, so what still comes
 * is dropped, never read as a next request (RFC 9112 §9.6), as Kestrel closes it, bounded on
 * `clock`, its stack's platform clock; none over HTTP/2, whose stream is reset `NO_ERROR` behind
 * it, by `resetOn`. Whether it closes is its caller's to judge.
 */
export const closingOf = (
  { request, response }: IExchangeIn,
  { clock }: { clock: IClock }
): Readonly<Record<string, string>> => {
  if (request.httpVersionMajor !== 1) {
    return {};
  }

  const { socket } = request;

  if (typeof socket.removeListener === 'function' && typeof socket.destroy === 'function') {
    lingerOn(socket as Parameters<typeof lingerOn>[0], response, { clock });
  }

  return { connection: 'close' };
};

// a response's end with nothing more written: its HTTP/2 stream reset by `code`, its connection
// closed over HTTP/1
const reset = (response: IHTTPResponseLike, code: number): void => {
  if (response.stream === undefined) {
    response.destroy();
  } else {
    response.stream.close(code);
  }
};

/** Ends an exchange its server cuts: its connection closed over HTTP/1, its stream reset over HTTP/2. */
// ! never `destroy()` over HTTP/2: Node's resets the stream `NO_ERROR`, which its client and a
// browser read as the end of a whole answer
export const cut = (response: IHTTPResponseLike): void => {
  reset(response, INTERNAL_ERROR);
};

// what HTTP refuses of its own (RFC 9112 §3.2, §3.2.2; RFC 9110 §5.5), as HTTP answers it,
// unmarked, with none of the path's fields, as Node's parser writes its own; over HTTP/2, a
// malformed request, its stream reset
export const refuseMalformed = ({ request, response }: IExchangeIn): void => {
  if (request.httpVersionMajor !== 1) {
    return (reset(response, PROTOCOL_ERROR), undefined);
  }

  response.writeHead(400, { 'content-length': '0', connection: 'close' });
  response.end();

  return undefined;
};

// the responses owed a 100, each until it is written, so that one goes out at most
const expectingContinue = new WeakSet<object>();

// the responses a 100 went to, by `continueBody` or by a `writeContinue` of a route's own
const continued = new WeakSet<object>();

// the requests `routeExpectations` handed on, whose `Expect` the transport and the gateway judge
const routedRequests = new WeakSet<object>();

// the servers whose `Expect` events are taken, each once
const routedServers = new WeakSet<object>();

// the requests each HTTP/1 socket holds unserved, by its socket
const unserved = new WeakMap<object, IUnserved>();

// the requests held unserved across the process's sockets
let unservedTotal = 0;

// the record of `socket`, made as its first request is held; a socket that tells its close has its
// whole count taken off the total then
const unservedOf = (socket: IPausableSocketLike): IUnserved => {
  const held = unserved.get(socket);

  if (held !== undefined) {
    return held;
  }

  const record: IUnserved = {
    count: 0,
    isTotalled: typeof socket.once === 'function',
    repause: undefined,
  };

  unserved.set(socket, record);
  socket.once?.('close', () => {
    if (record.isTotalled) {
      unservedTotal -= record.count;
    }

    record.count = 0;
    unserved.delete(socket);
  });

  return record;
};

// whether `socket` holds one more request unserved, which it counts; past
// MAXIMUM_UNSERVED_REQUESTS, its read stops; past UNSERVED_REQUESTS_BUDGET across sockets, it is
// destroyed instead
const isHeld = (socket: IPausableSocketLike): boolean => {
  const record = unservedOf(socket);

  if (record.isTotalled && unservedTotal + 1 > UNSERVED_REQUESTS_BUDGET) {
    socket.destroy?.();

    return false;
  }

  record.count += 1;
  unservedTotal += record.isTotalled ? 1 : 0;

  if (
    record.count > MAXIMUM_UNSERVED_REQUESTS &&
    record.repause === undefined &&
    typeof socket.pause === 'function' &&
    typeof socket.on === 'function'
  ) {
    // ! Node resumes a socket as it hands on each request it parsed (`readStart`), and holds its own
    // pause with a listener like this one (`onSocketResume`): a single pause would not hold. Node's
    // `_paused` and `socket.parser` are its own, never set or read here
    const repause = (): void => {
      if (record.repause === repause) {
        socket.pause?.();
      }
    };

    record.repause = repause;
    socket.pause();
    socket.on('resume', repause);
  }

  return true;
};

// one request of `socket` served: counted off, and its read resumed once half are left
const isServed = (socket: IPausableSocketLike): void => {
  const record = unserved.get(socket);

  if (record === undefined || record.count === 0) {
    return;
  }

  record.count -= 1;
  unservedTotal -= record.isTotalled ? 1 : 0;

  const { repause } = record;

  if (repause !== undefined && record.count <= MAXIMUM_UNSERVED_REQUESTS / 2) {
    record.repause = undefined;
    socket.removeListener?.('resume', repause);
    // * Node's own `onSocketResume` pauses again a socket Node holds for its outgoing data
    socket.resume?.();
  }
};

/**
 * Serves an exchange in its turn. Over HTTP/1, Node's parser hands on every request a read holds,
 * one pipelined behind an answer under way among them, and that request's answer holds no socket
 * until the answers before it ended; behind one that closes its connection, it never does. So a
 * request is served once its answer holds its socket, and none is served behind an answer that
 * closes, whatever closed it (RFC 9112 §9.3, §9.6). A socket that holds more than
 * {@link MAXIMUM_UNSERVED_REQUESTS} unserved stops being read until half are left; across sockets,
 * past {@link UNSERVED_REQUESTS_BUDGET}, the socket whose request would pass it is destroyed (spec
 * 15.12). Over HTTP/2, or for a fake of a test's, at once.
 */
export const inTurn = ({ request, response }: IExchangeIn, serve: () => void): void => {
  if (request.httpVersionMajor !== 1) {
    return (serve(), undefined);
  }

  const { socket } = request;

  if (socket.destroyed === true) {
    return undefined;
  }

  // * its socket closes behind an answer already written: a request in a later read, never served
  if (socket.writableEnded === true) {
    return (isHeld(socket), undefined);
  }

  // ! Node's own: `null` while an answer before it is under way, then `socket` once that one ended
  // keeping its connection; a fake's has none, and is served at once
  if (response.socket === null && response.once !== undefined) {
    if (isHeld(socket)) {
      response.once('socket', () => {
        isServed(socket);
        serve();
      });
    }

    return undefined;
  }

  serve();

  return undefined;
};

/**
 * Whether a request's client reset its socket, which then no longer reports its peer's address. A
 * Unix socket reports none either, and is told apart: open, it reports neither end.
 */
// ! three signs, since none is there from first to last: its own end alone, until Node destroys it;
// then `closed`, while its HTTP/2 stream still lives; then the stream destroyed
export const isReset = ({ socket }: Pick<IHTTPRequestLike, 'socket'>): boolean => {
  return (
    socket.remoteAddress === undefined &&
    (socket.localAddress !== undefined ||
      socket.readyState === 'closed' ||
      socket.destroyed === true)
  );
};

// a request's head, a 200 of Bead's type, which says the router has it: once, before its answer
export const sendHead = (response: IHTTPResponseLike): void => {
  if (!response.headersSent) {
    response.writeHead(200, { ...RESPONSE_HEADERS, 'content-type': BEAD_MEDIA_TYPE });
    response.flushHeaders?.();
  }
};
