// ── HTTP gateway ──────────────────────────────────────────────────────────────

// A gateway (spec/transcoding.md, decision 0037): an HTTP server that answers a service's procedures
// as routes, each call made through one more Bead client of its application's own server, one
// connection an exchange; beside the wire, never in place of it.

// dependencies

import { createHash } from 'node:crypto';
import { createServer as createNodeServer } from 'node:http';
import { type DescMessage, type Message, toBinary } from '@bufbuild/protobuf';
import { createClient } from '../client';
import { DisconnectError, FailureError } from '../router/router-client';
import { credentialBytesAt, MAXIMUM_HEADER_BYTES } from '../envelope/header';
import { CredentialScheme, EnvelopeKind, FailureScope, ProtocolCode } from '../envelope/constants';
import { assertLimitsHoldJwt } from '../credentials/credentials';
import { limitsOf } from '../router/limits';
import type {
  INotificationLike,
  IReceivedFailure,
  RequestCredential,
  RouterLimitsOptions,
} from '../router/types';
import { PAYLOAD_CODECS } from '../envelope/payloads';
import { createMemoryTransportClient } from '../memory/memory-transport-client';
import { assertHeld, type IClock, PLATFORM_CLOCK, type TimeoutId } from '../runtime/clock';
import { REFUSAL_HEADER } from '../transport/constants';
import { createEmitter, tellError } from '../runtime/emitter';
import {
  byteCountOf,
  CancelError,
  ConnectError,
  ProgrammerError,
  TimeoutError,
  toError,
} from '../transport/errors';
import { HEARTBEAT } from '../transport/heartbeat';
import { createReadyStateMethods } from '../transport/lifecycle';
import type {
  EmitterListener,
  IMemoryTransportServerLike,
  IReadyStateMethods,
} from '../transport/types';
import { writtenOf } from '../runtime/written-of';
import {
  assertHosts,
  assertListeningAddress,
  assertOrigins,
  credentialOf,
  hasTakenFields,
  isListedOrigin,
  isTakenHost,
  isTakenOrigin,
  type IRequestTarget,
  isVisibleTarget,
  ownAuthorityOf,
  requestTargetOf,
} from '../screening/hosts-and-origins';
import {
  httpPolicyOf,
  type IHTTPPolicy,
  type IHTTPPolicyOption,
  type IHTTPPolicyOptions,
  withPolicy,
} from '../screening/http-policy';
import {
  authorityNamedBy,
  closingOf,
  continueBody,
  cut,
  headerOf,
  type IExchangeIn,
  inTurn,
  isContentLengthCounted,
  isExpectationFailed,
  isTeTaken,
  isTransferEncodingTaken,
  isUnencoded,
  joinedOf,
  keptAliveOf,
  linesOf,
  preflightOf,
  HTTP_REFUSALS,
  refuseExpectation,
  refuseMalformed,
  RESPONSE_HEADERS,
  routeExpectations,
} from '../http/server-fields';
import {
  answerBeforeClose,
  boundHandshakeOf,
  boundHeadOf,
  boundKeptOf,
  boundSessionOf,
  createSendPace,
  HEADERS_TIMEOUT,
  MAXIMUM_CONNECTIONS,
  MAXIMUM_CONNECTIONS_PER_ADDRESS,
  MINIMUM_SEND_BYTES_PER_SECOND,
  resetOn,
  SEND_GRACE_PERIOD,
  sendQueueOf,
  streamOver,
} from '../transport/server-bounds';
import { createTransportServerLife } from '../transport/server-life';
import { type ITransportServerBound, listenOn } from '../net/listening';
import { LOCALHOST } from '../transport/transport-server';
import { clientAddressOf, trustedProxiesOf } from '../screening/trusted-proxies';
import type {
  HTTPRequestListener,
  IHTTPRequestLike,
  IHTTPResponseLike,
  IHTTPServerLike,
  ITransportServerAddress,
} from '../transport/server-types';
import { MAXIMUM_UNSENT_BYTES } from '../websocket/websocket-transport-server';
import { createHTTPBinding } from './binding';
import { createEventStream, EVENT_STREAM_MEDIA_TYPE, type IEventStream } from './events';
import { createJsonForm, JsonFormError, responseFieldOf } from './json-form';
import {
  type Arose,
  authSchemeOf,
  challengeOf,
  DEFAULT_CHALLENGE,
  type Encoding,
  type IProblem,
  problemOfFailure,
  problemOfOwn,
  problemOfRefusal,
  PROBLEM_MEDIA_TYPE,
} from './problems';
import type { HttpMethod, HttpPayload, IHttpRouteInit, IHttpRouteTemplate } from './routes';
import {
  isTie,
  type ITemplate,
  parseTemplate,
  rawPathOf,
  routeIndexOf,
  variablesOf,
  type IRawPath,
} from './templates';

export { routeExpectations } from '../http/server-fields';

// interfaces

/**
 * A gateway's options (transcoding 2.4, 7.6, 8.7, 8.8, 9.2, 10.3, 11.1): its route table, the
 * in-memory transport its connections cross, its document, and its gates and bounds, one by one or
 * as one policy, which the HTTP transport takes too.
 */
export interface IHTTPGatewayOptions extends IHTTPPolicyOptions, IHTTPPolicyOption {
  /**
   * What a call presents of a request's `authorization` (2.4): `elsewhere`, the field whole, by
   * default; `bearer-jwt`, a `Bearer` token as a `JWT`, another auth-scheme or `Bearer` alone
   * presenting none.
   */
  readonly authorization?: 'bearer-jwt' | 'elsewhere' | undefined;
  /** The challenge a 401 carries, `Bearer` by default (7.6). */
  readonly challenge?: string | undefined;
  /** The clock it runs on, and its exchanges' clients; the platform's by default. */
  readonly clock?: IClock | undefined;
  /**
   * Builds its own listener, for `start`: `node:http`'s `createServer` by default, `node:https`'s
   * or `node:http2`'s. Given or not, `listener` answers as a handler an application mounts on a
   * server of its own. Mounted on a server nothing routes, it leaves `Expect` to that server:
   * Node's server sends 100 before the gateway judges the request to a value its token test takes,
   * and answers 417 itself to any other, a value that holds no member among them; a server that
   * listens to `checkContinue` writes its own 100. Call {@link routeExpectations} on the server
   * that mounts the gateway to have it judge `Expect` as on its own listener. The HTTP transport's
   * server is already routed. The gateway sets its `headersTimeout`
   * and its `keepAliveTimeout` to its own, its `keepAliveTimeoutBuffer` past both, its
   * `requestTimeout` to 0 and its `connectionsCheckingInterval` to a second, where the server has
   * them, and times each kept socket, each HTTP/2 session and each TLS handshake itself. A server
   * with a `keepAliveTimeout` of its own, other than Node's 5,000, fails the start. A server that
   * listens to `checkContinue` or `checkExpectation` itself answers `Expect` itself, the gateway
   * leaving it each event; otherwise the gateway takes both, and hands each request to `listener`
   * once. A request listener hands on the response it is given, the same object: the 100 owed is
   * kept against it. A request the listener keeps for a route of the application's own is handed on
   * with its `Expect` as it came. A `100-continue` alone gets its 100 as the route first reads the
   * body, once, whether the read or the route's own `response.writeContinue()` writes it. A route
   * that set its head before that read has its head sent then, and no 100; none comes once its
   * answer ended.
   */
  readonly createServer?:
    | ((listener: HTTPRequestListener, options: { address: string }) => IHTTPServerLike)
    | undefined;
  /** The document its builder wrote, served at `/openapi.json` (11.1); none, it serves none. */
  readonly document?: string | undefined;
  /** Milliseconds between a quiet stream's comments, 30 s by default; `Infinity`, none (8.7). */
  readonly heartbeat?: number | undefined;
  /**
   * The router limits of each exchange's client; `LIMIT_DEFAULTS`' where they say nothing. They are
   * judged as the gateway is built, before any option of its own, and under `bearer-jwt` hold a
   * `JWT`'s header (10.2).
   */
  readonly limits?: RouterLimitsOptions | undefined;
  /** The calls under way at once, every caller's (10.3), 10,000 by default. */
  readonly maximumExchanges?: number | undefined;
  /** The calls under way at once of one caller's address (10.3), 256 by default. */
  readonly maximumExchangesPerAddress?: number | undefined;
  /** What a stream's response may hold unsent before it is dropped (10.2), a WebSocket's default. */
  readonly maximumUnsentBytes?: number | undefined;
  /** The base an application failure's name follows as its problem's type (7.3); none, `about:blank`. */
  readonly problemTypes?: string | undefined;
  /** Its route table: beadc's `HTTP_ROUTES`. */
  readonly routes: readonly IHttpRouteInit[];
  /** Milliseconds a call waits for its answer, 5 s by default; `Infinity`, without end (9.2). */
  readonly timeout?: number | undefined;
  /** The in-memory transport its connections cross, which its application's server joined (2.2). */
  readonly transport: IMemoryTransportServerLike;
  /** The notifications a stream lets come before its response took them (8.8), 16 by default. */
  readonly window?: number | undefined;
}

/** Where a gateway's own listener listens. */
export interface IHTTPGatewayStartOptions {
  /**
   * An IP address, bare, or `localhost`, both loopbacks, by default, as a transport's (spec 15.12):
   * any other is a {@link ProgrammerError}.
   */
  readonly address?: string | undefined;
  /** Its port; 0, any free one. */
  readonly port?: number | undefined;
}

/** The events a gateway emits, named by the table that types them. */
export type HTTPGatewayEventMap = {
  /**
   * What went wrong that no caller can mend, reported, its words never in a problem (spec 9.0):
   * each failure it answers a call with 500 or above but `PROCEDURE_FAILED`, its server's report of
   * its application's (transcoding 7.6) — a code between it and its server, an answer its stock
   * library refuses, a scheme its server takes none of, its timeout, its connection closed or never
   * drawn, a result Bead's proto JSON form holds none of, what no gate foresaw.
   */
  error: [error: Error];
};

/**
 * A gateway: its handler, its own listener's start and stop, and what it reports. Its dispose is its
 * stop, then final: a start after it is refused, and a later dispose settles with the first. What its
 * application's own server routes to it once that settled is answered.
 */
export interface IHTTPGateway extends AsyncDisposable {
  /**
   * Answers an exchange whose path one of its routes or its document matches, and gives `true`;
   * gives `false` for any other, written nothing, for the server it is mounted on to answer. Its own
   * listener, which `start` opens, answers every path, 404 where none matches. Call
   * {@link routeExpectations} on a server of your own to have the gateway judge `Expect`.
   */
  readonly listener: (request: IHTTPRequestLike, response: IHTTPResponseLike) => boolean;

  /** Takes a listener off `event`. */
  off: <K extends keyof HTTPGatewayEventMap>(
    event: K,
    listener: EmitterListener<HTTPGatewayEventMap[K]>
  ) => void;
  /** Calls `listener` on each `event`; what it throws goes no further, and the exchange answers on. */
  on: <K extends keyof HTTPGatewayEventMap>(
    event: K,
    listener: EmitterListener<HTTPGatewayEventMap[K]>
  ) => void;
  /**
   * Listens on its own listener, built by `createServer`, once until it stops, and gives where: its
   * address, `localhost` where both loopbacks took it, and its port. Refused once disposed, then
   * for its address, then while it listens or binds. A stop or a dispose that comes as it binds ends
   * it: it fails once that settled, `the gateway stopped as it started`.
   */
  start: (options?: IHTTPGatewayStartOptions) => Promise<ITransportServerAddress>;
  /**
   * Closes its listener, and ends every exchange under way, those its application routes to it among
   * them: each call cancelled, its connection closed, or its stream reset over HTTP/2. A start that
   * binds ends too, and nothing listens once this settles. Its own listener takes nothing from this
   * call on. What its application's own server routes to it once this settled is answered, since
   * that listener is the application's to close.
   */
  stop: () => Promise<void>;
}

/** A route of the table, its template parsed. */
interface IServedRoute {
  readonly init: IHttpRouteInit;
  /** Whether a navigation from another site may reach it (10.1, step 5). */
  readonly isNavigable: boolean;
  readonly method: HttpMethod;
  readonly route: IHttpRouteTemplate;
  readonly template: ITemplate;
}

/** A response as the gateway writes it: Node's, its write's backpressure and its drain. */
interface IResponseLike extends IHTTPResponseLike {
  on(event: 'close' | 'drain' | 'finish', listener: () => void): unknown;
  write(chunk: Uint8Array, done?: (error?: Error | null) => void): unknown;
}

/** An exchange under way: its request, its response, and what it holds. */
interface IExchange {
  readonly address: string;
  readonly clientIp: string | undefined;
  readonly port: number | undefined;
  readonly request: IHTTPRequestLike;
  readonly response: IResponseLike;
  /** Whether its body was read whole, so an answer leaves no rest of it to drop. */
  isBodyRead: boolean;
}

/** What a request's target routes it to, judged before its turn. */
interface IRouted {
  readonly isDocument: boolean;
  readonly matching: readonly IServedRoute[];
  readonly methods: readonly string[];
  readonly path: IRawPath | undefined;
  readonly target: IRequestTarget | undefined;
}

// constants

/** Where a gateway serves its document (transcoding 11.1). */
export const DOCUMENT_PATH = '/openapi.json';

/** A call's timeout where its options give none, 9.9's (transcoding 9.2). */
export const TIMEOUT = 5_000;

/** A stream's window where its options give none, 11.11's (transcoding 8.8). */
export const WINDOW = 16;

/** The calls under way at once, every caller's and one address's (transcoding 10.3). */
export const MAXIMUM_EXCHANGES = 10_000;
export const MAXIMUM_EXCHANGES_PER_ADDRESS = 256;

/** The bounds of what comes, 15.12's, each its default there. */
const BODY_BYTES_BUDGET = 268_435_456;
const BODY_GRACE_PERIOD = 5_000;
const MAXIMUM_BODY_BYTES = 16_778_240;
const MINIMUM_BODY_BYTES_PER_SECOND = 240;

// a `JWT` the request's header holds at most, past its fixed part and its block's head (spec 4.4)
const JWT_BYTES = MAXIMUM_HEADER_BYTES - credentialBytesAt(EnvelopeKind.REQUEST, 0);

// the methods in the order an `allow` names them (transcoding 3.10)
const METHOD_ORDER: readonly string[] = Object.freeze([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);

const MEDIA_TYPES: Readonly<Record<Encoding, string>> = Object.freeze({
  json: 'application/json',
  proto: 'application/json',
  raw: 'application/octet-stream',
  text: 'text/plain',
});

const RESULT_MEDIA_TYPES: Readonly<Record<Encoding, string>> = Object.freeze({
  json: 'application/json',
  proto: 'application/json',
  raw: 'application/octet-stream',
  text: 'text/plain;charset=utf-8',
});

// a weight as RFC 9110 §12.4.2's qvalue writes it
const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u;

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

// helpers

const encodingOf = (payload: HttpPayload): Encoding => {
  return typeof payload === 'string' ? payload : 'proto';
};

/** The weight `accept` gives a media type, by its most specific range; 0 where none names it. */
const weightOf = (
  accept: string,
  { exactly, type }: { exactly: boolean; type: string }
): number => {
  const [major] = type.split('/');
  let best: { rank: number; weight: number } | undefined;

  for (const range of accept.split(',')) {
    const [name = '', ...parameters] = range.split(';').map((part) => {
      return part.trim().toLowerCase();
    });
    const rank = name === type ? 3 : name === `${major ?? ''}/*` ? 2 : name === '*/*' ? 1 : 0;

    if (rank === 0 || (exactly && rank !== 3)) {
      continue;
    }

    // * a weight off the qvalue grammar is as none given, 1; of two it reads, the last stands
    let weight = 1;

    for (const parameter of parameters) {
      const at = parameter.indexOf('=');
      const value = parameter.slice(at + 1).trim();

      if (at > 0 && parameter.slice(0, at).trim() === 'q' && QVALUE.test(value)) {
        weight = Number(value);
      }
    }

    if (best === undefined || rank > best.rank) {
      best = { rank, weight };
    }
  }

  return best?.weight ?? 0;
};

/**
 * Whether a request asks for a stream (8.1): its `accept` names `text/event-stream` itself, of a
 * weight above 0 and at least the weight it gives `application/json`; never through a wildcard.
 */
const asksStream = (request: IHTTPRequestLike): boolean => {
  const accept = linesOf(request, 'accept').join(', ');
  const stream = weightOf(accept, { exactly: true, type: EVENT_STREAM_MEDIA_TYPE });

  return stream > 0 && stream >= weightOf(accept, { exactly: false, type: 'application/json' });
};

/**
 * Whether a body's `content-type` is its route's (5.1): one field, its type compared
 * case-insensitively, and no parameter but `charset=utf-8`, in any case; its body sent as it is,
 * as spec 15.12 reads its `content-encoding`.
 */
const isTakenType = (request: IHTTPRequestLike, encoding: Encoding): boolean => {
  if (!isUnencoded(request)) {
    return false;
  }

  // ! `headers` keeps the first of two content-type fields: each line is counted where it stands
  const types = linesOf(request, 'content-type');

  if (types.length !== 1) {
    return false;
  }

  const [type = '', ...parameters] = (types[0] ?? '').split(';');

  if (type.trim().toLowerCase() !== MEDIA_TYPES[encoding]) {
    return false;
  }

  return parameters.every((parameter) => {
    const at = parameter.indexOf('=');
    const value = parameter
      .slice(at + 1)
      .trim()
      .toLowerCase();

    // a value as a token or a quoted string (RFC 9110 §5.6.6)
    return (
      at > 0 &&
      parameter.slice(0, at).trim().toLowerCase() === 'charset' &&
      (value === 'utf-8' || value === '"utf-8"')
    );
  });
};

/** Whether a request carries content: a length past 0, or a transfer coding (4.4, 10.1 step 8). */
const carriesContent = (request: IHTTPRequestLike): boolean => {
  return (
    Number(headerOf(request, 'content-length') ?? '0') > 0 ||
    headerOf(request, 'transfer-encoding') !== undefined
  );
};

/**
 * Whether the server it is mounted on read a request's body before it, wholly or in part (10.1, step
 * 10): a byte of it read, or its end reached where it carries content; one that ended and carries
 * none is the empty body, and a request that tells neither, untouched.
 */
const isBodyTaken = (request: IHTTPRequestLike): boolean => {
  return (
    request.readableDidRead === true || (request.readableEnded === true && carriesContent(request))
  );
};

/**
 * What an `authorization` presents under `bearer-jwt` (2.4), its spaces and tabs removed: `Bearer`,
 * one or more spaces, then its token as it stands; none for `Bearer` alone or another auth-scheme;
 * `malformed` for `Bearer` followed by anything else.
 */
const bearerOf = (value: string): { readonly token?: string } | 'malformed' => {
  // * its auth-scheme, RFC 9110 §11.1: a run of `tchar`, so `Bearerabc` and `Bearer.abc` are others
  const scheme = authSchemeOf(value);

  if (scheme.toLowerCase() !== 'bearer') {
    return {};
  }

  const rest = value.slice(scheme.length);

  if (rest === '') {
    return {};
  }

  // ! spaces alone separate it from its token, RFC 9110 §11.4's `1*SP`: a tab is no separator
  if (!rest.startsWith(' ')) {
    return 'malformed';
  }

  // the token, `token68` or not, is its server's to judge (13.8), a tab first among it included
  return { token: rest.replace(/^ +/u, '') };
};

/** Whether an `if-none-match` holds `etag`, weakly compared, or `*`, alone or among others (RFC 9110 §13.1.2). */
const matchesTag = (request: IHTTPRequestLike, etag: string): boolean => {
  return linesOf(request, 'if-none-match')
    .join(',')
    .split(',')
    .some((tag) => {
      const trimmed = tag.trim();

      return trimmed === '*' || trimmed.replace(/^W\//u, '') === etag;
    });
};

/** A protocol failure's scope, as a problem names it. */
const scopeOf = (scope: number): 'application' | 'protocol' => {
  return scope === FailureScope.APPLICATION ? 'application' : 'protocol';
};

/** The server's answer its stock library refused, that refusal its cause. */
class UndecodedAnswerError extends Error {
  constructor(cause: unknown) {
    super("the server's answer does not decode", { cause });
    this.name = 'UndecodedAnswerError';
  }
}

/**
 * The server's answer read: a `proto` result or notification by its stock library, its records
 * checked first, as its codec reads one, or a `text` one as spec 17.4 reads it; what refuses it is
 * the answer's, never the gateway's (7.5, item 2).
 */
const decodedOf = <T>(read: () => T): T => {
  try {
    return read();
  } catch (error) {
    throw new UndecodedAnswerError(error);
  }
};

// definition

/**
 * A gateway of `options.routes`, beadc's route table (transcoding 1.1): each request judged in 10.1's
 * order — HTTP's own, its host, its path, its origin, Fetch Metadata, a preflight, its method, its
 * type, its fields and bounds, its body as it comes — then bound, read by Bead's mapping and called
 * through one Bead connection drawn for its exchange across `options.transport`, closed as its
 * response ends. Its result answers 200 in Bead's proto JSON form, its failure a problem by where it
 * arose, a stream Server-Sent Events. Options that do not hold are a {@link ProgrammerError}.
 *
 * @example
 * import { createHTTPGateway } from '@francisdesjardins/bead/http-gateway';
 * import { joinTransports } from '@francisdesjardins/bead/joined-transport-server';
 * import { createMemoryTransportServer } from '@francisdesjardins/bead/memory-transport-server';
 * import { createServer } from '@francisdesjardins/bead/server';
 *
 * const memory = createMemoryTransportServer();
 * const server = createServer({ transport: joinTransports([memory, webSocket]) });
 * const gateway = createHTTPGateway({
 *   document: OPENAPI_DOCUMENT,
 *   routes: HTTP_ROUTES,
 *   transport: memory,
 * });
 *
 * await memory.start();
 * await gateway.start({ port: 8080 });
 */
export const createHTTPGateway = (given: IHTTPGatewayOptions): IHTTPGateway => {
  // * its limits first, as a router judges them, and under `bearer-jwt` the floor of the JWT it
  // presents for each caller that brings one, before any option of its own (10.2)
  const limits = limitsOf(given.limits);

  if (given.authorization === 'bearer-jwt') {
    assertLimitsHoldJwt(limits);
  }

  const options = withPolicy(given);
  const {
    authorization = 'elsewhere',
    bodyBytesBudget = BODY_BYTES_BUDGET,
    bodyGracePeriod: givenBodyGracePeriod = BODY_GRACE_PERIOD,
    challenge,
    clock = PLATFORM_CLOCK,
    document,
    headersTimeout: givenHeadersTimeout = HEADERS_TIMEOUT,
    heartbeat: givenHeartbeat = HEARTBEAT,
    hosts,
    // * an application that bounds the head alone keeps the one time it had for both
    keepAliveTimeout: givenKeepAliveTimeout = givenHeadersTimeout,
    maximumBodyBytes = MAXIMUM_BODY_BYTES,
    maximumConnections = MAXIMUM_CONNECTIONS,
    maximumConnectionsPerAddress = MAXIMUM_CONNECTIONS_PER_ADDRESS,
    maximumExchanges = MAXIMUM_EXCHANGES,
    maximumExchangesPerAddress = MAXIMUM_EXCHANGES_PER_ADDRESS,
    maximumUnsentBytes = MAXIMUM_UNSENT_BYTES,
    minimumBodyBytesPerSecond: givenMinimumBody = MINIMUM_BODY_BYTES_PER_SECOND,
    minimumSendBytesPerSecond: givenMinimumSend = MINIMUM_SEND_BYTES_PER_SECOND,
    origins = [],
    problemTypes,
    routes,
    sendGracePeriod: givenSendGracePeriod = SEND_GRACE_PERIOD,
    timeout: givenTimeout = TIMEOUT,
    transport,
    trustedProxies,
    unnamedProxies,
    window = WINDOW,
  } = options;
  const createServer: NonNullable<IHTTPGatewayOptions['createServer']> =
    options.createServer ?? createNodeServer;

  // a caller without types may give anything
  const scheme: unknown = authorization;

  if (scheme !== 'elsewhere' && scheme !== 'bearer-jwt') {
    throw new ProgrammerError("a gateway's authorization is elsewhere or bearer-jwt");
  }

  for (const [name, value] of Object.entries({
    bodyBytesBudget,
    maximumBodyBytes,
    maximumConnections,
    maximumConnectionsPerAddress,
    maximumExchanges,
    maximumExchangesPerAddress,
    maximumUnsentBytes,
    window,
  })) {
    if (!(Number.isSafeInteger(value) && value > 0)) {
      throw new ProgrammerError(`${name} is a whole number above 0, not ${writtenOf(value)}`);
    }
  }

  const timeout = assertHeld('timeout', givenTimeout);
  const heartbeat = assertHeld('heartbeat', givenHeartbeat);
  // * its own bounds of its platform, its pace and its linger, run on the platform's clock
  const platform = PLATFORM_CLOCK;
  // 15.12's four durations and two rates, held once by the policy's own check and in its words, as
  // an HTTP server built on a policy holds them: each given, so each kept
  const {
    bodyGracePeriod,
    headersTimeout,
    keepAliveTimeout,
    minimumBodyBytesPerSecond,
    minimumSendBytesPerSecond,
    sendGracePeriod,
  } = httpPolicyOf({
    bodyGracePeriod: givenBodyGracePeriod,
    headersTimeout: givenHeadersTimeout,
    keepAliveTimeout: givenKeepAliveTimeout,
    minimumBodyBytesPerSecond: givenMinimumBody,
    minimumSendBytesPerSecond: givenMinimumSend,
    sendGracePeriod: givenSendGracePeriod,
  }) as IHTTPPolicy &
    Record<
      | 'bodyGracePeriod'
      | 'headersTimeout'
      | 'keepAliveTimeout'
      | 'minimumBodyBytesPerSecond'
      | 'minimumSendBytesPerSecond'
      | 'sendGracePeriod',
      number
    >;
  const pace = { minimumSendBytesPerSecond, sendGracePeriod };

  assertHosts(hosts);
  assertOrigins(origins);

  const proxies = trustedProxiesOf(trustedProxies, { unnamedProxies });

  // the auth-scheme a credential is of where a 401 tells it `invalid_token`, read as a field's (2.4)
  const challengeScheme = authSchemeOf(challenge ?? DEFAULT_CHALLENGE).toLowerCase();
  // what a refusal of its `authorization` carries under `bearer-jwt` (10.1, step 9; RFC 6750 §3.1)
  const invalidRequest: Record<string, string> =
    authorization === 'bearer-jwt'
      ? { 'www-authenticate': challengeOf(challenge ?? DEFAULT_CHALLENGE, 'invalid_request') }
      : {};

  // ── The table ──────────────────────────────────────────────────────────────

  // ! a template off http.proto's grammar is refused as the gateway is built, naming its route
  const served: IServedRoute[] = routes.flatMap((init) => {
    return init.routes.map((route) => {
      const { reason, template } = parseTemplate(route.template);

      if (template === undefined) {
        throw new ProgrammerError(
          `${init.procedure.procedure.procedureName}'s route ${route.method} ${route.template}: ${reason}`
        );
      }

      return {
        init,
        isNavigable: route.method === 'GET' && init.noSideEffects === true,
        method: route.method,
        route,
        template,
      };
    });
  });

  // ! two routes of one method that tie are refused as the gateway is built, naming both (3.5): a
  // table is a list, which two tables built apart may join with a tie no builder saw
  for (const [index, one] of served.entries()) {
    const tied = served.slice(0, index).find((other) => {
      return other.method === one.method && isTie(other.template, one.template);
    });

    if (tied !== undefined) {
      throw new ProgrammerError(
        `${one.init.procedure.procedure.procedureName}'s route ${one.method} ${one.route.template} ties ${tied.init.procedure.procedure.procedureName}'s route ${tied.method} ${tied.route.template}`
      );
    }
  }
  const schemas = routes.flatMap(({ notification, request, result }) => {
    return [request, result, notification].filter((payload): payload is DescMessage => {
      return typeof payload === 'object';
    });
  });
  const form = createJsonForm(schemas);
  const binding = createHTTPBinding(schemas);
  const documentBytes = document === undefined ? undefined : ENCODER.encode(document);
  const etag =
    documentBytes === undefined
      ? undefined
      : `"${createHash('sha256').update(documentBytes).digest('hex')}"`;

  // ── Bounds ─────────────────────────────────────────────────────────────────

  // the calls and the streams under way, every caller's and by address, and the body bytes held
  const calls = { all: 0, byAddress: new Map<string, number>() };
  const streams = { all: 0, byAddress: new Map<string, number>() };
  let bodyBytes = 0;
  // every exchange under way, ended by a stop
  const live = new Set<() => void>();
  const emitter = createEmitter<HTTPGatewayEventMap>();

  // ! what a listener of `error` throws is dropped, and the exchange answers on (spec 15.1)
  const report = (reason: unknown): void => {
    tellError(emitter, [toError(reason)]);
  };

  /** A call or a stream held against its bounds (10.3): its release, or the words of the bound it is past. */
  const admit = (
    counts: typeof calls,
    {
      address,
      isStream,
      most,
      mostPerAddress,
    }: { address: string; isStream: boolean; most: number; mostPerAddress: number }
  ): { refused: string } | { release: () => void } => {
    const held = counts.byAddress.get(address) ?? 0;

    if (counts.all >= most) {
      return {
        refused: isStream
          ? 'the streams under way hold maximumConnections'
          : 'the calls under way hold maximumExchanges',
      };
    }

    if (held >= mostPerAddress) {
      return {
        refused: isStream
          ? 'the streams of its address hold maximumConnectionsPerAddress'
          : 'the calls of its address hold maximumExchangesPerAddress',
      };
    }

    counts.all += 1;
    counts.byAddress.set(address, held + 1);

    let isReleased = false;

    return {
      release: () => {
        if (isReleased) {
          return;
        }

        isReleased = true;
        counts.all -= 1;

        const left = (counts.byAddress.get(address) ?? 1) - 1;

        if (left === 0) {
          counts.byAddress.delete(address);
        } else {
          counts.byAddress.set(address, left);
        }
      },
    };
  };

  // ── Writing ────────────────────────────────────────────────────────────────

  const writers = new WeakMap<IResponseLike, (bytes: Uint8Array) => Promise<boolean>>();
  const dropped = new WeakSet<IResponseLike>();
  // * a response is dropped and reported once: by its bound, its pace or a write that throws
  const dropWriter = (response: IResponseLike, reason: unknown): void => {
    if (dropped.has(response)) {
      return;
    }
    dropped.add(response);
    report(reason);
    cut(response);
    streamOver(response);
  };
  const writerOf = (response: IResponseLike): ((bytes: Uint8Array) => Promise<boolean>) => {
    const known = writers.get(response);
    if (known !== undefined) {
      return known;
    }
    let gone = false;
    let held = 0;
    let sequence = 0;
    let waiting: ((taken: boolean) => void) | undefined;
    // one write after the one before it, so each keeps its own settlement and pace
    let pending = Promise.resolve(true);
    const unsent = (): number => {
      return Math.max(held, response.writableLength ?? 0);
    };
    const sendPace = createSendPace(
      {
        clock: platform,
        queue: sendQueueOf(response),
        unsent,
        late: () => {
          dropWriter(
            response,
            new Error(
              `the response is dropped: minimumSendBytesPerSecond ${String(pace.minimumSendBytesPerSecond)} after sendGracePeriod ${String(pace.sendGracePeriod)}ms`
            )
          );
        },
      },
      pace
    );
    const drain = (): void => {
      held = 0;
      sendPace.stop();
      const resolve = waiting;
      waiting = undefined;
      resolve?.(!gone);
    };
    response.on('drain', () => {
      if ((response.writableLength ?? 0) === 0) {
        drain();
      }
    });
    const end = (): void => {
      gone = true;
      drain();
    };
    response.on('close', end);
    response.on('finish', end);
    const write = (bytes: Uint8Array): Promise<boolean> => {
      if (gone) {
        return Promise.resolve(false);
      }
      if (unsent() + bytes.length > maximumUnsentBytes) {
        dropWriter(
          response,
          new Error(
            `the response is dropped: maximumUnsentBytes ${byteCountOf(maximumUnsentBytes)}`
          )
        );
        return Promise.resolve(false);
      }
      return new Promise((resolve) => {
        const own = { sequence: ++sequence, completed: false };
        waiting = resolve;
        held = bytes.length;
        let taken: boolean;
        try {
          taken =
            response.write(bytes, (error) => {
              own.completed = true;
              if (own.sequence !== sequence) {
                return;
              }
              // its client went: nothing to report, and the response is let go
              if (error !== undefined && error !== null) {
                gone = true;
                cut(response);
              }
              drain();
            }) !== false;
        } catch (error) {
          // ! a client gone fails a write by its callback, so a write that throws is its host's bug:
          // it is reported, and it settles false, so that no write rejects
          gone = true;
          dropWriter(response, error);
          drain();
          return;
        }
        if (gone || own.completed) {
          drain();
          return;
        }
        sendPace.hand(bytes.length);
        if (taken && (response.writableLength ?? 0) === 0) {
          drain();
        }
      });
    };
    const enqueue = (bytes: Uint8Array): Promise<boolean> => {
      pending = pending.then(() => {
        return write(bytes);
      });
      return pending;
    };
    writers.set(response, enqueue);
    return enqueue;
  };

  /** Writes an exchange's whole response: its fields, and its body unless it answers a `HEAD`. */
  const answer = (
    exchange: IExchange,
    {
      body,
      fields = {},
      isPlain = false,
      reason,
      status,
    }: {
      body?: Uint8Array | undefined;
      fields?: Readonly<Record<string, string>> | undefined;
      /** Whether it writes none of a call's fields: the document's. */
      isPlain?: boolean;
      reason?: string | undefined;
      status: number;
    }
  ): void => {
    const { request, response } = exchange;

    if (response.headersSent) {
      response.end();

      return;
    }

    // * a body its request declares and it did not read whole closes its connection, whatever of it
    // came; a request that declares none keeps it (spec 15.12)
    const closing =
      exchange.isBodyRead || !carriesContent(request)
        ? {}
        : closingOf(exchange, { clock: platform });

    response.writeHead(status, {
      ...(isPlain
        ? { vary: RESPONSE_HEADERS.vary, 'x-content-type-options': 'nosniff' }
        : RESPONSE_HEADERS),
      // * a 204 or a 304 carries no length
      ...(body === undefined ? keptAliveOf(response) : {}),
      ...fields,
      ...(body === undefined ? {} : { 'content-length': String(body.length) }),
      ...(reason === undefined ? {} : { [REFUSAL_HEADER]: reason }),
      ...closing,
    });

    if (body === undefined || request.method === 'HEAD') {
      response.end();
    } else {
      const write = writerOf(response);
      const whole = async (): Promise<void> => {
        for (let offset = 0; offset < body.length; offset += 64 * 1024) {
          if (!(await write(body.subarray(offset, offset + 64 * 1024)))) {
            return;
          }
        }
        response.end();
      };
      void whole().catch((error: unknown) => {
        report(error);
        cut(response);
      });
    }
  };

  /** Answers a problem: a call's failure, or a refusal of the gateway's own, marked by its reason. */
  const answerProblem = (
    exchange: IExchange,
    { problem, reason }: { problem: IProblem; reason?: string | undefined }
  ): void => {
    answer(exchange, {
      body: ENCODER.encode(problem.body),
      fields: { ...problem.fields, 'content-type': PROBLEM_MEDIA_TYPE },
      reason,
      status: problem.status,
    });
  };

  /** Refuses an exchange as one of the gateway's own (7.7), `about:blank`, its words its detail. */
  const refuse = (
    exchange: IExchange,
    {
      detail,
      fields = {},
      reason,
      status,
    }: { detail: string; fields?: Record<string, string>; reason: string; status: number }
  ): void => {
    const problem = problemOfRefusal(status, detail);

    answerProblem(exchange, { problem: { ...problem, fields }, reason });
  };

  // ── The body ───────────────────────────────────────────────────────────────

  /**
   * An exchange's body as it comes (10.1, step 10): past `maximumBodyBytes`, 413; past the budget,
   * 503; slower than its rate once its grace passed, 408; each answered here, and `undefined` given.
   */
  const readBody = (exchange: IExchange): Promise<Uint8Array | undefined> => {
    const { request } = exchange;

    // * every gate before it passed: a 100 owed goes now, as its body's first byte is awaited
    continueBody(exchange);

    return new Promise((resolve) => {
      // * a body that came empty and ended before it, whatever read it: its `end` came already
      if (request.readableEnded === true) {
        exchange.isBodyRead = true;
        resolve(new Uint8Array(0));

        return;
      }

      const chunks: Uint8Array[] = [];
      let received = 0;
      let isSettled = false;
      const headAt = clock.performance.now();
      let slow: TimeoutId | undefined;

      const settle = (body: Uint8Array | undefined): void => {
        if (isSettled) {
          return;
        }

        isSettled = true;
        clock.clearTimeout(slow);
        bodyBytes -= received;
        resolve(body);
      };

      const fail = (end: {
        detail: string;
        fields?: Record<string, string>;
        reason: string;
        status: number;
      }) => {
        settle(undefined);
        refuse(exchange, end);
      };

      const paceBody = (): void => {
        clock.clearTimeout(slow);

        const due =
          headAt +
          Math.max(bodyGracePeriod, Math.ceil((received * 1_000) / minimumBodyBytesPerSecond));

        slow = clock.setTimeout(
          () => {
            fail({
              detail: 'a body slower than minimumBodyBytesPerSecond',
              reason: HTTP_REFUSALS.TOO_SLOW,
              status: 408,
            });
          },
          Math.max(1, Math.ceil(due - clock.performance.now()))
        );
        (slow as { unref?: () => unknown }).unref?.();
      };

      request.on('data', (chunk) => {
        if (isSettled) {
          return;
        }

        received += chunk.length;
        bodyBytes += chunk.length;

        if (received > maximumBodyBytes) {
          return (
            fail({
              detail: `a body past maximumBodyBytes ${String(maximumBodyBytes)}`,
              reason: HTTP_REFUSALS.TOO_LARGE,
              status: 413,
            }),
            undefined
          );
        }

        if (bodyBytes > bodyBytesBudget) {
          return (
            fail({
              detail: 'the bodies under way hold bodyBytesBudget',
              fields: { 'retry-after': '1' },
              reason: HTTP_REFUSALS.BUSY,
              status: 503,
            }),
            undefined
          );
        }

        chunks.push(chunk);
        paceBody();

        return undefined;
      });
      request.on('end', () => {
        exchange.isBodyRead = true;
        settle(Buffer.concat(chunks));
      });
      request.on('close', () => {
        settle(undefined);
      });
      request.on('error', () => {
        settle(undefined);
      });
      paceBody();
    });
  };

  // ── The call ───────────────────────────────────────────────────────────────

  /**
   * The credential a call presents of a request's `authorization` (2.4), its `Bearer` read at step
   * 9 under `bearer-jwt`, or the refusal it is.
   */
  const credentialFrom = (
    value: string | undefined,
    { token }: { readonly token?: string }
  ): { credential?: RequestCredential | undefined; problem?: IProblem | undefined } => {
    if (value === undefined) {
      return {};
    }

    if (authorization === 'elsewhere') {
      return { credential: { carried: value, scheme: CredentialScheme.ELSEWHERE } };
    }

    // `Bearer` alone, or another auth-scheme: no credential, as an empty field (RFC 6750 §3.1)
    if (token === undefined) {
      return {};
    }

    if (ENCODER.encode(token).length > JWT_BYTES) {
      return {
        problem: problemOfOwn('jwt', `a token past ${String(JWT_BYTES)} bytes`),
      };
    }

    return { credential: { scheme: CredentialScheme.JWT, token } };
  };

  /** A payload's JSON, or its bytes, as a result's body (5.1, 5.6, 5.8). */
  const resultBodyOf = (
    chosen: IServedRoute,
    { bytes, isNotification }: { bytes: Uint8Array; isNotification: boolean }
  ): { body: string } | { bytes: Uint8Array } => {
    const { init, route } = chosen;
    const payload = isNotification ? init.notification : init.result;
    const codec = isNotification ? init.procedure.notification : init.procedure.result;

    // * a text one read as spec 17.4 reads it, on a call as on a stream: what refuses it is the answer's
    if (payload === 'text') {
      decodedOf(() => {
        return PAYLOAD_CODECS.text.decode(bytes);
      });
    }

    if (payload === undefined || codec === undefined || typeof payload === 'string') {
      return { bytes };
    }

    // * the stock library's own read, its records checked: what it refuses is the server's answer
    const message = decodedOf(() => {
      return codec.decode(bytes) as Message;
    });

    return {
      body:
        route.responseBody === undefined || isNotification
          ? form.write(payload, message)
          : form.writeField(responseFieldOf(payload, route.responseBody), message),
    };
  };

  /** A failure the call came to, as its problem: by its code and where it arose, or the gateway's own. */
  const problemOfCall = (
    reason: unknown,
    {
      chosen,
      credential,
      encoding,
      isHanded,
      variables,
    }: {
      chosen: IServedRoute;
      credential: boolean;
      encoding: Encoding;
      isHanded: boolean;
      variables: readonly string[];
    }
  ): IProblem | undefined => {
    if (reason instanceof FailureError) {
      const arose: Arose = reason.origin === 'local' ? (isHanded ? 'answer' : 'client') : 'server';
      const request = chosen.init.request;

      const isScheme =
        reason.code === ProtocolCode.CREDENTIAL_UNSUPPORTED &&
        reason.scope === FailureScope.PROTOCOL;

      if (isScheme) {
        report(
          new Error(`the server takes none of the scheme this gateway presents: ${reason.detail}`, {
            cause: reason,
          })
        );
      }

      const problem = problemOfFailure(
        {
          arose,
          code: reason.code,
          credential,
          detail: reason.detail,
          encoding,
          scope: scopeOf(reason.scope),
        },
        {
          catalogue: chosen.init.failures,
          challenge,
          problemTypes,
          ...(typeof request === 'object'
            ? { route: { body: chosen.route.body, request, variables } }
            : {}),
        }
      );

      // * every failure it answers 500 or above is reported but PROCEDURE_FAILED, its server's
      // report of its application's (7.6)
      if (
        problem.status >= 500 &&
        !isScheme &&
        !(reason.code === ProtocolCode.PROCEDURE_FAILED && reason.scope === FailureScope.PROTOCOL)
      ) {
        report(reason);
      }

      return problem;
    }

    if (reason instanceof TimeoutError) {
      report(reason);

      return problemOfOwn('timeout', `no answer within ${String(timeout)} ms`);
    }

    // * the mapping's own words of the result it holds no form of, fixed in transcoding.json
    if (reason instanceof JsonFormError) {
      report(reason);

      // ! a detail of the side's own words: the mapping's own, fixed in transcoding.json
      return problemOfOwn('unwritable', reason.message);
    }

    if (reason instanceof CancelError) {
      return undefined;
    }

    if (reason instanceof DisconnectError) {
      report(reason);

      return problemOfOwn('closed', 'the connection closed');
    }

    // the stock library's refusal of a result, or a notification, the server answered: its words
    // are never the gateway's, reported, and its code alone answers (9.0)
    if (reason instanceof UndecodedAnswerError) {
      report(reason.cause);

      return problemOfFailure(
        { arose: 'answer', code: ProtocolCode.PAYLOAD_UNDECODABLE, scope: 'protocol' },
        { challenge }
      );
    }

    // ! what no gate foresaw: its words are reported, never the gateway's
    report(reason);

    return problemOfOwn('failed', '');
  };

  /** Serves an exchange its routes take, past the gates of 10.1's steps 8 to 11. */
  const serve = async (
    exchange: IExchange,
    { chosen, path, query }: { chosen: IServedRoute; path: IRawPath; query: string }
  ): Promise<void> => {
    const { request, response } = exchange;
    const { init, route, template } = chosen;
    // * heard first: nothing is written once its response closed, whatever ends after
    let isGone = false;

    response.on('close', () => {
      isGone = true;
    });
    const encoding = encodingOf(init.request);
    const takesBody = route.body !== undefined;

    // 8: its type, or content where its route takes none
    if (takesBody && !isTakenType(request, encoding)) {
      return (
        refuse(exchange, {
          detail: `this route's body is ${MEDIA_TYPES[encoding]}, unencoded`,
          reason: HTTP_REFUSALS.TYPE,
          status: 415,
        }),
        undefined
      );
    }

    if (!takesBody && carriesContent(request)) {
      return (
        refuse(exchange, {
          detail: 'content to a route that takes none',
          reason: HTTP_REFUSALS.MALFORMED,
          status: 400,
        }),
        undefined
      );
    }

    // 9: its fields and its bounds
    if (linesOf(request, 'authorization').length > 1) {
      return (
        refuse(exchange, {
          detail: 'two authorization fields',
          fields: invalidRequest,
          reason: HTTP_REFUSALS.MALFORMED,
          status: 400,
        }),
        undefined
      );
    }

    const field = credentialOf(linesOf(request, 'authorization'));
    const bearer = authorization === 'bearer-jwt' && field !== undefined ? bearerOf(field) : {};

    if (bearer === 'malformed') {
      return (
        refuse(exchange, {
          detail: "Bearer followed by neither a space nor the field's end",
          fields: invalidRequest,
          reason: HTTP_REFUSALS.MALFORMED,
          status: 400,
        }),
        undefined
      );
    }

    const declared = Number(headerOf(request, 'content-length') ?? Number.NaN);

    if (Number.isFinite(declared) && declared > maximumBodyBytes) {
      return (
        refuse(exchange, {
          detail: `a body declared past maximumBodyBytes ${String(maximumBodyBytes)}`,
          reason: HTTP_REFUSALS.TOO_LARGE,
          status: 413,
        }),
        undefined
      );
    }

    const isStream = init.notification !== undefined && asksStream(request);
    const admitted = isStream
      ? admit(streams, {
          address: exchange.address,
          isStream,
          most: maximumConnections,
          mostPerAddress: maximumConnectionsPerAddress,
        })
      : admit(calls, {
          address: exchange.address,
          isStream,
          most: maximumExchanges,
          mostPerAddress: maximumExchangesPerAddress,
        });

    if ('refused' in admitted) {
      return (
        refuse(exchange, {
          detail: admitted.refused,
          fields: { 'retry-after': '1' },
          reason: HTTP_REFUSALS.BUSY,
          status: 503,
        }),
        undefined
      );
    }

    const { release } = admitted;

    response.on('close', release);

    if (isStream && headerOf(request, 'last-event-id') !== undefined) {
      release();

      return (answer(exchange, { status: 204 }), undefined);
    }

    // 10: its body as it comes, none of it read before by the server it is mounted on, judged
    // before its first byte is awaited
    if (takesBody && isBodyTaken(request)) {
      // ! a failure of its own: its words reported, never in the problem; over HTTP/1, its
      // connection closed, since what is left of the body is never read (RFC 9112 §9.3)
      report(new Error('a body read before the gateway took its request'));

      return (
        answerProblem(exchange, {
          problem: {
            ...problemOfOwn('failed', ''),
            fields: request.httpVersionMajor === 1 ? { connection: 'close' } : {},
          },
        }),
        undefined
      );
    }

    const body = takesBody ? await readBody(exchange) : undefined;

    if (takesBody && body === undefined) {
      return undefined;
    }

    exchange.isBodyRead ||= !takesBody;

    // 11: its credential, then its binding and its reading
    const { credential, problem: refused } = credentialFrom(field, bearer);

    if (refused !== undefined) {
      return (answerProblem(exchange, { problem: refused }), undefined);
    }

    // * a 401 tells `invalid_token` only to a credential of its challenge's auth-scheme (7.6.8)
    const isChallenged =
      credential !== undefined &&
      field !== undefined &&
      authSchemeOf(field) !== '' &&
      authSchemeOf(field).toLowerCase() === challengeScheme;

    const decoded = variablesOf(template, path);
    const variables = template.variables.map(({ fieldPath }) => {
      return fieldPath;
    });
    let payload: Uint8Array;

    try {
      if (decoded.variables === undefined) {
        throw new JsonFormError(decoded.reason, { place: { parameter: decoded.fieldPath } });
      }

      if (typeof init.request === 'object') {
        const message = binding.bind(init.request, {
          body,
          isPatch: route.method === 'PATCH',
          query,
          routeBody: route.body,
          variables: decoded.variables,
        });

        payload = toBinary(init.request, message);
      } else if (
        // * a query of empty sequences alone, `?&`, carries no parameter, as a message's binds none
        query.split('&').some((sequence) => {
          return sequence !== '';
        })
      ) {
        throw new JsonFormError('a query beside a body of the whole request');
      } else {
        payload = body ?? new Uint8Array();
      }
    } catch (error) {
      if (!(error instanceof JsonFormError)) {
        throw error;
      }

      // * the mapping's own words of the client's own request, fixed in transcoding.json, and
      // where the request carried what it refuses, cut, never in its words (7.4)
      return (
        answerProblem(exchange, {
          problem: problemOfFailure(
            {
              arose: 'gateway',
              code: ProtocolCode.PAYLOAD_UNDECODABLE,
              // ! a detail of the side's own words: the mapping's own, fixed in transcoding.json
              detail: error.message,
              place: error.place,
              scope: 'protocol',
            },
            { challenge }
          ),
        }),
        undefined
      );
    }

    // * one Bead connection for this exchange, closed as its response ends (2.1); its client
    // declares no resolver: a command its server sends is answered SERVICE_UNKNOWN (2.6)
    const client = createClient(
      { transport: createMemoryTransportClient({ clock }) },
      { devtools: false, limits }
    );
    const abort = new AbortController();
    let isClosed = false;
    const close = (): void => {
      if (!isClosed) {
        isClosed = true;
        abort.abort(new CancelError('the exchange ended'));
        void client[Symbol.asyncDispose]();
      }
    };

    response.on('close', close);

    try {
      await client.connect({
        clientAddress:
          exchange.clientIp === undefined ? undefined : { address: exchange.clientIp, kind: 'ip' },
        ...(exchange.port === undefined ? {} : { port: exchange.port }),
        server: transport,
      });
    } catch (error) {
      if (abort.signal.aborted) {
        return undefined;
      }

      // ! the in-memory transport's words tell of the gateway's inside, never its client's request
      report(error);

      // * a connection its server would not draw, in time or at all, is 503; anything else, what no
      // gate foresaw
      return (
        answerProblem(exchange, {
          problem:
            error instanceof ConnectError || error instanceof TimeoutError
              ? problemOfFailure(
                  {
                    arose: 'client',
                    code: ProtocolCode.DESTINATION_UNREACHABLE,
                    scope: 'protocol',
                  },
                  { challenge }
                )
              : problemOfOwn('failed', ''),
        }),
        undefined
      );
    }

    let isHanded = false;
    let stream: IEventStream | undefined;
    const procedure = init.procedure.procedure;
    let notification: INotificationLike | undefined;
    // * a stream's call settled, its result handed to its stream or its failure answered: its end follows
    let settle = (): void => {};

    if (isStream) {
      const write = writerOf(response);
      // * a HEAD is answered as its GET begins, and ends at its head, its subscription with it (8.1)
      const isHead = request.method === 'HEAD';
      // the stream's end follows its last queued event
      let written = Promise.resolve(false);
      const opened = createEventStream(
        {
          answer: (problem) => {
            if (isHead) {
              release();
            }

            answerProblem(exchange, { problem });
            close();
          },
          end: () => {
            void written.then(() => {
              response.end();
              close();
            });
          },
          open: () => {
            // * its head goes with its first write, so that a drop past its bound writes nothing
            response.writeHead(200, {
              ...RESPONSE_HEADERS,
              'content-type': EVENT_STREAM_MEDIA_TYPE,
              // ! a HEAD has no length to write
              ...(isHead ? keptAliveOf(response) : {}),
            });

            if (isHead) {
              // ! its place freed before its socket takes its head, where its caller may ask again,
              // never left to its response's `close`
              isGone = true;
              release();
              opened.close();
              close();
              response.end();
            }
          },
          write: async (text) => {
            if (isGone) {
              return;
            }

            const chunk = ENCODER.encode(text);

            // ! a reader past what it may hold unsent is dropped, as a WebSocket's is, before
            // the write that would pass it goes (10.2)
            written = write(chunk);
            await written;
          },
        },
        { clock, heartbeat }
      );

      response.on('close', () => {
        opened.close();
      });
      stream = opened;

      // ! the end its router tells, or a notification's failure, waits on its call's settling: a
      // drop comes right behind the result, before this exchange has written that result; the first
      // of two ends is the one written
      let isSettled = false;
      let ending: IProblem | undefined;
      const end = (problem: IProblem): void => {
        if (isSettled) {
          opened.failure(problem);
        } else {
          ending ??= problem;
        }
      };

      settle = () => {
        isSettled = true;

        if (ending !== undefined) {
          opened.failure(ending);
        }
      };
      notification = {
        ...procedure,
        drop: (failure?: IReceivedFailure) => {
          end(
            failure === undefined
              ? problemOfOwn('closed', 'the connection closed')
              : problemOfFailure(
                  {
                    arose: 'server',
                    code: failure.code,
                    detail: failure.detail,
                    scope: scopeOf(failure.scope),
                  },
                  { catalogue: init.failures, challenge, problemTypes }
                )
          );
        },
        trigger: async (bytes: Uint8Array) => {
          // * a stream its failure or its client ended, or whose end is held, writes nothing more
          if (opened.isEnded || ending !== undefined) {
            return [];
          }

          let data: string;

          try {
            const read = resultBodyOf(chosen, { bytes, isNotification: true });

            data = 'body' in read ? read.body : dataOfNative(init.notification, read.bytes);
          } catch (error) {
            end(
              problemOfCall(error, {
                chosen,
                credential: isChallenged,
                encoding,
                isHanded: true,
                variables,
              }) ?? problemOfOwn('closed', 'the connection closed')
            );

            return [];
          }

          await opened.notification(data);

          return [];
        },
        window,
      };
      await client.router.registerNotification(notification);
    }

    let result: Uint8Array;

    try {
      ({ payload: result } = await client.router.request(payload, {
        onSent: (handed) => {
          isHanded = handed;
        },
        options: {
          ...(credential === undefined ? {} : { credential }),
          signal: abort.signal,
          timeout,
        },
        procedure,
        ...(notification === undefined ? {} : { subscribes: notification }),
      }));
    } catch (reason) {
      // ! a router refuses as a programmer's error the call for a notification it holds no more:
      // registered right ahead of it, this one went with its connection
      const isDropped =
        notification !== undefined &&
        reason instanceof ProgrammerError &&
        !client.router.hasNotification(notification);
      const error = isDropped
        ? new DisconnectError('the connection closed before the answer')
        : reason;
      const problem = problemOfCall(error, {
        chosen,
        credential: isChallenged,
        encoding,
        isHanded,
        variables,
      });

      if (problem !== undefined) {
        if (stream === undefined) {
          answerProblem(exchange, { problem });
        } else {
          stream.failure(problem);
        }
      }

      settle();

      return (close(), undefined);
    }

    let written: { body: string } | { bytes: Uint8Array };
    let data = '';

    try {
      written = resultBodyOf(chosen, { bytes: result, isNotification: false });

      if (stream !== undefined) {
        data = 'body' in written ? written.body : dataOfNative(init.result, written.bytes);
      }
    } catch (error) {
      const problem =
        problemOfCall(error, {
          chosen,
          credential: isChallenged,
          encoding,
          isHanded: true,
          variables,
        }) ?? problemOfOwn('closed', 'the connection closed');

      if (stream === undefined) {
        answerProblem(exchange, { problem });
      } else {
        stream.failure(problem);
      }

      settle();

      return (close(), undefined);
    }

    // * a stream its client ended takes no result; the end held, after it
    if (stream !== undefined) {
      if (!stream.isEnded) {
        stream.result(data);
      }

      settle();

      return undefined;
    }

    const resultEncoding = encodingOf(init.result);

    answer(exchange, {
      body: 'body' in written ? ENCODER.encode(written.body) : written.bytes,
      fields: { 'content-type': RESULT_MEDIA_TYPES[resultEncoding] },
      status: 200,
    });

    return (close(), undefined);
  };

  /** A `json`, `text` or `raw` payload as an event's data (8.4), a `text` one read as spec 17.4 reads it. */
  const dataOfNative = (payload: HttpPayload | undefined, bytes: Uint8Array): string => {
    if (payload === 'text') {
      const text = decodedOf(() => {
        return PAYLOAD_CODECS.text.decode(bytes);
      });

      return JSON.stringify(text);
    }

    // * a proto one never comes here: it is written as the result's body is
    if (payload === 'json' || payload === 'raw') {
      return form.eventDataOf(payload, bytes);
    }

    return DECODER.decode(bytes);
  };

  // ── The gates ──────────────────────────────────────────────────────────────

  /** The routes of every method whose templates match `path`, and the methods they take, in order. */
  const routesOf = (
    path: IRawPath | undefined
  ): { matching: IServedRoute[]; methods: string[] } => {
    if (path === undefined) {
      return { matching: [], methods: [] };
    }

    const matching = served.filter(({ template }) => {
      return routeIndexOf([template], path) !== undefined;
    });
    const taken = new Set(
      matching.flatMap(({ method }) => {
        return method === 'GET' ? ['GET', 'HEAD'] : [method];
      })
    );

    return {
      matching,
      methods: METHOD_ORDER.filter((method) => {
        return taken.has(method);
      }),
    };
  };

  /** The route of `method` that answers `path` by 3.5's precedence, `HEAD` as its `GET`. */
  const chosenOf = (path: IRawPath, method: string): IServedRoute | undefined => {
    const asked = method === 'HEAD' ? 'GET' : method;
    const ofMethod = served.filter((candidate) => {
      return candidate.method === asked;
    });
    const index = routeIndexOf(
      ofMethod.map(({ template }) => {
        return template;
      }),
      path
    );

    return index === undefined ? undefined : ofMethod[index];
  };

  // ! what no gate foresaw: its exchange ends, never the gateway, and its words are reported once; a
  // response whose head is unsent is answered 500, any other destroyed, as is one whose 500 throws
  // too (transcoding 7.6)
  const answerUnforeseen = (exchange: IExchange, error: unknown): void => {
    report(error);

    try {
      if (!exchange.response.headersSent) {
        answerProblem(exchange, { problem: problemOfOwn('failed', '') });

        return;
      }
    } catch {
      // its host failed the 500 as it failed the rest
    }

    cut(exchange.response);
  };

  // judges an exchange the gateway takes, in its socket's turn, then serves it
  const judge = (
    { request, response }: IExchangeIn,
    { isDocument, matching, methods, path, target }: IRouted
  ): void => {
    const { localAddress, remoteAddress } = request.socket;

    // ! a socket its client reset reports its own end alone: nobody is left to answer, and its call
    // would pass an admission that refuses its address. A Unix socket reports neither end, and is
    // served
    if (remoteAddress === undefined && localAddress !== undefined) {
      return (cut(response), undefined);
    }

    const forwarded = linesOf(request, 'x-forwarded-for');
    const clientIp =
      remoteAddress === undefined
        ? undefined
        : clientAddressOf(remoteAddress, {
            forwarded: forwarded.length === 0 ? undefined : forwarded.join(', '),
            trustedProxies: proxies,
          });
    const exchange: IExchange = {
      address: clientIp ?? 'local',
      clientIp,
      isBodyRead: false,
      port: request.socket.remotePort,
      request,
      response,
    };
    writerOf(response);

    // * under way from here, before its body is read, until its response closed
    const end = (): void => {
      cut(response);
    };

    live.add(end);
    response.on('close', () => {
      live.delete(end);
    });

    // 1: what HTTP refuses of its own, unmarked: a field or a target it does not take, a # in its
    // target, a Transfer-Encoding 15.12 refuses, which Node hands on over HTTP/1.0 or under
    // `insecureHTTPParser`, or a Content-Length past 2⁶³ − 1, its refusal closing its connection
    // (RFC 9112 §6.1)
    const named =
      hasTakenFields(request.rawHeaders) &&
      isVisibleTarget(request.url) &&
      isTransferEncodingTaken(request) &&
      isContentLengthCounted(request) &&
      // over HTTP/2, a te other than trailers in lower case, its stream reset (RFC 9113 §8.2.2)
      isTeTaken(request)
        ? authorityNamedBy(request)
        : undefined;

    if (named === undefined || target === undefined) {
      refuseMalformed({ request, response });

      return;
    }

    // and last of those, an Expect other than 100-continue alone, 417
    if (isExpectationFailed(request)) {
      refuseExpectation({ request, response }, { clock: platform });

      return;
    }

    // 2: its host
    if (!isTakenHost(named.authority, hosts)) {
      refuse(exchange, {
        detail: 'a host it does not take',
        reason: HTTP_REFUSALS.HOST,
        status: 403,
      });

      return;
    }

    // 3: its path
    if (!isDocument && matching.length === 0) {
      refuse(exchange, {
        detail: 'a path no route matches',
        reason: HTTP_REFUSALS.PATH,
        status: 404,
      });

      return;
    }

    // 4: its origin
    const origin = joinedOf(request, 'origin');

    if (!isTakenOrigin(origin, { host: ownAuthorityOf(named.authority, hosts), origins })) {
      refuse(exchange, {
        detail: 'an origin neither its own nor listed',
        reason: HTTP_REFUSALS.ORIGIN,
        status: 403,
      });

      return;
    }

    if (isListedOrigin(origin, origins) && origin !== undefined) {
      response.setHeader('access-control-allow-origin', origin);
      response.setHeader('access-control-expose-headers', '*');
    }

    // 5: a request of no origin from another site, but a GET navigation no `object` or `embed`
    // makes, to what reads alone (web.dev's resource isolation policy)
    // * each read with its lines joined, so two lines are none of its tokens, as if absent
    const site = joinedOf(request, 'sec-fetch-site');

    if (origin === undefined && (site === 'same-site' || site === 'cross-site')) {
      const destination = joinedOf(request, 'sec-fetch-dest');
      const isNavigation =
        joinedOf(request, 'sec-fetch-mode') === 'navigate' &&
        request.method === 'GET' &&
        destination !== 'object' &&
        destination !== 'embed';
      const navigated = path === undefined || !isNavigation ? undefined : chosenOf(path, 'GET');

      if (!isNavigation || !(isDocument || navigated?.isNavigable === true)) {
        refuse(exchange, {
          detail: 'a request from a page of another site that shows no origin',
          reason: HTTP_REFUSALS.ORIGIN,
          status: 403,
        });

        return;
      }
    }

    // 6: a preflight from an origin `origins` names
    if (
      request.method === 'OPTIONS' &&
      headerOf(request, 'access-control-request-method') !== undefined &&
      isListedOrigin(origin, origins)
    ) {
      const { headers = {}, status } = preflightOf(request, { methods });

      answer(exchange, { fields: headers, status });

      return;
    }

    // 7: its method
    const method = request.method ?? 'GET';

    if (isDocument) {
      serveDocument(exchange, method);

      return;
    }

    const chosen = path === undefined ? undefined : chosenOf(path, method);

    if (chosen === undefined || path === undefined) {
      refuse(exchange, {
        detail: 'a method no route of its path takes',
        fields: { allow: methods.join(', ') },
        reason: HTTP_REFUSALS.METHOD,
        status: 405,
      });

      return;
    }

    serve(exchange, { chosen, path, query: target.query }).catch((error: unknown) => {
      answerUnforeseen(exchange, error);
    });
  };

  // * a throw of its host's within its own turn, a refusal's writeHead, say, ends its exchange and
  // never reaches Node's `request` emit
  const handle = (
    { request, response }: { request: IHTTPRequestLike; response: IHTTPResponseLike },
    { isMounted }: { isMounted: boolean }
  ): boolean => {
    const unforeseen = (error: unknown): void => {
      answerUnforeseen(
        {
          address: 'local',
          clientIp: undefined,
          isBodyRead: false,
          port: undefined,
          request,
          response,
        },
        error
      );
    };

    try {
      const target = requestTargetOf(request.url);
      const isDocument = documentBytes !== undefined && target?.path === DOCUMENT_PATH;
      const path = target === undefined ? undefined : rawPathOf(target.path);
      const { matching, methods } = isDocument
        ? { matching: [], methods: ['GET', 'HEAD'] }
        : routesOf(path);

      // a handler mounted on another server leaves it every path it serves none of, at once
      if (isMounted && !isDocument && matching.length === 0) {
        return false;
      }

      // * over HTTP/2, a stream whose answer is written before its body ended is reset behind it
      resetOn(response, { clock: platform });

      // ! over HTTP/1, in its socket's turn, none behind an answer that closes its connection, and
      // its socket read no further than its bound
      inTurn({ request, response }, () => {
        try {
          judge({ request, response }, { isDocument, matching, methods, path, target });
        } catch (error) {
          unforeseen(error);
        }
      });
    } catch (error) {
      unforeseen(error);
    }

    return true;
  };

  /** Serves the document (11.1): `GET` and `HEAD`, its tag, and a 304 to a request that holds it. */
  const serveDocument = (exchange: IExchange, method: string): void => {
    if (method !== 'GET' && method !== 'HEAD') {
      refuse(exchange, {
        detail: 'a method the document takes none of',
        fields: { allow: 'GET, HEAD' },
        reason: HTTP_REFUSALS.METHOD,
        status: 405,
      });

      return;
    }

    if (carriesContent(exchange.request)) {
      refuse(exchange, {
        detail: 'content to the document',
        reason: HTTP_REFUSALS.MALFORMED,
        status: 400,
      });

      return;
    }

    exchange.isBodyRead = true;

    const fields = { 'cache-control': 'no-cache', etag: etag ?? '' };

    if (matchesTag(exchange.request, etag ?? '')) {
      answer(exchange, { fields, isPlain: true, status: 304 });

      return;
    }

    answer(exchange, {
      body: documentBytes,
      fields: { ...fields, 'content-type': 'application/json' },
      isPlain: true,
      status: 200,
    });
  };

  // ── Its own listener ───────────────────────────────────────────────────────

  const listening = new Set<IHTTPServerLike>();
  const ownState: IReadyStateMethods = createReadyStateMethods(() => {
    return ownState;
  });
  const life = createTransportServerLife(ownState, {
    name: 'the gateway',
    secondStart: 'a gateway listens once',
  });

  const endLive = (): void => {
    for (const end of live) {
      end();
    }
  };

  // its stop's body, once a start it met ended
  const stopping = async (): Promise<void> => {
    // * what its listener took before the stop began
    endLive();

    await Promise.all(
      [...listening].map((instance) => {
        listening.delete(instance);

        return new Promise<void>((resolve) => {
          instance.close(() => {
            resolve();
          });
          instance.closeAllConnections?.();
        });
      })
    );
  };

  return {
    listener: (request, response) => {
      return handle({ request, response }, { isMounted: true });
    },

    off: (event, handler) => {
      emitter.off(event, handler);
    },

    on: (event, handler) => {
      emitter.on(event, handler);
    },

    start: async ({ address = LOCALHOST, port = 0 } = {}) => {
      // * judged in this order: its disposal, its address, then whether it listens, by its life
      if (life.isDisposed()) {
        throw new ProgrammerError('the gateway is disposed');
      }

      assertListeningAddress(address);

      // one listener on each address it binds: on localhost, one on each loopback
      const bind = (host: string, given: number): Promise<ITransportServerBound> => {
        const instance = createServer(
          (request, response) => {
            // * from its stop's call it takes nothing, on a connection open before it either
            if (ownState.isClosing() || ownState.isClosed()) {
              cut(response);

              return;
            }

            handle({ request, response }, { isMounted: false });
          },
          { address: host }
        );

        // * no 100 before the gateway judged a request's head (10.1, spec 15.12)
        routeExpectations(instance);

        let isBound = false;
        const release = (): void => {
          listening.delete(instance);
          instance.close();
          instance.closeAllConnections?.();
        };

        // its head and a TLS handshake within `headersTimeout`, a kept-alive socket and an HTTP/2
        // session idle no longer than `keepAliveTimeout` (spec 15.12)
        boundHeadOf(instance, { headersTimeout, keepAliveTimeout });
        boundKeptOf(instance, { headersTimeout, keepAliveTimeout, platform });
        const socketOf = boundHandshakeOf(instance, { headersTimeout, platform });
        answerBeforeClose(instance);
        instance.on('session', (session) => {
          boundSessionOf(session, { keepAliveTimeout, platform, socketOf });
        });
        listening.add(instance);

        return new Promise((resolve, reject) => {
          instance.on('error', (error) => {
            if (!isBound) {
              release();
              reject(error);
            }
          });
          instance.listen(given, host, () => {
            const bound = instance.address();

            isBound = true;
            resolve({
              close: release,
              port: typeof bound === 'object' && bound !== null ? bound.port : given,
            });
          });
        });
      };

      return life.start((signal) => {
        return listenOn(bind, { address, findOpenPort: false, port, signal });
      });
    },

    stop: () => {
      endLive();

      return life.stop(stopping);
    },

    [Symbol.asyncDispose]() {
      endLive();

      return life.dispose(stopping);
    },
  };
};
