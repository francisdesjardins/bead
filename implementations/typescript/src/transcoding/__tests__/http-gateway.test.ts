import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  Agent,
  createServer as createNodeServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
  request as httpRequest,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
} from 'node:http';
import {
  constants as http2Constants,
  createSecureServer,
  createServer as createHTTP2Server,
} from 'node:http2';
import { type AddressInfo, connect, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { UninterpretedOption_NamePartSchema } from '@bufbuild/protobuf/wkt';
import { expect, test } from '@playwright/test';
import { protoCodecOf } from '../../proto/codec';
import { EnvelopeKind, LIMIT_DEFAULTS, SERVER_FAILURES } from '../../envelope/constants';
import { bytesOf, readEnvelope, writeEnvelope } from '../../envelope/envelope';
import { HTTP_REFUSALS } from '../../http/server-fields';
import { httpPolicyOf } from '../../screening/http-policy';
import { createMemoryTransportServer } from '../../memory/memory-transport-server';
import { LINGER_MILLISECONDS } from '../../transport/server-bounds';
import type { IHTTPRequestLike, IHTTPResponseLike } from '../../transport/server-types';
import { testProcess, createTestClock } from '../../transport/__tests__/fixtures';
import type { IClock } from '../../runtime/clock';
import { CancelError, GenericError, ProgrammerError } from '../../transport/errors';
import { nextTask } from '../../runtime/later-task';
import { createHTTPGateway, type IHTTPGateway, routeExpectations } from '../http-gateway';
import type { IHttpRouteInit } from '../routes';
import { HTTP_ROUTES, OPENAPI_DOCUMENT } from './generated/bead_http';
import { TranscodingProcedures } from './generated/transcoding_bead';
import { EdgesSchema, TickSchema } from './generated/transcoding_pb';
import { NeedsSchema } from './generated/transcoding-required_pb';
import {
  type HTTP2TestServer,
  answeredOn,
  connectHTTP2,
  closedAfter,
  closingAnswerOf,
  continuedOn,
  expectIdleEnd,
  MOST_TAKEN,
  rawAnswerOf,
  rawSocketOn,
  routedHeadOf,
  routeOfTheApplication,
  settled,
  statusesOf,
  takenUntilStalled,
  expectingListenerOf,
} from '../../http/__tests__/http-transport-server-fixtures';
import type { TestTcpSocket } from '../../net/__tests__/loopbacks-fixtures';
import { drawnNonEphemeral, holdIPv6Listen, isFreeOn } from '../../net/__tests__/addresses';
import { createFakeHTTPServer } from '../../http/__tests__/fake-http-server';
import { NO_HOST_FORMS } from '../../screening/__tests__/no-host-forms';
import {
  bodyOctetsOf,
  idleEndsOverHTTP2,
  PREFACE_AND_SETTINGS,
  rawResetOverHTTP2,
  rawSessionOverHTTP2,
  streamEndOf,
} from '../../http/__tests__/raw-http2';
import { createSlowRelay } from '../../http/__tests__/slow-relay';
import { TLS_FIXTURE } from '../../net/__tests__/tls-fixture';
import {
  GOOD_CREDENTIAL,
  type ITranscodingFixture,
  SESSION,
  startTranscoding,
} from './transcoding-service';

// interfaces

/** A request the test sends: its method, its target, its fields, its body's text, and its abort. */
interface ISent {
  body?: string | Uint8Array;
  headers?: Record<string, string | string[]>;
  method?: string;
  path: string;
  signal?: AbortSignal;
}

/** A response as the test reads it. */
interface IAnswered {
  body: string;
  headers: IncomingHttpHeaders;
  status: number;
}

/** A refusal or a failure of the gateway's own, as a request meets it: its status, mark and words. */
interface IOwnCase {
  body?: string;
  /** Its request's line, then its fields; a `host` of the gateway's own where it names none. */
  lines: readonly string[];
  /** Its `bead-refusal`; none for a failure of its own, unmarked. */
  reason?: string;
  status: number;
  words: string;
}

// constants

/** The origin of another site the gateways here name. */
const ORIGIN = 'https://app.example';

/** The problem of a call that presented no credential to a procedure that needs a session. */
const NO_CREDENTIAL =
  '{"code":32,"scope":"protocol","status":401,"title":"SESSION_REQUIRED","type":"tag:francisdesjardins.ca,2026:bead/SESSION_REQUIRED"}';

test('answers a refused HEAD subscription with an empty problem response and frees its place', async () => {
  await using memory = createMemoryTransportServer();
  await memory.start();
  await using gateway = createHTTPGateway({
    createServer: createNodeServer,
    heartbeat: Infinity,
    maximumExchanges: 1,
    maximumConnectionsPerAddress: 1,
    routes: HTTP_ROUTES,
    transport: memory,
  });
  const reported = reportedBy(gateway);
  let requests = 0;
  memory.on('message', ({ data }, connectionHandle) => {
    const envelope = readEnvelope(bytesOf(data), {
      failures: SERVER_FAILURES,
      maximumEnvelopeBytes: LIMIT_DEFAULTS.maximumEnvelopeBytes,
    });
    if (envelope?.kind === EnvelopeKind.REQUEST) {
      requests += 1;
      void memory.send(
        {
          data: writeEnvelope({
            failure: SERVER_FAILURES.sessionRequired,
            header: { callId: envelope.header.callId, kind: EnvelopeKind.FAILURE },
            kind: EnvelopeKind.FAILURE,
          }),
        },
        connectionHandle
      );
    }
  });
  const { port } = await gateway.start({ address: '127.0.0.1' });
  for (const method of ['HEAD', 'HEAD', 'GET']) {
    const answered = await send(port, {
      method,
      path: '/v1/watch',
      headers: { accept: 'text/event-stream' },
    });
    expect(answered.status).toBe(401);
    expect(answered.headers['content-type']).toBe('application/problem+json');
    expect(answered.headers['bead-refusal']).toBeUndefined();
    expect(answered.headers['content-length']).toBe(String(Buffer.byteLength(NO_CREDENTIAL)));
    expect(answered.body).toBe(method === 'HEAD' ? '' : NO_CREDENTIAL);
  }
  expect(requests).toBe(3);
  expect(reported).toEqual([]);
  await until(() => {
    return memory.clients.length === 0;
  });
});

// the requests pipelined behind a call in one write: past one read of Node's, so that its socket's
// read stops and resumes
const PIPELINED = 6_000;

// where a raw request over HTTP/2 goes: a route of the gateway's, and the body it reads
const ECHO_OVER_HTTP2 = Object.freeze({
  contentType: 'application/json',
  path: '/api/Transcoding/echo',
});

// helpers

/** Sends `sent` to the gateway on `port`, and reads its whole response; its `signal` drops its socket. */
const send = (port: number, sent: ISent): Promise<IAnswered> => {
  const { body, headers = {}, method = 'POST', path, signal } = sent;

  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        host: '127.0.0.1',
        method,
        path,
        port,
        ...(signal === undefined ? {} : { signal }),
      },
      (incoming) => {
        const chunks: Buffer[] = [];

        incoming.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        incoming.on('end', () => {
          resolve({
            body: Buffer.concat(chunks).toString('utf8'),
            headers: incoming.headers,
            status: incoming.statusCode ?? 0,
          });
        });
      }
    );

    outgoing.on('error', reject);
    outgoing.end(body);
  });
};

/** A request's octets as a socket of the test's own writes them: its lines, its length, its body. */
const octetsOf = (port: number, { body = '', lines }: Pick<IOwnCase, 'body' | 'lines'>): string => {
  const [line = '', ...fields] = lines;
  const named = fields.some((field) => {
    return field.toLowerCase().startsWith('host:');
  });
  const isChunked = fields.some((field) => {
    return field.toLowerCase().startsWith('transfer-encoding:');
  });

  return [
    line,
    ...(named ? [] : [`host: 127.0.0.1:${String(port)}`]),
    ...fields,
    ...(body === '' || isChunked ? [] : [`content-length: ${String(Buffer.byteLength(body))}`]),
    'connection: close',
    '',
    body,
  ].join('\r\n');
};

/**
 * Opens a socket of the test's own to the gateway on `port` and writes `octets` on it, a string as
 * its UTF-8.
 */
const opened = (port: number, octets: string | Uint8Array): Socket => {
  const socket = connect(port, '127.0.0.1');

  socket.on('error', () => {});
  socket.write(octets);

  return socket;
};

/**
 * Writes `octets` on a socket of its own, and reads the response whole, to the socket's close; past
 * `within` milliseconds, where given, it drops the socket and gives what came, nothing among it.
 */
const exchanged = (
  port: number,
  octets: string,
  { within }: { within?: number } = {}
): Promise<IAnswered> => {
  const socket = opened(port, octets);
  const chunks: Buffer[] = [];
  const patience =
    within === undefined
      ? undefined
      : setTimeout(() => {
          socket.destroy();
        }, within);

  socket.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });

  return new Promise((resolve) => {
    socket.on('close', () => {
      clearTimeout(patience);

      const text = Buffer.concat(chunks).toString('utf8');
      const end = text.indexOf('\r\n\r\n');
      const [statusLine = '', ...fields] = text.slice(0, end).split('\r\n');
      const headers: IncomingHttpHeaders = {};

      for (const field of fields) {
        const colon = field.indexOf(':');

        headers[field.slice(0, colon).trim().toLowerCase()] = field.slice(colon + 1).trim();
      }

      resolve({
        body: text.slice(end + 4),
        headers,
        status: Number(statusLine.split(' ')[1]),
      });
    });
  });
};

/** Reads `socket` until what came holds `end`, and gives what came; fails as it closes before. */
const readUntil = (socket: TestTcpSocket, end: string): Promise<string> => {
  const chunks: Buffer[] = [];

  return new Promise((resolve, reject) => {
    const onClose = (): void => {
      reject(
        new Error(`the socket ended before ${end}: ${Buffer.concat(chunks).toString('utf8')}`)
      );
    };
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);

      const text = Buffer.concat(chunks).toString('utf8');

      if (text.includes(end)) {
        socket.off('data', onData);
        socket.off('close', onClose);
        resolve(text);
      }
    };

    socket.on('data', onData);
    socket.on('close', onClose);
  });
};

/** Writes `octets` on a socket of its own, and counts every byte that came back to its close. */
const receivedOn = (port: number, octets: string): Promise<number> => {
  const socket = opened(port, octets);
  let count = 0;

  socket.on('data', (chunk: Buffer) => {
    count += chunk.length;
  });

  return new Promise((resolve) => {
    socket.on('close', () => {
      resolve(count);
    });
  });
};

/** What a case's response parts from it: its status, its mark, and its problem's words exactly. */
const partsOf = (answered: IAnswered, expected: IOwnCase): string[] => {
  const { detail } = JSON.parse(answered.body || '{}') as { detail?: string };
  const parts = [
    ...(answered.status === expected.status ? [] : [`status ${String(answered.status)}`]),
    ...(answered.headers['bead-refusal'] === expected.reason
      ? []
      : [`bead-refusal ${String(answered.headers['bead-refusal'])}`]),
    ...(detail === expected.words ? [] : [`detail ${String(detail)}`]),
  ];

  return parts.map((part) => {
    return `${expected.words}: ${part}`;
  });
};

/** The messages of every error `gateway` reports, as it reports them. */
const reportedBy = (gateway: IHTTPGateway): string[] => {
  const reported: string[] = [];

  gateway.on('error', (error) => {
    reported.push(error.message);
  });

  return reported;
};

/** Waits, on the real clock, for `condition`; throws past `within` milliseconds. */
const until = async (condition: () => boolean, within = 2_000): Promise<void> => {
  const deadline = performance.now() + within;

  while (!condition()) {
    if (performance.now() > deadline) {
      throw new Error('the condition never held');
    }

    await sleep(5);
  }
};

/** What `octets`, written at once on a socket of the test's own to `port`, brought back by its close. */
const closedTextOn = async (port: number, octets: string | Uint8Array): Promise<string> => {
  const { read, socket } = await rawSocketOn(port);

  try {
    socket.write(typeof octets === 'string' ? Buffer.from(octets, 'latin1') : octets);
    await expect
      .poll(
        () => {
          return read.isClosed;
        },
        { timeout: 10_000 }
      )
      .toBe(true);

    return read.text;
  } finally {
    socket.destroy();
  }
};

/**
 * The head of an echo to the gateway on `port` from `authority`, its `Expect` lines in their order,
 * declaring `length` bytes of body, its connection closed where `isClosing` says so.
 */
const echoHeadOf = (
  port: number,
  {
    authority = `127.0.0.1:${String(port)}`,
    expects,
    isClosing = false,
    length = 2,
  }: { authority?: string; expects: readonly string[]; isClosing?: boolean; length?: number }
): string => {
  return [
    'POST /api/Transcoding/echo HTTP/1.1',
    `host: ${authority}`,
    'content-type: application/json',
    ...expects.map((value) => {
      return `expect: ${value}`;
    }),
    `content-length: ${String(length)}`,
    ...(isClosing ? ['connection: close'] : []),
    '',
    '',
  ].join('\r\n');
};

/** The status of a book's `GET` on `stream` of a raw session, its session ended by no GOAWAY. */
const bookOn = async (
  raw: Awaited<ReturnType<typeof rawSessionOverHTTP2>>,
  stream: number
): Promise<number | undefined> => {
  raw.request(stream, { method: 'GET', path: '/v1/books/2' });
  await raw.until((frames) => {
    return streamEndOf(frames, stream).isWhole;
  }, 10_000);
  expect(
    raw.frames.filter(({ type }) => {
      return type === 'GOAWAY';
    })
  ).toEqual([]);

  return streamEndOf(raw.frames, stream).status;
};

/** A gateway under TLS, HTTP/2 and HTTP/1.1 on one port, over the transcoding service. */
const startSecureTranscoding = (
  options: {
    document?: string;
    headersTimeout?: number;
    hosts?: readonly string[];
    maximumBodyBytes?: number;
    minimumSendBytesPerSecond?: number;
    sendGracePeriod?: number;
  } = {}
): Promise<ITranscodingFixture> => {
  return startTranscoding({
    createServer: (listener) => {
      return createSecureServer({ ...TLS_FIXTURE, allowHTTP1: true }, (request, response) => {
        listener(request, response);
      });
    },
    ...options,
  });
};

/** The status a gateway under TLS on `port` answers a book's `GET` over HTTP/2 of `headers` with. */
const bookOverHTTP2 = async (
  port: number,
  headers: Record<string, string> = {}
): Promise<number | undefined> => {
  const session = connectHTTP2(`https://127.0.0.1:${String(port)}`, { ca: TLS_FIXTURE.cert });

  session.on('error', () => {});

  try {
    return await new Promise((resolve) => {
      const stream = session.request({ ':method': 'GET', ':path': '/v1/books/2', ...headers });
      let status: number | undefined;

      stream.once('response', (response) => {
        status = response[':status'];
      });
      stream.on('data', () => {});
      stream.on('error', () => {});
      stream.once('close', () => {
        resolve(status);
      });
      stream.end();
    });
  } finally {
    session.close();
  }
};

/** The route table, raw's route told its result is an Edges: what it echoes read as one. */
const rawAsEdges = (): readonly IHttpRouteInit[] => {
  return HTTP_ROUTES.map((init) => {
    return init.procedure === TranscodingProcedures.raw
      ? {
          ...init,
          procedure: { ...init.procedure, result: TranscodingProcedures.echoEdges.result },
          result: EdgesSchema,
        }
      : init;
  });
};

/**
 * Reads a request's body before the gateway takes it, as the server it is mounted on may, by its
 * `x-reader`, then hands it on: `end` in its `end`, `later` past it, `peek` behind two bytes read,
 * `unshift` behind a chunk read and put back; any other, untouched.
 */
const readBefore = (request: IncomingMessage, hand: () => void): void => {
  const reader = request.headers['x-reader'];

  if (reader === 'end' || reader === 'later') {
    request.resume();
    request.on('end', () => {
      if (reader === 'end') {
        hand();
      } else {
        setTimeout(hand, 20);
      }
    });

    return;
  }

  if (reader === 'peek' || reader === 'unshift') {
    request.once('readable', () => {
      const chunk: unknown = reader === 'peek' ? request.read(2) : request.read();

      if (reader === 'unshift' && chunk instanceof Buffer) {
        request.unshift(chunk);
      }
      hand();
    });

    return;
  }

  hand();
};

/** A gateway mounted on a server of Node's that reads each request's body first, by `readBefore`. */
const mountedBehindReader = (): ReturnType<typeof startTranscoding> => {
  return startTranscoding({
    bodyGracePeriod: 100,
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        readBefore(request, () => {
          listener(request, response);
        });
      });
    },
    maximumExchangesPerAddress: 1,
  });
};

/** A request to echo's route, its framing's fields and its body as they go, by `x-reader`. */
const echoOctets = (
  port: number,
  { body, fields }: { body: string; fields: readonly string[] }
): string => {
  return [
    'POST /api/Transcoding/echo HTTP/1.1',
    `host: 127.0.0.1:${String(port)}`,
    'content-type: application/json',
    ...fields,
    '',
    body,
  ].join('\r\n');
};

// tests

// transcoding 2.3
test('serves a mounted route without a remote endpoint', async () => {
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        const handed: IHTTPRequestLike = {
          headers: request.headers,
          httpVersion: request.httpVersion,
          httpVersionMajor: request.httpVersionMajor,
          method: 'GET',
          rawHeaders: request.rawHeaders,
          socket: {},
          url: request.url,
          destroy: request.destroy.bind(request),
          on: request.on.bind(request),
        };
        listener(handed, response);
      });
    },
  });
  const peers: { address: string; port: number }[] = [];
  const reported = reportedBy(fixture.gateway);
  fixture.memory.on('connection', () => {
    for (const peer of fixture.memory.clients) {
      peers.push({ address: peer.address, port: peer.port });
    }
  });

  expect(await send(fixture.port, { method: 'GET', path: '/v1/books/2' })).toMatchObject({
    body: '{"name":"2","title":"A tale"}',
    headers: { 'content-type': 'application/json' },
    status: 200,
  });
  expect(peers).toEqual([{ address: 'local', port: 0 }]);
  await until(() => {
    return fixture.memory.clients.length === 0;
  });
  expect(reported).toEqual([]);
});

test("hands each exchange's client address and socket port to its transport after its proxy policy", async () => {
  for (const { address, trustedProxies, unnamedProxies } of [
    { address: '127.0.0.1', trustedProxies: [], unnamedProxies: 0 },
    { address: '203.0.113.9', trustedProxies: ['127.0.0.1'], unnamedProxies: 0 },
    { address: '203.0.113.9', trustedProxies: [], unnamedProxies: 1 },
  ]) {
    await using fixture = await startTranscoding({
      createServer: (listener) => {
        return createNodeServer((request, response) => {
          const handed = Object.create(request, {
            socket: { value: { remoteAddress: '127.0.0.1', remotePort: 43210 } },
          }) as IHTTPRequestLike;

          listener(handed, response);
        });
      },
      trustedProxies,
      unnamedProxies,
    });
    const peers: { address: string; port: number }[] = [];

    fixture.memory.on('connection', () => {
      for (const peer of fixture.memory.clients) {
        peers.push({ address: peer.address, port: peer.port });
      }
    });

    // * a forwarded port never replaces the exchange's socket port.
    expect(
      await send(fixture.port, {
        headers: { 'x-forwarded-for': '203.0.113.9:54321' },
        method: 'GET',
        path: '/v1/books/2',
      })
    ).toMatchObject({ body: '{"name":"2","title":"A tale"}', status: 200 });
    expect(peers).toEqual([{ address, port: 43210 }]);
    await until(() => {
      return fixture.memory.clients.length === 0;
    });
  }
});

test('draws one Bead connection per exchange, and closes it as its response ends', async () => {
  await using fixture = await startTranscoding();
  const opened: string[] = [];
  const closed: string[] = [];

  fixture.server.transport.on('connection', (...[, connectionHandle]) => {
    opened.push(connectionHandle);
  });
  fixture.server.transport.on('close', (_wasClean, connectionHandle) => {
    closed.push(connectionHandle);
  });

  const [one, other] = await Promise.all([
    send(fixture.port, { body: '{"anInt32":1}', path: '/api/Transcoding/echo' }),
    send(fixture.port, { body: '{"anInt32":2}', path: '/api/Transcoding/echo' }),
  ]);

  expect([one.body, other.body].toSorted()).toEqual(['{"anInt32":1}', '{"anInt32":2}']);
  await until(() => {
    return closed.length === 2;
  });
  expect(opened.length).toBe(2);
  expect(new Set(opened).size).toBe(2);
  expect(closed.toSorted()).toEqual(opened.toSorted());

  for (const handle of opened) {
    // * each the in-memory transport's, drawn for the caller's address
    expect(handle).toMatch(/^type=MEMORY;ip=127\.0\.0\.1;/u);
  }

  // a refusal of its own, or a body its reading refuses, draws none
  expect(
    (await send(fixture.port, { body: '{"nope":1}', path: '/api/Transcoding/echo' })).status
  ).toBe(400);
  expect((await send(fixture.port, { method: 'GET', path: '/nope' })).status).toBe(404);
  expect(opened.length).toBe(2);
});

test("gives each exchange's client the router limits it is given", async () => {
  await using limited = await startTranscoding({ limits: { maximumPayloadBytes: 16 } });
  await using unlimited = await startTranscoding();
  const past = `{"aString":"${'a'.repeat(40)}"}`;

  // a request within its client's bound goes
  expect(
    await send(limited.port, { body: '{"aString":"a"}', path: '/api/Transcoding/echo' })
  ).toMatchObject({ body: '{"aString":"a"}', status: 200 });

  // * one past it refused by its exchange's own client before it goes, each exchange alike
  for (let count = 1; count <= 2; count += 1) {
    const refused = await send(limited.port, { body: past, path: '/api/Transcoding/echo' });

    expect(refused.status).toBe(413);
    expect(JSON.parse(refused.body)).toMatchObject({
      code: 34,
      detail: 'a payload is 16 bytes at most, not 42',
      title: 'PAYLOAD_TOO_LARGE',
    });
  }

  // a gateway given none holds by the defaults
  expect(await send(unlimited.port, { body: past, path: '/api/Transcoding/echo' })).toMatchObject({
    body: past,
    status: 200,
  });
});

test('presents the Authorization field ELSEWHERE, or as a JWT under bearer-jwt', async () => {
  await using elsewhere = await startTranscoding();
  const whoAmI = { body: '{}', path: '/api/Transcoding/whoAmI' };

  expect(
    await send(elsewhere.port, { ...whoAmI, headers: { authorization: ` ${GOOD_CREDENTIAL} ` } })
  ).toMatchObject({ body: `{"session":"${SESSION}"}`, status: 200 });
  expect(await send(elsewhere.port, whoAmI)).toMatchObject({
    headers: { 'www-authenticate': 'Bearer' },
    status: 401,
  });
  expect(
    await send(elsewhere.port, { ...whoAmI, headers: { authorization: 'Bearer bad' } })
  ).toMatchObject({ headers: { 'www-authenticate': 'Bearer error="invalid_token"' }, status: 401 });

  await using jwt = await startTranscoding({ authorization: 'bearer-jwt' });
  const reported = reportedBy(jwt.gateway);
  // the server is given no JWT verifier: the scheme the gateway chose is its own misconfiguration
  const presented = await send(jwt.port, { ...whoAmI, headers: { authorization: 'bearer a.b.c' } });

  expect(presented.status).toBe(500);
  expect(JSON.parse(presented.body)).toMatchObject({ code: 36, title: 'CREDENTIAL_UNSUPPORTED' });
  expect(reported).toHaveLength(1);
  expect(reported[0]).toMatch(/^the server takes none of the scheme this gateway presents: /u);
  // another auth-scheme presents none, as an empty field does
  expect(
    await send(jwt.port, { ...whoAmI, headers: { authorization: 'Basic YTpi' } })
  ).toMatchObject({
    body: '{"code":32,"detail":"the call runs in no session","scope":"protocol","status":401,"title":"SESSION_REQUIRED","type":"tag:francisdesjardins.ca,2026:bead/SESSION_REQUIRED"}',
    headers: { 'www-authenticate': 'Bearer' },
    status: 401,
  });
  // a token its request's block holds, 1,004 bytes, and one past it
  expect(
    (await send(jwt.port, { ...whoAmI, headers: { authorization: `Bearer ${'a'.repeat(1_004)}` } }))
      .status
  ).toBe(500);
  expect(
    (await send(jwt.port, { ...whoAmI, headers: { authorization: `Bearer ${'a'.repeat(1_005)}` } }))
      .status
  ).toBe(431);
});

// transcoding 2.4.2; transcoding 10.1.9; RFC 9110 §11.4: `Bearer`, `1*SP`, then its credentials,
// `token68` or not its server's to judge; RFC 6750 §3.1
test('refuses 400 Bearer followed by neither a space nor its end under bearer-jwt, before its body, with invalid_request', async () => {
  await using jwt = await startTranscoding({ authorization: 'bearer-jwt' });
  await using elsewhere = await startTranscoding();
  await using realm = await startTranscoding({
    authorization: 'bearer-jwt',
    challenge: 'Bearer realm="bead"',
  });
  const whoAmI = { body: '{}', path: '/api/Transcoding/whoAmI' };
  const words = "Bearer followed by neither a space nor the field's end";

  for (const authorization of ['Bearer\ta.b.c', 'Bearer/abc', 'Bearer,abc']) {
    const answered = await send(jwt.port, { ...whoAmI, headers: { authorization } });

    expect(answered, authorization).toMatchObject({
      headers: {
        'bead-refusal': 'malformed',
        'www-authenticate': 'Bearer error="invalid_request"',
      },
      status: 400,
    });
    expect(JSON.parse(answered.body), authorization).toMatchObject({ detail: words });
  }

  // * before its body: one byte of the 100,000 it declares, answered at once
  const own = `127.0.0.1:${String(jwt.port)}`;
  const early = await exchanged(
    jwt.port,
    `POST /api/Transcoding/echo HTTP/1.1\r\nhost: ${own}\r\ncontent-type: application/json\r\n` +
      'authorization: Bearer\ta.b.c\r\ncontent-length: 100000\r\n\r\n{',
    { within: 1_000 }
  );

  expect(early).toMatchObject({
    headers: { 'bead-refusal': 'malformed', 'www-authenticate': 'Bearer error="invalid_request"' },
    status: 400,
  });

  // two authorization fields, with its challenge under bearer-jwt alone
  const twice = { ...whoAmI, headers: { authorization: ['Bearer good', 'Bearer good'] } };
  const twiceJwt = await send(jwt.port, twice);
  const twiceElsewhere = await send(elsewhere.port, twice);

  expect(twiceJwt).toMatchObject({
    headers: {
      'bead-refusal': 'malformed',
      'www-authenticate': 'Bearer error="invalid_request"',
    },
    status: 400,
  });
  expect(twiceElsewhere).toMatchObject({ headers: { 'bead-refusal': 'malformed' }, status: 400 });
  expect(twiceElsewhere.headers['www-authenticate']).toBeUndefined();

  // its challenge's parameters, then its error
  expect(
    await send(realm.port, { ...whoAmI, headers: { authorization: 'Bearer\ta.b.c' } })
  ).toMatchObject({
    headers: { 'www-authenticate': 'Bearer realm="bead", error="invalid_request"' },
    status: 400,
  });

  // a tab after its spaces, and two spaces, present the token, which a server with no JWT verifier
  // refuses
  for (const authorization of ['Bearer \ta.b.c', 'Bearer  a.b.c']) {
    const presented = await send(jwt.port, { ...whoAmI, headers: { authorization } });

    expect(presented.status, authorization).toBe(500);
    expect(JSON.parse(presented.body), authorization).toMatchObject({
      code: 36,
      title: 'CREDENTIAL_UNSUPPORTED',
    });
  }
});

// transcoding 2.4.2; RFC 9110 §11.1: an auth-scheme is its field's first token; RFC 6750 §3.1
test('presents no credential under bearer-jwt for another auth-scheme or Bearer alone, so a procedure that needs none runs', async () => {
  await using jwt = await startTranscoding({ authorization: 'bearer-jwt' });

  for (const authorization of [
    'Basic YTpi',
    'Basic\tYTpi',
    'Bearerabc',
    'Bearer.abc',
    '=abc',
    'Bearer',
    'Bearer   ',
  ]) {
    expect(
      await send(jwt.port, {
        body: '{"anInt32":1}',
        headers: { authorization },
        path: '/api/Transcoding/echo',
      }),
      authorization
    ).toMatchObject({ body: '{"anInt32":1}', status: 200 });
    expect(
      await send(jwt.port, {
        body: '{}',
        headers: { authorization },
        path: '/api/Transcoding/whoAmI',
      }),
      authorization
    ).toMatchObject({
      body: '{"code":32,"detail":"the call runs in no session","scope":"protocol","status":401,"title":"SESSION_REQUIRED","type":"tag:francisdesjardins.ca,2026:bead/SESSION_REQUIRED"}',
      headers: { 'www-authenticate': 'Bearer' },
      status: 401,
    });
  }
});

// transcoding 7.6.8; RFC 6750 §3.1
test('tells invalid_token only to a credential of the auth-scheme its challenge names', async () => {
  await using elsewhere = await startTranscoding();
  await using realm = await startTranscoding({ challenge: 'Bearer realm="bead"' });
  const whoAmI = { body: '{}', path: '/api/Transcoding/whoAmI' };

  for (const [fixture, authorization, challenge] of [
    [elsewhere, 'Bearer bad', 'Bearer error="invalid_token"'],
    [elsewhere, 'bearer bad', 'Bearer error="invalid_token"'],
    [elsewhere, 'Basic YTpi', 'Bearer'],
    [elsewhere, 'Bearerabc', 'Bearer'],
    [realm, 'Basic YTpi', 'Bearer realm="bead"'],
    [realm, 'Bearer bad', 'Bearer realm="bead", error="invalid_token"'],
  ] as const) {
    expect(
      await send(fixture.port, { ...whoAmI, headers: { authorization } }),
      authorization
    ).toMatchObject({ headers: { 'www-authenticate': challenge }, status: 401 });
  }
});

test('refuses a request with no Origin from a page of another site, and a navigation to an unmarked get rule', async () => {
  await using fixture = await startTranscoding({ origins: [ORIGIN] });
  const navigation = { 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' };
  const subresource = { 'sec-fetch-mode': 'no-cors', 'sec-fetch-site': 'cross-site' };

  // a navigation to what reads alone: the document, and a GET on a method marked NO_SIDE_EFFECTS
  expect(
    (await send(fixture.port, { headers: navigation, method: 'GET', path: '/openapi.json' })).status
  ).toBe(200);
  expect(
    (
      await send(fixture.port, {
        headers: navigation,
        method: 'GET',
        path: '/v1/books/2',
      })
    ).status
  ).toBe(200);

  for (const [headers, path] of [
    [subresource, '/v1/books/2'],
    [navigation, '/v1/shelves/s/books'],
    [{ ...navigation, 'sec-fetch-site': 'same-site' }, '/v1/shelves/s/books'],
    [{ ...navigation, 'sec-fetch-site': 'same-site' }, '/v1/operations'],
  ] as const) {
    const refused = await send(fixture.port, { headers, method: 'GET', path });

    expect(refused.status, path).toBe(403);
    expect(refused.headers['bead-refusal']).toBe('origin-refused');
  }

  // its own origin's, and one from no browser, taken; an origin shown is judged by its own gate
  expect(
    (
      await send(fixture.port, {
        headers: { ...subresource, 'sec-fetch-site': 'same-origin' },
        method: 'GET',
        path: '/v1/shelves/s/books',
      })
    ).status
  ).toBe(200);
  expect((await send(fixture.port, { method: 'GET', path: '/v1/shelves/s/books' })).status).toBe(
    200
  );
  expect(
    (
      await send(fixture.port, {
        headers: { ...subresource, origin: ORIGIN },
        method: 'GET',
        path: '/v1/shelves/s/books',
      })
    ).status
  ).toBe(200);
});

test('refuses a HEAD navigation, and one an object or an embed makes, from another site, to a route and to the document', async () => {
  await using fixture = await startTranscoding({ origins: [ORIGIN] });
  const navigation = { 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' };

  for (const path of ['/v1/books/2', '/openapi.json']) {
    for (const [method, destination] of [
      ['HEAD', 'document'],
      ['GET', 'object'],
      ['GET', 'embed'],
    ] as const) {
      const refused = await send(fixture.port, {
        headers: { ...navigation, 'sec-fetch-dest': destination },
        method,
        path,
      });

      expect(refused.status, `${method} ${path}, ${destination}`).toBe(403);
      expect(refused.headers['bead-refusal']).toBe('origin-refused');
    }

    // * a GET navigation any other destination makes, a frame's among them, is taken
    for (const destination of ['document', 'iframe']) {
      const taken = await send(fixture.port, {
        headers: { ...navigation, 'sec-fetch-dest': destination },
        method: 'GET',
        path,
      });

      expect(taken.status, `GET ${path}, ${destination}`).toBe(200);
    }
  }
});

test('answers a call whose peer closes before its result with 502 and releases its place', async () => {
  await using memory = createMemoryTransportServer();
  await memory.start();
  await using gateway = createHTTPGateway({
    createServer: createNodeServer,
    maximumExchanges: 1,
    routes: HTTP_ROUTES,
    transport: memory,
  });
  const reported = reportedBy(gateway);
  let requests = 0;

  memory.on('message', ({ data }, connectionHandle) => {
    const envelope = readEnvelope(bytesOf(data), {
      failures: SERVER_FAILURES,
      maximumEnvelopeBytes: LIMIT_DEFAULTS.maximumEnvelopeBytes,
    });

    if (envelope?.kind === EnvelopeKind.REQUEST) {
      requests += 1;
      void memory.close(connectionHandle);
    }
  });
  const { port } = await gateway.start({ address: '127.0.0.1' });

  for (let index = 0; index < 2; index += 1) {
    const answered = await send(port, { body: '{}', path: '/api/Transcoding/echo' });

    expect(answered).toMatchObject({
      body: '{"detail":"the connection closed","status":502,"title":"Bad Gateway","type":"about:blank"}',
      headers: { 'content-type': 'application/problem+json' },
      status: 502,
    });
    expect(answered.headers['bead-refusal']).toBeUndefined();
    await until(() => {
      return memory.clients.length === 0;
    });
  }
  expect(requests).toBe(2);
  expect(reported).toHaveLength(2);
});

test('fails as closed a stream whose connection closes between its registration and its call', async () => {
  await using memory = createMemoryTransportServer();
  await memory.start();
  await using gateway = createHTTPGateway({
    createServer: createNodeServer,
    heartbeat: Infinity,
    routes: HTTP_ROUTES,
    transport: memory,
  });
  const reported = reportedBy(gateway);
  let turns = 0;

  // ! no event tells the turn between the two: each stream's connection closes a microtask later than
  // the one before, from the turn that draws it to well past its call
  memory.on('connection', (_client, connectionHandle) => {
    const closeAfter = (left: number): void => {
      if (left === 0) {
        void memory.close(connectionHandle);
      } else {
        queueMicrotask(() => {
          closeAfter(left - 1);
        });
      }
    };

    closeAfter(turns);
  });
  const { port } = await gateway.start({ address: '127.0.0.1' });
  const statuses: number[] = [];

  for (turns = 0; turns < 24; turns += 1) {
    const { status } = await send(port, {
      headers: { accept: 'text/event-stream' },
      method: 'GET',
      path: '/v1/watch',
    });

    statuses.push(status);
  }

  // refused as it connects, 503, then closed, 502, and no programmer's error between
  expect(statuses).toEqual(
    statuses.map((_status, turn) => {
      return turn < statuses.indexOf(502) ? 503 : 502;
    })
  );
  expect(statuses).toContain(502);
  expect(
    reported.filter((message) => {
      return message.includes('is not the notification');
    })
  ).toEqual([]);
});

test('answers a failed stream request as a problem before writing any event', async () => {
  await using fixture = await startTranscoding({
    maximumConnections: 1,
    routes: HTTP_ROUTES.map((init) => {
      return init.procedure === TranscodingProcedures.watch
        ? {
            ...init,
            procedure: {
              ...init.procedure,
              procedure: { ...init.procedure.procedure, procedureId: 99 },
            },
          }
        : init;
    }),
  });
  const reported = reportedBy(fixture.gateway);
  const drawn: string[] = [];
  const closed: string[] = [];

  fixture.memory.on('connection', (...[, handle]) => {
    drawn.push(handle);
  });
  fixture.memory.on('close', (_wasClean, handle) => {
    closed.push(handle);
  });

  for (let count = 1; count <= 2; count += 1) {
    const answered = await send(fixture.port, {
      body: '{}',
      headers: { accept: 'text/event-stream' },
      path: '/api/Transcoding/watch',
    });

    expect(answered).toMatchObject({
      body: '{"code":19,"detail":"no procedure 99 in service 1","scope":"protocol","status":501,"title":"PROCEDURE_UNKNOWN","type":"tag:francisdesjardins.ca,2026:bead/PROCEDURE_UNKNOWN"}',
      status: 501,
    });
    expect(answered.headers['content-type']).toBe('application/problem+json');
    expect(answered.headers['bead-refusal']).toBeUndefined();
    await until(() => {
      return closed.length === count;
    });
    expect(drawn).toHaveLength(count);
    expect(closed.toSorted()).toEqual(drawn.toSorted());
    expect(reported).toHaveLength(count);
  }
});

test("answers a stream's request that carries Last-Event-ID with 204 and no call", async () => {
  await using fixture = await startTranscoding();
  let connections = 0;

  fixture.server.transport.on('connection', () => {
    connections += 1;
  });

  const answered = await send(fixture.port, {
    body: '{"from":2}',
    headers: { accept: 'text/event-stream', 'last-event-id': '3' },
    path: '/api/Transcoding/ticks',
  });

  expect(answered).toMatchObject({ body: '', status: 204 });
  expect(answered.headers['content-type']).toBeUndefined();
  expect(connections).toBe(0);

  // a call to the same procedure, not asking for a stream, is a call
  expect(
    await send(fixture.port, {
      body: '{"from":2}',
      headers: { 'last-event-id': '3' },
      path: '/api/Transcoding/ticks',
    })
  ).toMatchObject({ body: '{"ticks":2}', status: 200 });
});

test('answers a HEAD that asks a stream at its head, frees its place and answers its socket on', async () => {
  await using fixture = await startTranscoding({ maximumConnectionsPerAddress: 1 });
  const drawn: string[] = [];
  const closed: string[] = [];

  fixture.memory.on('connection', (...[, handle]) => {
    drawn.push(handle);
  });
  fixture.memory.on('close', (_wasClean, handle) => {
    closed.push(handle);
  });

  const host = `host: 127.0.0.1:${String(fixture.port)}`;
  const asked = (method: string): string => {
    return [`${method} /v1/watch HTTP/1.1`, host, 'accept: text/event-stream', '', ''].join('\r\n');
  };
  // * one socket, kept alive: every byte it takes, in order
  const socket = opened(fixture.port, asked('HEAD'));
  const chunks: Buffer[] = [];
  const received = (): string => {
    return Buffer.concat(chunks).toString('latin1');
  };

  socket.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  await until(() => {
    return received().includes('\r\n\r\n');
  });

  const head = received().slice(0, received().indexOf('\r\n\r\n')).toLowerCase();

  expect(head).toMatch(/^http\/1\.1 200 /u);
  expect(head).toContain('content-type: text/event-stream');
  expect(head).toContain('cache-control: no-store');
  expect(head).not.toContain('content-length');

  // its call made on a connection of its own, closed as its response ended: its subscription with it
  await until(() => {
    return closed.length === 1;
  });
  expect(closed).toEqual(drawn);

  // its place freed: the same socket's next request, the GET of its stream, opens it, nothing between
  socket.write(asked('GET'));
  await until(() => {
    return received().includes('data: {}\n\n');
  });
  socket.destroy();

  const next = received().slice(received().indexOf('\r\n\r\n') + 4);

  expect(next).toMatch(/^HTTP\/1\.1 200 /u);
  expect(next).toContain('event: result\nid: 1\ndata: {}\n\n');
  expect(drawn).toHaveLength(2);
});

test("answers a preflight with the methods its URL's routes take", async () => {
  await using fixture = await startTranscoding({ origins: [ORIGIN] });
  const preflight = (path: string): Promise<IAnswered> => {
    return send(fixture.port, {
      headers: {
        'access-control-request-headers': 'content-type',
        'access-control-request-method': 'PATCH',
        origin: ORIGIN,
      },
      method: 'OPTIONS',
      path,
    });
  };

  expect(await preflight('/v1/shelves/1/books/2')).toMatchObject({
    headers: {
      'access-control-allow-headers': 'authorization, content-type, *',
      'access-control-allow-methods': 'GET, HEAD, PATCH',
      'access-control-allow-origin': ORIGIN,
      'access-control-max-age': '7200',
    },
    status: 204,
  });
  expect((await preflight('/v1/shelves/1/books/2:archive')).headers).toMatchObject({
    'access-control-allow-methods': 'POST',
  });
  expect((await preflight('/api/Transcoding/echo')).headers).toMatchObject({
    'access-control-allow-methods': 'POST',
  });
  expect((await preflight('/api/Transcoding/getOperation')).headers).toMatchObject({
    'access-control-allow-methods': 'GET, HEAD, POST',
  });
  expect((await preflight('/openapi.json')).headers).toMatchObject({
    'access-control-allow-methods': 'GET, HEAD',
  });

  // from an origin it does not name, refused before any preflight
  expect(
    (
      await send(fixture.port, {
        headers: { 'access-control-request-method': 'POST', origin: 'https://other.example' },
        method: 'OPTIONS',
        path: '/api/Transcoding/echo',
      })
    ).status
  ).toBe(403);
});

test('cancels the call of a request aborted', async () => {
  await using fixture = await startTranscoding();
  const abort = new AbortController();
  const hanging = send(fixture.port, {
    body: '{}',
    path: '/api/Transcoding/hang',
    signal: abort.signal,
  });

  hanging.catch(() => {});
  await until(() => {
    return fixture.counts.hanging === 1;
  });
  abort.abort();
  await until(() => {
    return fixture.counts.cancelled === 1;
  });

  // and a call past its timeout ends cancelled too, answered 504
  await using timed = await startTranscoding({ timeout: 50 });
  const answered = await send(timed.port, { body: '{}', path: '/api/Transcoding/hang' });

  expect(answered.status).toBe(504);
  await until(() => {
    return timed.counts.cancelled === 1;
  });
});

test("answers a command to an exchange's connection SERVICE_UNKNOWN", async () => {
  await using fixture = await startTranscoding();

  expect(await send(fixture.port, { body: '{}', path: '/api/Transcoding/ask' })).toMatchObject({
    body: '{"code":18}',
    status: 200,
  });
  expect(fixture.refused).toEqual(['no service 1']);
});

test('serves the document beadc wrote, byte for byte', async () => {
  await using fixture = await startTranscoding();
  const etag = `"${createHash('sha256').update(OPENAPI_DOCUMENT).digest('hex')}"`;
  const served = await send(fixture.port, { method: 'GET', path: '/openapi.json' });

  expect(served).toMatchObject({
    body: OPENAPI_DOCUMENT,
    headers: { 'cache-control': 'no-cache', 'content-type': 'application/json', etag },
    status: 200,
  });
  expect(
    (
      await send(fixture.port, {
        headers: { 'if-none-match': served.headers.etag ?? '' },
        method: 'GET',
        path: '/openapi.json',
      })
    ).status
  ).toBe(304);
  expect((await send(fixture.port, { body: '{}', path: '/openapi.json' })).headers).toMatchObject({
    allow: 'GET, HEAD',
  });
});

test("holds each caller's calls and streams to bounds of their own", async () => {
  await using fixture = await startTranscoding({
    maximumConnectionsPerAddress: 1,
    maximumExchangesPerAddress: 1,
  });
  const watch = {
    body: '{}',
    lines: [
      'POST /api/Transcoding/watch HTTP/1.1',
      'content-type: application/json',
      'accept: text/event-stream',
    ],
  };

  // * a stream holds one of its address's streams, and none of its calls
  const stream = opened(fixture.port, octetsOf(fixture.port, watch));

  await readUntil(stream, 'data: {}\n\n');

  const second = await exchanged(fixture.port, octetsOf(fixture.port, watch));
  const call = await send(fixture.port, { body: '{}', path: '/api/Transcoding/echo' });

  expect([second.status, call.status]).toEqual([503, 200]);
  expect(second.headers).toMatchObject({ 'bead-refusal': 'busy', 'retry-after': '1' });

  // a call that hangs holds its address's one call, and a stream still opens beside none
  const abort = new AbortController();
  const hanging = send(fixture.port, {
    body: '{}',
    path: '/api/Transcoding/hang',
    signal: abort.signal,
  });

  hanging.catch(() => {});
  await until(() => {
    return fixture.counts.hanging === 1;
  });

  const busy = await send(fixture.port, { body: '{}', path: '/api/Transcoding/echo' });

  expect(busy).toMatchObject({
    headers: { 'bead-refusal': 'busy', 'retry-after': '1' },
    status: 503,
  });
  abort.abort();
  stream.destroy();
  await until(() => {
    return fixture.counts.cancelled === 1;
  });

  // both freed as their exchanges end, which no event of this side tells: asked again until one is
  // taken, as the C# side asks, never decided by a delay
  const deadline = performance.now() + 2_000;
  let freed = 503;

  while (freed !== 200 && performance.now() < deadline) {
    freed = (await send(fixture.port, { body: '{}', path: '/api/Transcoding/echo' })).status;
  }

  expect(freed).toBe(200);
});

test('answers a result the stock library refuses 502, reported, none of its words in the problem', async () => {
  // * the bytes its server echoes, `x`, a varint cut short
  await using fixture = await startTranscoding({ routes: rawAsEdges() });
  const reported = reportedBy(fixture.gateway);
  const answered = await send(fixture.port, {
    body: 'x',
    headers: { 'content-type': 'application/octet-stream' },
    path: '/api/Transcoding/raw',
  });

  expect(answered).toMatchObject({
    body: '{"code":50,"scope":"protocol","status":502,"title":"PAYLOAD_UNDECODABLE","type":"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE"}',
    status: 502,
  });
  expect(reported).toHaveLength(1);
  expect(answered.body).not.toContain(reported[0]);

  // and one whose records its codec refuses first (spec 17.9.5): `at`, a message, as a varint
  const recorded = await send(fixture.port, {
    body: '\u0008\u0000',
    headers: { 'content-type': 'application/octet-stream' },
    path: '/api/Transcoding/raw',
  });

  expect(recorded).toMatchObject({ body: answered.body, status: 502 });
  expect(reported).toHaveLength(2);
});

test('answers 503 DESTINATION_UNREACHABLE when its connection cannot be drawn, reported, none of its words in the problem', async () => {
  await using fixture = await startTranscoding();
  const reported = reportedBy(fixture.gateway);

  await fixture.memory.stop();

  const answered = await send(fixture.port, { body: '{}', path: '/api/Transcoding/echo' });

  expect(answered).toMatchObject({
    body: '{"code":17,"scope":"protocol","status":503,"title":"DESTINATION_UNREACHABLE","type":"tag:francisdesjardins.ca,2026:bead/DESTINATION_UNREACHABLE"}',
    headers: { 'retry-after': '1' },
    status: 503,
  });
  expect(reported).toHaveLength(1);
  expect(reported[0]).toMatch(/, not open$/u);
});

// transcoding 7.6.26
test('refuses 500 a body read before it by the server it is mounted on, reported, its call never made', async () => {
  await using fixture = await mountedBehindReader();
  const reported = reportedBy(fixture.gateway);
  const words = 'a body read before the gateway took its request';
  const parted: string[] = [];
  let calls = 0;

  fixture.memory.on('connection', () => {
    calls += 1;
  });

  for (const reader of ['end', 'later', 'peek', 'unshift']) {
    for (const [framing, fields, body] of [
      ['JSON, content-length', ['content-length: 13'], '{"anInt32":1}'],
      ['JSON, chunked', ['transfer-encoding: chunked'], 'd\r\n{"anInt32":1}\r\n0\r\n\r\n'],
      ['chunked, empty', ['transfer-encoding: chunked'], '0\r\n\r\n'],
    ] as const) {
      // * a peek or a chunk put back of an empty body got nothing, which Node shows as untouched
      if (framing === 'chunked, empty' && (reader === 'peek' || reader === 'unshift')) {
        continue;
      }

      const cell = `${reader}, ${framing}`;
      const before = { calls, reported: reported.length };
      const answered = await exchanged(
        fixture.port,
        echoOctets(fixture.port, { body, fields: [...fields, `x-reader: ${reader}`] }),
        { within: 1_000 }
      );
      const made = calls - before.calls;
      const told = reported.slice(before.reported);
      // * its place released: the address's one call answers
      const next = await send(fixture.port, { body: '{}', path: '/api/Transcoding/echo' });

      parted.push(
        ...[
          answered.status === 500 ? '' : `status ${String(answered.status)}`,
          answered.headers['bead-refusal'] === undefined
            ? ''
            : `bead-refusal ${String(answered.headers['bead-refusal'])}`,
          answered.body === '{"status":500,"title":"Internal Server Error","type":"about:blank"}'
            ? ''
            : `body ${answered.body}`,
          answered.headers.connection === 'close'
            ? ''
            : `connection ${String(answered.headers.connection)}`,
          JSON.stringify(told) === JSON.stringify([words])
            ? ''
            : `reported ${JSON.stringify(told)}`,
          made === 0 ? '' : `${String(made)} call(s)`,
          next.status === 200 ? '' : `next ${String(next.status)}`,
        ]
          .filter((part) => {
            return part !== '';
          })
          .map((part) => {
            return `${cell}: ${part}`;
          })
      );
    }
  }

  expect(parted).toEqual([]);
});

// transcoding 7.6.26
test('refuses 500 over HTTP/2 a body read before it, reported, with no connection field, its session serving the next', async () => {
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      return createHTTP2Server((request, response) => {
        readBefore(request as unknown as IncomingMessage, () => {
          listener(request, response);
        });
      });
    },
  });
  const reported = reportedBy(fixture.gateway);
  const session = connectHTTP2(`http://127.0.0.1:${String(fixture.port)}`);

  session.on('error', () => {});

  const answerOf = async (fields: Record<string, string>) => {
    const stream = session.request({
      ':method': 'POST',
      ':path': '/api/Transcoding/echo',
      'content-type': 'application/json',
      ...fields,
    });

    stream.end('{"anInt32":1}');

    const [headers] = (await once(stream, 'response')) as [
      IncomingHttpHeaders & { ':status'?: number },
    ];
    const chunks = (await stream.toArray()) as Buffer[];

    return { body: Buffer.concat(chunks).toString('utf8'), headers };
  };

  try {
    const refused = await answerOf({ 'x-reader': 'end' });

    expect(refused.headers[':status']).toBe(500);
    expect(refused.headers.connection).toBeUndefined();
    expect(refused.body).toBe(
      '{"status":500,"title":"Internal Server Error","type":"about:blank"}'
    );
    expect(reported).toEqual(['a body read before the gateway took its request']);
    expect((await answerOf({})).headers[':status']).toBe(200);
  } finally {
    session.close();
  }
});

// transcoding 10.1.10
test('reads a body that came empty as empty, whatever read it before', async () => {
  await using fixture = await mountedBehindReader();
  const reported = reportedBy(fixture.gateway);
  const parted: string[] = [];

  for (const [framing, fields, body, readers] of [
    ['content-length: 0', ['content-length: 0'], '', ['end', 'later', 'peek', 'unshift']],
    ['chunked, empty', ['transfer-encoding: chunked'], '0\r\n\r\n', ['peek', 'unshift']],
  ] as const) {
    const untouched = await exchanged(
      fixture.port,
      echoOctets(fixture.port, { body, fields: [...fields, 'connection: close'] })
    );

    expect(untouched).toMatchObject({
      headers: { 'content-type': 'application/problem+json' },
      status: 400,
    });

    for (const reader of readers) {
      const answered = await exchanged(
        fixture.port,
        echoOctets(fixture.port, {
          body,
          fields: [...fields, 'connection: close', `x-reader: ${reader}`],
        }),
        { within: 1_000 }
      );
      const seen = [answered.status, answered.headers['bead-refusal'], answered.body];

      if (JSON.stringify(seen) !== JSON.stringify([untouched.status, undefined, untouched.body])) {
        parted.push(`${reader}, ${framing}: ${JSON.stringify(seen)}`);
      }
    }
  }

  expect(parted).toEqual([]);
  expect(reported).toEqual([]);
});

// transcoding 7.6.27
test('answers what no gate foresaw 500, reported, none of its words in the problem', async () => {
  // * a clock that breaks as a body is read, past every gate
  const broken: IClock = {
    clearInterval: (timer) => {
      clearInterval(timer as Parameters<typeof clearInterval>[0]);
    },
    clearTimeout: (timer) => {
      clearTimeout(timer as Parameters<typeof clearTimeout>[0]);
    },
    Date,
    performance: {
      now: () => {
        throw new Error('the clock broke');
      },
    },
    setInterval,
    setTimeout,
  };
  await using fixture = await startTranscoding({ clock: broken });
  const reported = reportedBy(fixture.gateway);
  const answered = await send(fixture.port, { body: '{}', path: '/api/Transcoding/echo' });

  expect(answered).toMatchObject({
    body: '{"status":500,"title":"Internal Server Error","type":"about:blank"}',
    status: 500,
  });
  expect(reported).toEqual(['the clock broke']);
});

// transcoding 7.6
test('ends an exchange whose host throws as its head is written, reported, and answers the next', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  testProcess.on('unhandledRejection', onUnhandled);

  try {
    // its host fails a refusal's head once, its 500 then answered, or each time, its response then
    // destroyed; or each time after a call that failed, the 500 of what no gate foresaw destroyed
    for (const [failing, times, isCall] of [
      ['setHeader', 1, false],
      ['writeHead', 1, false],
      ['writeHead', Infinity, false],
      ['writeHead', Infinity, true],
    ] as const) {
      let fails = times;
      let isFirst = true;
      // a clock that breaks once, as the call's body is read, past every gate
      let breaks = isCall ? 1 : 0;
      const clock: IClock = {
        clearInterval: (timer) => {
          clearInterval(timer as Parameters<typeof clearInterval>[0]);
        },
        clearTimeout: (timer) => {
          clearTimeout(timer as Parameters<typeof clearTimeout>[0]);
        },
        Date,
        performance: {
          now: () => {
            if (breaks > 0) {
              breaks -= 1;
              throw new Error('the clock broke');
            }

            return performance.now();
          },
        },
        setInterval,
        setTimeout,
      };
      await using fixture = await startTranscoding({
        clock,
        origins: [ORIGIN],
        createServer: (listener) => {
          return createNodeServer((request, response) => {
            // * the first exchange's host throws as its head is written
            if (isFirst) {
              isFirst = false;

              const writeHead = response.writeHead.bind(response);
              const setHeader = response.setHeader.bind(response);
              const fail = (named: string): void => {
                if (failing === named && fails > 0) {
                  fails -= 1;
                  throw new Error('the host would not write its head');
                }
              };

              response.writeHead = ((statusCode: number, headers?: OutgoingHttpHeaders) => {
                fail('writeHead');

                return writeHead(statusCode, headers);
              }) as typeof response.writeHead;
              response.setHeader = (name, value) => {
                fail('setHeader');

                return setHeader(name, value);
              };
            }

            listener(request, response);
          });
        },
      });
      const reported = reportedBy(fixture.gateway);
      // a listed origin's GET to a path that takes POST alone: its fields set, then refused 405
      const refused = {
        headers: { origin: ORIGIN },
        method: 'GET',
        path: '/api/Transcoding/echo',
      };
      const first = isCall ? { body: '{}', path: '/api/Transcoding/echo' } : refused;
      const arm = `${failing} failing ${String(times)} times${isCall ? ' after a call' : ''}`;

      if (times === 1) {
        expect(await send(fixture.port, first)).toMatchObject({
          body: '{"status":500,"title":"Internal Server Error","type":"about:blank"}',
          status: 500,
        });
      } else {
        await expect(send(fixture.port, first)).rejects.toThrow();
      }

      expect(reported, arm).toEqual([
        isCall ? 'the clock broke' : 'the host would not write its head',
      ]);
      expect(await send(fixture.port, refused)).toMatchObject({ status: 405 });
      expect(reported, arm).toHaveLength(1);
    }

    await sleep(50);

    expect(unhandled).toEqual([]);
  } finally {
    testProcess.off('unhandledRejection', onUnhandled);
  }
});

test("answers a route's variable that names no field 500, reported, none of its words in the problem", async () => {
  // * getBook's route told its path is /v1/{nope}, which no field of its request names: a
  // programmer's error its binding meets, past every gate, before any connection is drawn
  await using fixture = await startTranscoding({
    routes: HTTP_ROUTES.map((init) => {
      return init.procedure === TranscodingProcedures.getBook
        ? { ...init, routes: [{ method: 'GET', template: '/v1/{nope}' }] }
        : init;
    }),
  });
  const reported = reportedBy(fixture.gateway);
  let connections = 0;

  fixture.server.transport.on('connection', () => {
    connections += 1;
  });

  const answered = await send(fixture.port, { method: 'GET', path: '/v1/x' });

  expect(answered).toMatchObject({
    body: '{"status":500,"title":"Internal Server Error","type":"about:blank"}',
    status: 500,
  });
  expect(connections).toBe(0);
  expect(reported).toHaveLength(1);
  expect(reported[0]).toContain('nope');
});

test('answers 500 a connection its server failed to draw but by refusing it, reported, with no detail', async () => {
  // * a transport whose accept throws what no refusal of a connect is; C#'s, a concrete class,
  // takes no stand-in, and refuses an exchange's port past 65535, which no socket of Node's shows
  await using gateway = createHTTPGateway({
    createServer: (listener) => {
      return createNodeServer(listener);
    },
    routes: HTTP_ROUTES,
    transport: {
      accept: () => {
        return Promise.reject(new ProgrammerError('the transport broke'));
      },
    },
  });
  const reported = reportedBy(gateway);
  const { port } = await gateway.start();
  const answered = await send(port, { body: '{}', path: '/api/Transcoding/echo' });

  expect(answered).toMatchObject({
    body: '{"status":500,"title":"Internal Server Error","type":"about:blank"}',
    status: 500,
  });
  expect(reported).toEqual(['the transport broke']);
});

test('answers 500 without detail when its call timer fails', async () => {
  const clock = createTestClock();
  let attempts = 0;
  await using fixture = await startTranscoding({
    clock: {
      ...clock,
      setTimeout: (callback, delay) => {
        if (delay === 54_321) {
          attempts += 1;
          throw new Error('the call timer broke');
        }

        return clock.setTimeout(callback, delay);
      },
    },
    timeout: 54_321,
  });
  const reported = reportedBy(fixture.gateway);
  const answered = await send(fixture.port, { method: 'GET', path: '/v1/books/2' });

  expect(answered.status).toBe(500);
  expect(answered.body).toBe('{"status":500,"title":"Internal Server Error","type":"about:blank"}');
  expect(answered.headers['bead-refusal']).toBeUndefined();
  expect(attempts).toBe(1);
  expect(reported).toEqual(['the call timer broke']);
  await until(() => {
    return fixture.memory.clients.length === 0;
  });
});

test('abandons a held connection when its response closes', async () => {
  const accepting = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  let endResponse: (() => void) | undefined;
  let hasHeaders: (() => boolean) | undefined;
  let ends = 0;
  await using gateway = createHTTPGateway({
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        const end = response.end.bind(response);

        endResponse = () => {
          response.destroy();
        };
        hasHeaders = () => {
          return response.headersSent;
        };
        response.end = () => {
          ends += 1;
          return end();
        };
        response.on('close', () => {
          closed.resolve();
        });
        listener(request, response);
      });
    },
    routes: HTTP_ROUTES,
    transport: {
      accept: async (_peer, options) => {
        signal = options?.signal;
        accepting.resolve();
        await released.promise;
        completed.resolve();
        throw new CancelError('the response ended before its connection opened');
      },
    },
  });
  const reported = reportedBy(gateway);
  const { port } = await gateway.start();
  const received = receivedOn(port, octetsOf(port, { lines: ['GET /v1/books/2 HTTP/1.1'] }));

  try {
    await accepting.promise;
    expect(signal?.aborted).toBe(false);
    endResponse?.();
    await closed.promise;
    await new Promise(setImmediate);

    expect(signal?.aborted).toBe(true);
    expect(hasHeaders?.()).toBe(false);
    expect(ends).toBe(0);
    expect(reported).toEqual([]);
  } finally {
    released.resolve();
  }
  await completed.promise;
  await new Promise(setImmediate);
  expect(await received).toBe(0);
  expect(hasHeaders?.()).toBe(false);
  expect(ends).toBe(0);
  expect(reported).toEqual([]);
});

test('reports each failure it answers a call with 500 or above, and none below', async () => {
  // * a route of a procedure its server does not offer, 501; a call past its timeout, 504, on a
  // clock that moves only as the test moves it, so no call races its deadline
  const clock = createTestClock();
  await using fixture = await startTranscoding({
    clock,
    routes: HTTP_ROUTES.map((init) => {
      return init.procedure === TranscodingProcedures.raw
        ? {
            ...init,
            procedure: {
              ...init.procedure,
              procedure: { ...init.procedure.procedure, procedureId: 99 },
            },
          }
        : { ...init, failureStatuses: { 1: 503 } };
    }),
    timeout: 50,
  });
  const reported = reportedBy(fixture.gateway);
  const unknown = await send(fixture.port, {
    body: 'x',
    headers: { 'content-type': 'application/octet-stream' },
    path: '/api/Transcoding/raw',
  });

  expect(unknown.status).toBe(501);
  expect(reported).toHaveLength(1);

  // its resolver holds it: its timeout passes as the clock moves
  const hanging = send(fixture.port, { body: '{}', path: '/api/Transcoding/hang' });

  await until(() => {
    return fixture.counts.hanging === 1;
  });
  await clock.tickAsync(50);

  const hung = await hanging;

  expect(hung.status).toBe(504);
  expect(reported).toHaveLength(2);

  // an application failure, 503 as its definitions have it, and no session one, 401: reported none
  const failed = await send(fixture.port, {
    body: '{"detail":"no"}',
    path: '/api/Transcoding/fail',
  });
  const unknownSession = await send(fixture.port, { body: '{}', path: '/api/Transcoding/whoAmI' });

  expect([failed.status, unknownSession.status]).toEqual([503, 401]);

  // * reports come in order: the next failure reported is the third, none of the two before it
  await send(fixture.port, {
    body: 'x',
    headers: { 'content-type': 'application/octet-stream' },
    path: '/api/Transcoding/raw',
  });
  expect(reported).toHaveLength(3);
});

test('answers 502 a text result that is no UTF-8, reported, none of its words in the problem', async () => {
  // * raw's route told its result is a text: the bytes its server echoes, FF, no UTF-8
  await using fixture = await startTranscoding({
    routes: HTTP_ROUTES.map((init) => {
      return init.procedure === TranscodingProcedures.raw
        ? {
            ...init,
            procedure: { ...init.procedure, result: TranscodingProcedures.text.result },
            result: 'text' as const,
          }
        : init;
    }),
  });
  const reported = reportedBy(fixture.gateway);
  const answered = await send(fixture.port, {
    body: Uint8Array.of(0xff),
    headers: { 'content-type': 'application/octet-stream' },
    path: '/api/Transcoding/raw',
  });

  expect(answered).toMatchObject({
    body: '{"code":50,"scope":"protocol","status":502,"title":"PAYLOAD_UNDECODABLE","type":"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE"}',
    status: 502,
  });
  expect(reported).toHaveLength(1);
});

// transcoding 10.2
test('words each refusal of its gates exactly, none of them what its request carried', async () => {
  const json = 'content-type: application/json';
  const book = '{"aString":"0123456789"}';
  const cases: Record<'jwt' | 'plain' | 'small', IOwnCase[]> = {
    jwt: [
      {
        lines: ['POST /api/Transcoding/whoAmI HTTP/1.1', json, 'authorization: Bearer\ta.b.c'],
        body: '{}',
        reason: 'malformed',
        status: 400,
        words: "Bearer followed by neither a space nor the field's end",
      },
      {
        lines: [
          'POST /api/Transcoding/whoAmI HTTP/1.1',
          json,
          `authorization: Bearer ${'a'.repeat(1_005)}`,
        ],
        body: '{}',
        status: 431,
        words: 'a token past 1004 bytes',
      },
    ],
    plain: [
      {
        lines: ['GET /v1/books/2 HTTP/1.1', 'host: evil.example'],
        reason: 'host-refused',
        status: 403,
        words: 'a host it does not take',
      },
      {
        lines: ['GET /nope HTTP/1.1'],
        reason: 'path-unknown',
        status: 404,
        words: 'a path no route matches',
      },
      {
        lines: ['GET /v1/books/2 HTTP/1.1', 'origin: https://other.example'],
        reason: 'origin-refused',
        status: 403,
        words: 'an origin neither its own nor listed',
      },
      {
        lines: [
          'GET /v1/books/2 HTTP/1.1',
          'sec-fetch-site: cross-site',
          'sec-fetch-mode: no-cors',
        ],
        reason: 'origin-refused',
        status: 403,
        words: 'a request from a page of another site that shows no origin',
      },
      {
        lines: ['PUT /v1/shelves/1/books/2 HTTP/1.1', json],
        body: '{}',
        reason: 'method-refused',
        status: 405,
        words: 'a method no route of its path takes',
      },
      {
        lines: ['POST /openapi.json HTTP/1.1', json],
        body: '{}',
        reason: 'method-refused',
        status: 405,
        words: 'a method the document takes none of',
      },
      {
        lines: ['GET /openapi.json HTTP/1.1', json],
        body: '{}',
        reason: 'malformed',
        status: 400,
        words: 'content to the document',
      },
      {
        lines: ['POST /api/Transcoding/echo HTTP/1.1', 'content-type: text/plain'],
        body: '{}',
        reason: 'type-refused',
        status: 415,
        words: "this route's body is application/json, unencoded",
      },
      {
        lines: ['GET /v1/books/2 HTTP/1.1', json],
        body: '{}',
        reason: 'malformed',
        status: 400,
        words: 'content to a route that takes none',
      },
      {
        lines: [
          'POST /api/Transcoding/whoAmI HTTP/1.1',
          json,
          'authorization: Bearer good',
          'authorization: Bearer good',
        ],
        body: '{}',
        reason: 'malformed',
        status: 400,
        words: 'two authorization fields',
      },
      ...[
        [json, json],
        ['content-type: application/json; boundary=x'],
        ['content-type: application/json; charset'],
      ].map((fields) => {
        return {
          lines: ['POST /api/Transcoding/echo HTTP/1.1', ...fields],
          body: '{}',
          reason: 'type-refused',
          status: 415,
          words: "this route's body is application/json, unencoded",
        };
      }),
      {
        lines: ['POST /api/Transcoding/echo HTTP/1.1', 'content-type: text/plain'],
        reason: 'type-refused',
        status: 415,
        words: "this route's body is application/json, unencoded",
      },
      {
        lines: [
          'POST /api/Transcoding/echo HTTP/1.1',
          json,
          'sec-fetch-site: cross-site',
          'sec-fetch-mode: navigate',
        ],
        body: '{}',
        reason: 'origin-refused',
        status: 403,
        words: 'a request from a page of another site that shows no origin',
      },
    ],
    small: [
      {
        lines: ['POST /api/Transcoding/echo HTTP/1.1', json],
        body: book,
        reason: 'too-large',
        status: 413,
        words: 'a body declared past maximumBodyBytes 16',
      },
      {
        lines: ['POST /api/Transcoding/echo HTTP/1.1', json, 'transfer-encoding: chunked'],
        body: `18\r\n${book}\r\n0\r\n\r\n`,
        reason: 'too-large',
        status: 413,
        words: 'a body past maximumBodyBytes 16',
      },
    ],
  };
  await using plain = await startTranscoding();
  await using jwt = await startTranscoding({ authorization: 'bearer-jwt' });
  await using small = await startTranscoding({ maximumBodyBytes: 16 });
  const parted: string[] = [];

  for (const [fixture, each] of [
    [plain, cases.plain],
    [jwt, cases.jwt],
    [small, cases.small],
  ] as const) {
    for (const expected of each) {
      parted.push(
        ...partsOf(await exchanged(fixture.port, octetsOf(fixture.port, expected)), expected)
      );
    }
  }

  expect(parted).toEqual([]);
});

// transcoding 7.7.6
// transcoding 10.2
test('words each refusal of its bounds exactly', async () => {
  const echo: Pick<IOwnCase, 'body' | 'lines'> = {
    body: '{}',
    lines: ['POST /api/Transcoding/echo HTTP/1.1', 'content-type: application/json'],
  };
  const hang = {
    ...echo,
    lines: ['POST /api/Transcoding/hang HTTP/1.1', 'content-type: application/json'],
  };
  const watch = {
    ...echo,
    lines: [
      'POST /api/Transcoding/watch HTTP/1.1',
      'content-type: application/json',
      'accept: text/event-stream',
    ],
  };
  const parted: string[] = [];
  const meet = async (
    fixture: Awaited<ReturnType<typeof startTranscoding>>,
    expected: IOwnCase
  ): Promise<void> => {
    parted.push(
      ...partsOf(await exchanged(fixture.port, octetsOf(fixture.port, expected)), expected)
    );
  };

  // * a call that hangs holds its bound; a second is refused past it, every caller's or its address's
  for (const [options, words] of [
    [{ maximumExchanges: 1 }, 'the calls under way hold maximumExchanges'],
    [{ maximumExchangesPerAddress: 1 }, 'the calls of its address hold maximumExchangesPerAddress'],
  ] as const) {
    await using fixture = await startTranscoding(options);
    const held = opened(fixture.port, octetsOf(fixture.port, hang));

    await until(() => {
      return fixture.counts.hanging === 1;
    });
    await meet(fixture, { ...echo, reason: 'busy', status: 503, words });
    held.destroy();
  }

  // a stream that stays holds its own, apart from the calls
  for (const [options, words] of [
    [{ maximumConnections: 1 }, 'the streams under way hold maximumConnections'],
    [
      { maximumConnectionsPerAddress: 1 },
      'the streams of its address hold maximumConnectionsPerAddress',
    ],
  ] as const) {
    await using fixture = await startTranscoding(options);
    const held = opened(fixture.port, octetsOf(fixture.port, watch));

    await new Promise((resolve) => {
      held.once('data', resolve);
    });
    await meet(fixture, { ...watch, reason: 'busy', status: 503, words });
    held.destroy();
  }

  await using budget = await startTranscoding({ bodyBytesBudget: 4 });
  await using slow = await startTranscoding({ bodyGracePeriod: 100 });
  await using timed = await startTranscoding({ timeout: 50 });

  await meet(budget, {
    body: '{"anInt32":1}',
    lines: echo.lines,
    reason: 'busy',
    status: 503,
    words: 'the bodies under way hold bodyBytesBudget',
  });
  await meet(slow, {
    lines: [...echo.lines, 'content-length: 10'],
    reason: 'too-slow',
    status: 408,
    words: 'a body slower than minimumBodyBytesPerSecond',
  });
  await meet(timed, { ...hang, status: 504, words: 'no answer within 50 ms' });

  expect(parted).toEqual([]);
});

test('refuses an authorization but elsewhere or bearer-jwt, and a bound that is no whole number above 0', async () => {
  await using transport = createMemoryTransportServer();

  expect(() => {
    return createHTTPGateway({
      authorization: 'basic' as 'elsewhere',
      routes: HTTP_ROUTES,
      transport,
    });
  }).toThrow(new ProgrammerError("a gateway's authorization is elsewhere or bearer-jwt"));

  for (const name of [
    'bodyBytesBudget',
    'maximumBodyBytes',
    'maximumConnections',
    'maximumConnectionsPerAddress',
    'maximumExchanges',
    'maximumExchangesPerAddress',
    'maximumUnsentBytes',
    'minimumBodyBytesPerSecond',
    'window',
  ] as const) {
    // a C# count is an int or a long, which holds no 1.5
    for (const value of [0, 1.5]) {
      expect(() => {
        return createHTTPGateway({ [name]: value, routes: HTTP_ROUTES, transport });
      }).toThrow(new ProgrammerError(`${name} is a whole number above 0, not ${String(value)}`));
    }
  }

  // a send's rate of 0 holds none, a body's is refused
  for (const [value, written] of [
    [-1, '-1'],
    [1.5, '1.5'],
    [Number.NaN, 'NaN'],
    ['240', '"240"'],
  ] as const) {
    for (const [name, floor] of [
      ['minimumBodyBytesPerSecond', ' above 0'],
      ['minimumSendBytesPerSecond', ''],
    ] as const) {
      expect(() => {
        return createHTTPGateway({ [name]: value, routes: HTTP_ROUTES, transport });
      }).toThrow(new ProgrammerError(`${name} is a whole number${floor}, not ${written}`));
    }
  }

  await using _unpaced = createHTTPGateway({
    minimumSendBytesPerSecond: 0,
    routes: HTTP_ROUTES,
    transport,
  });
});

test('reports to a handler until it is off', async () => {
  await using fixture = await startTranscoding();
  const reported = reportedBy(fixture.gateway);
  const off: unknown[] = [];
  const handler = (error: Error): void => {
    off.push(error);
  };

  fixture.gateway.on('error', handler);
  fixture.gateway.off('error', handler);
  await fixture.memory.stop();

  expect((await send(fixture.port, { body: '{}', path: '/api/Transcoding/echo' })).status).toBe(
    503
  );
  expect([reported.length, off]).toEqual([1, []]);
});

test('writes a stream its result then each notification, each event an id', async () => {
  // * ticks served thrice more, its result and its notifications told they are raw, text, or an Edges
  const ticks = HTTP_ROUTES.find((init) => {
    return init.procedure === TranscodingProcedures.ticks;
  });

  if (ticks === undefined) {
    throw new Error('no ticks in the route table');
  }

  const streamed = (
    template: string,
    told: Pick<IHttpRouteInit, 'notification' | 'procedure' | 'result'>
  ): IHttpRouteInit => {
    return { ...ticks, ...told, routes: [{ body: '*', method: 'POST', template }] };
  };
  await using fixture = await startTranscoding({
    routes: [
      ...HTTP_ROUTES,
      streamed('/raw-ticks', { notification: 'raw', procedure: ticks.procedure, result: 'raw' }),
      streamed('/text-ticks', { notification: 'text', procedure: ticks.procedure, result: 'text' }),
      streamed('/edges-ticks', {
        notification: TickSchema,
        procedure: { ...ticks.procedure, result: TranscodingProcedures.echoEdges.result },
        result: EdgesSchema,
      }),
    ],
  });
  const reported = reportedBy(fixture.gateway);
  const heard: string[] = [];

  // * a listener that throws: what it threw dropped, the listener after it told, the exchange
  // answering on (spec 15.1)
  fixture.gateway.on('error', () => {
    throw new Error('a listener broke');
  });
  fixture.gateway.on('error', ({ message }) => {
    heard.push(message);
  });

  const ticked = (path: string, from: number): Promise<IAnswered> => {
    return send(fixture.port, {
      body: `{"from":${String(from)}}`,
      headers: { accept: 'text/event-stream' },
      path,
    });
  };

  // * its result, each notification and the failure that ends them, in their order, none overtaken
  expect((await ticked('/raw-ticks', 2)).body).toMatch(
    /^event: result\nid: 1\ndata: "CAI="\n\nid: 2\ndata: "CAE="\n\nid: 3\ndata: ""\n\nevent: failure\nid: 4\n/u
  );
  expect((await ticked('/text-ticks', 2)).body).toMatch(
    /^event: result\nid: 1\ndata: "\\b\\u0002"\n\nid: 2\ndata: "\\b\\u0001"\n\nid: 3\ndata: ""\n\nevent: failure\nid: 4\n/u
  );
  expect((await ticked('/text-ticks', 0)).body).toMatch(
    /^event: result\nid: 1\ndata: ""\n\nevent: failure\nid: 2\n/u
  );
  expect(reported).toEqual([]);

  // a result its stock library refuses, or a text one not UTF-8: 502, nothing of the stream written, reported
  const undecodable =
    '{"code":50,"scope":"protocol","status":502,"title":"PAYLOAD_UNDECODABLE","type":"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE"}';

  expect(await ticked('/edges-ticks', 2)).toMatchObject({ body: undecodable, status: 502 });
  expect(await ticked('/text-ticks', -1)).toMatchObject({ body: undecodable, status: 502 });
  expect(reported).toHaveLength(2);
  expect(heard).toEqual(reported);
});

test("answers 500 a result its mapping holds no form of, reported, in the mapping's words", async () => {
  // * raw's route told its result is an Edges: the bytes its server echoes, a Value of NaN, a mask of foo_
  await using fixture = await startTranscoding({ routes: rawAsEdges() });
  const reported = reportedBy(fixture.gateway);
  const nan = toBinary(
    EdgesSchema,
    create(EdgesSchema, { value: { kind: { case: 'numberValue', value: Number.NaN } } })
  );
  const answered = await send(fixture.port, {
    body: nan,
    headers: { 'content-type': 'application/octet-stream' },
    path: '/api/Transcoding/raw',
  });

  expect(answered).toMatchObject({
    body: '{"detail":"a Value whose number is not finite","status":500,"title":"Internal Server Error","type":"about:blank"}',
    status: 500,
  });
  expect(reported).toEqual(['a Value whose number is not finite']);

  const unwritable = await send(fixture.port, {
    body: toBinary(EdgesSchema, create(EdgesSchema, { mask: { paths: ['foo_'] } })),
    headers: { 'content-type': 'application/octet-stream' },
    path: '/api/Transcoding/raw',
  });

  expect(unwritable).toMatchObject({
    body: '{"detail":"a FieldMask path whose lowerCamelCase does not read back","status":500,"title":"Internal Server Error","type":"about:blank"}',
    status: 500,
  });
  expect(reported).toEqual([
    'a Value whose number is not finite',
    'a FieldMask path whose lowerCamelCase does not read back',
  ]);
});

test('refuses a query beside a body of a json, text or raw route, and a variable that does not decode, 400', async () => {
  await using fixture = await startTranscoding();
  const undecodable = (detail: string, place = ''): string => {
    return `{"code":50,"detail":"${detail}",${place}"scope":"protocol","status":400,"title":"PAYLOAD_UNDECODABLE","type":"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE"}`;
  };

  for (const [path, type, body] of [
    ['raw', 'application/octet-stream', 'x'],
    ['text', 'text/plain', 'x'],
    ['json', 'application/json', '1'],
  ] as const) {
    const queried = await send(fixture.port, {
      body,
      headers: { 'content-type': type },
      path: `/api/Transcoding/${path}?a=1`,
    });

    expect(queried, path).toMatchObject({
      body: undecodable('a query beside a body of the whole request'),
      status: 400,
    });
  }

  const undecoded = await send(fixture.port, { method: 'GET', path: '/v1/shelves/%FF/books/2' });

  expect(undecoded).toMatchObject({
    body: undecodable('a value whose bytes are not UTF-8', '"parameter":"name",'),
    status: 400,
  });
});

test('answers 304 a request for the document under an if-none-match of any entity tag', async () => {
  await using fixture = await startTranscoding();
  const { etag } = (await send(fixture.port, { method: 'GET', path: '/openapi.json' })).headers;

  // * any tag, among others or alone, and a weak tag of its own compared as its strong one
  for (const asked of [' * ', '"other", *', `W/${etag ?? ''}`]) {
    const held = await send(fixture.port, {
      headers: { 'if-none-match': asked },
      method: 'GET',
      path: '/openapi.json',
    });

    expect(held.status, asked).toBe(304);
  }
});

test('takes its hosts and proxies from its policy or beside it, and refuses one given in both', async () => {
  const members = { hosts: ['api.example'], trustedProxies: ['127.0.0.1'], unnamedProxies: 0 };
  const policy = httpPolicyOf(members);
  await using fromPolicy = await startTranscoding({ policy });
  await using beside = await startTranscoding(members);

  for (const fixture of [fromPolicy, beside]) {
    const drawn: string[] = [];

    fixture.server.transport.on('connection', (...[, connectionHandle]) => {
      drawn.push(connectionHandle);
    });

    // * a host it takes, and its caller's address as the proxy it trusts forwards it
    const taken = await send(fixture.port, {
      headers: { host: 'api.example', 'x-forwarded-for': '203.0.113.9' },
      method: 'GET',
      path: '/v1/books/2',
    });
    const refused = await send(fixture.port, {
      headers: { host: 'evil.example' },
      method: 'GET',
      path: '/v1/books/2',
    });

    expect([taken.status, refused.status]).toEqual([200, 403]);
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toMatch(/^type=MEMORY;ip=203\.0\.113\.9;/u);
  }

  // a member given in its policy and beside it, whatever its value
  const transport = createMemoryTransportServer();

  expect(() => {
    return createHTTPGateway({ hosts: ['api.example'], policy, routes: HTTP_ROUTES, transport });
  }).toThrow(new ProgrammerError('hosts is given in the policy and beside it: give it once'));
  expect(() => {
    return createHTTPGateway({
      policy: httpPolicyOf({ unnamedProxies: 1 }),
      routes: HTTP_ROUTES,
      transport,
      unnamedProxies: 0,
    });
  }).toThrow(
    new ProgrammerError('unnamedProxies is given in the policy and beside it: give it once')
  );
});

// spec 15.12; transcoding 10.1
test('refuses 400 unmarked a Content-Length beside a Transfer-Encoding, in either order, over HTTP/1.0 too, and closes its connection before a request smuggled behind it is read', async () => {
  await using fixture = await startTranscoding();
  const { port } = fixture;
  // * a GET behind the chunked body, which the Content-Length covers and the Transfer-Encoding
  // leaves to be read as the next request (RFC 9112 §11.2)
  const body = `2\r\n{}\r\n0\r\n\r\nGET /v1/books/2 HTTP/1.1\r\nhost: 127.0.0.1:${String(port)}\r\n\r\n`;
  const length = `content-length: ${String(body.length)}`;

  for (const [version, framing] of [
    ['HTTP/1.1', `transfer-encoding: chunked\r\n${length}`],
    ['HTTP/1.1', `${length}\r\ntransfer-encoding: chunked`],
    ['HTTP/1.0', `transfer-encoding: chunked\r\n${length}`],
  ] as const) {
    const socket = opened(
      port,
      `POST /api/Transcoding/echo ${version}\r\nhost: 127.0.0.1:${String(port)}\r\n` +
        `content-type: application/json\r\n${framing}\r\n\r\n${body}`
    );
    const chunks: Buffer[] = [];

    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    await new Promise((resolve) => {
      socket.on('close', resolve);
    });

    // one answer, unmarked, its connection closed behind it
    const came = Buffer.concat(chunks).toString('latin1');

    expect(came).toMatch(/^HTTP\/1\.1 400 /u);
    expect(came.split('HTTP/1.1 ')).toHaveLength(2);
    expect(came.toLowerCase()).not.toContain('bead-refusal');
  }
});

// spec 15.12; transcoding 10.1; RFC 9112 §6.1
test("refuses 400 unmarked a Content-Length beside a Transfer-Encoding on a server whose parser is insecureHTTPParser's, in either order, and closes its connection before a request smuggled behind it is read", async () => {
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      return createNodeServer({ insecureHTTPParser: true }, listener);
    },
  });
  const { port } = fixture;
  // * a GET behind the chunked body, which the Content-Length covers and the Transfer-Encoding
  // leaves to be read as the next request (RFC 9112 §11.2)
  const body = `2\r\n{}\r\n0\r\n\r\nGET /v1/books/2 HTTP/1.1\r\nhost: 127.0.0.1:${String(port)}\r\n\r\n`;
  const length = `content-length: ${String(body.length)}`;

  for (const framing of [
    `transfer-encoding: chunked\r\n${length}`,
    `${length}\r\ntransfer-encoding: chunked`,
  ]) {
    const socket = opened(
      port,
      `POST /api/Transcoding/echo HTTP/1.1\r\nhost: 127.0.0.1:${String(port)}\r\n` +
        `content-type: application/json\r\n${framing}\r\n\r\n${body}`
    );
    const chunks: Buffer[] = [];

    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    await new Promise((resolve) => {
      socket.on('close', resolve);
    });

    // one answer, unmarked, its connection closed behind it
    const came = Buffer.concat(chunks).toString('latin1');

    expect(came).toMatch(/^HTTP\/1\.1 400 /u);
    expect(came.split('HTTP/1.1 ')).toHaveLength(2);
    expect(came.toLowerCase()).toContain('connection: close');
    expect(came.toLowerCase()).not.toContain('bead-refusal');
  }
});

// what a gateway answers each request, written on a socket of its own with a GET pipelined behind
// its chunked body, `{}` in one chunk unless it gives its own, each character an octet: everything
// that came, to the socket's close, and the Bead connections drawn
const pipelinedOn = async (
  fixture: ITranscodingFixture,
  requests: readonly (readonly [
    version: string,
    authority: string,
    codings: string,
    body?: string,
  ])[]
): Promise<{ answers: string[]; drawn: number }> => {
  const { port } = fixture;
  const answers: string[] = [];
  let drawn = 0;

  fixture.server.transport.on('connection', () => {
    drawn += 1;
  });

  for (const [version, authority, codings, body = '2\r\n{}\r\n0\r\n\r\n'] of requests) {
    const socket = opened(
      port,
      Buffer.from(
        `POST /api/Transcoding/echo ${version}\r\nhost: ${authority}\r\ncontent-type: application/json\r\n` +
          `connection: keep-alive\r\n${codings}\r\n\r\n${body}` +
          `GET /v1/books/2 HTTP/1.1\r\nhost: 127.0.0.1:${String(port)}\r\n\r\n`,
        'latin1'
      )
    );
    const chunks: Buffer[] = [];

    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    await new Promise((resolve) => {
      socket.on('close', resolve);
    });
    answers.push(Buffer.concat(chunks).toString('latin1'));
  }

  return { answers, drawn };
};

// spec 15.12; transcoding 10.1
test('refuses 400 unmarked an HTTP/1.0 request carrying a Transfer-Encoding under keep-alive, before its host is judged, and closes its connection before a request pipelined behind it is read', async () => {
  await using fixture = await startTranscoding();
  const own = `127.0.0.1:${String(fixture.port)}`;
  const { answers, drawn } = await pipelinedOn(fixture, [
    ['HTTP/1.0', own, 'transfer-encoding: chunked'],
    ['HTTP/1.0', 'elsewhere.test', 'transfer-encoding: chunked'],
  ]);

  // one answer each, unmarked, its connection closed behind it, and no route served
  for (const came of answers) {
    expect(came).toMatch(/^HTTP\/1\.1 400 /u);
    expect(came.split('HTTP/1.1 ')).toHaveLength(2);
    expect(came.toLowerCase()).toContain('connection: close');
    expect(came.toLowerCase()).not.toContain('bead-refusal');
  }

  expect(drawn).toBe(0);
});

// spec 15.12; transcoding 10.1
test('refuses 400 unmarked a request whose Transfer-Encoding lists anything after its first chunked, in one line or two, an empty element among it, before its host is judged, and closes its connection before a request pipelined behind it is read', async () => {
  await using fixture = await startTranscoding();
  const own = `127.0.0.1:${String(fixture.port)}`;
  // ! Node's parser refuses each before the gateway reads the request; this pins it, so that a
  // Node that hands one on shows here
  const { answers, drawn } = await pipelinedOn(fixture, [
    ['HTTP/1.1', own, 'transfer-encoding: chunked, chunked'],
    ['HTTP/1.1', own, 'transfer-encoding: chunked\r\ntransfer-encoding: chunked'],
    ['HTTP/1.1', own, 'transfer-encoding: Chunked, CHUNKED'],
    ['HTTP/1.1', own, 'transfer-encoding: chunked, gzip, chunked'],
    ['HTTP/1.1', own, 'transfer-encoding: chunked,'],
    ['HTTP/1.1', 'elsewhere.test', 'transfer-encoding: chunked, chunked'],
    ['HTTP/1.1', 'elsewhere.test', 'transfer-encoding: chunked ,  '],
  ]);

  // one answer each, unmarked, and no route served
  for (const came of answers) {
    expect(came).toMatch(/^HTTP\/1\.1 400 /u);
    expect(came.split('HTTP/1.1 ')).toHaveLength(2);
    expect(came.toLowerCase()).not.toContain('bead-refusal');
  }

  expect(drawn).toBe(0);
});

// spec 15.12; transcoding 10.1; RFC 9112 §6.1
test('refuses 400 unmarked a request whose Transfer-Encoding lists a coding before its chunked, in one line or two, before its host is judged, and closes its connection before a request pipelined behind it is read', async () => {
  await using fixture = await startTranscoding();
  const own = `127.0.0.1:${String(fixture.port)}`;
  const body = gzipSync('{}');
  // * a body still gzip-coded once its chunks are read, which no side decodes
  const gzipped = `${body.length.toString(16)}\r\n${body.toString('latin1')}\r\n0\r\n\r\n`;

  const { answers, drawn } = await pipelinedOn(fixture, [
    ['HTTP/1.1', own, 'transfer-encoding: gzip, chunked', gzipped],
    ['HTTP/1.1', own, 'transfer-encoding: x-unknown, chunked'],
    ['HTTP/1.1', own, 'transfer-encoding: gzip\r\ntransfer-encoding: chunked', gzipped],
    ['HTTP/1.1', 'elsewhere.test', 'transfer-encoding: gzip, chunked', gzipped],
  ]);

  // one answer each, unmarked, with none of the fields every response on the path carries, its
  // connection closed behind it, and no route served
  for (const came of answers) {
    const head = (came.split('\r\n\r\n')[0] ?? '').toLowerCase();

    expect(came).toMatch(/^HTTP\/1\.1 400 /u);
    expect(came.split('HTTP/1.1 ')).toHaveLength(2);
    expect(head).toContain('connection: close');
    expect(head).not.toContain('bead-refusal');
    expect(head).not.toMatch(/\r\n(?:cache-control|vary):/u);
  }

  expect(answers).toHaveLength(4);
  expect(drawn).toBe(0);
});

// spec 15.12; transcoding 10.1; RFC 9112 §6.3
test('refuses 400 unmarked a Transfer-Encoding whose final coding is not chunked, gzip or identity, and closes its connection before a request pipelined behind it is read', async () => {
  await using fixture = await startTranscoding();
  const own = `127.0.0.1:${String(fixture.port)}`;
  // ! Node's parser refuses each before the gateway reads the request; this pins it, so that a
  // Node that hands one on shows here
  const { answers, drawn } = await pipelinedOn(fixture, [
    ['HTTP/1.1', own, 'transfer-encoding: gzip'],
    ['HTTP/1.1', own, 'transfer-encoding: identity'],
  ]);

  // one answer each, unmarked, its connection closed behind it, and no route served
  for (const came of answers) {
    expect(came).toMatch(/^HTTP\/1\.1 400 /u);
    expect(came.split('HTTP/1.1 ')).toHaveLength(2);
    expect(came.toLowerCase()).toContain('connection: close');
    expect(came.toLowerCase()).not.toContain('bead-refusal');
  }

  expect(answers).toHaveLength(2);
  expect(drawn).toBe(0);
});

// spec 15.12; transcoding 10.1; RFC 9112 §6.3
test("refuses 400 unmarked a Transfer-Encoding whose final coding is not chunked on a server whose parser is insecureHTTPParser's, gzip or identity, and closes its connection before a request pipelined behind it is read", async () => {
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      return createNodeServer({ insecureHTTPParser: true }, listener);
    },
  });
  const own = `127.0.0.1:${String(fixture.port)}`;
  // * Node's parser hands each on under `insecureHTTPParser`, its body unframed: the gateway
  // refuses it itself
  const { answers, drawn } = await pipelinedOn(fixture, [
    ['HTTP/1.1', own, 'transfer-encoding: gzip'],
    ['HTTP/1.1', own, 'transfer-encoding: identity'],
  ]);

  // one answer each, unmarked, which closes its connection, and no route served
  for (const came of answers) {
    expect(came).toMatch(/^HTTP\/1\.1 400 /u);
    expect(came.split('HTTP/1.1 ')).toHaveLength(2);
    expect(came.toLowerCase()).toContain('connection: close');
    expect(came.toLowerCase()).not.toContain('bead-refusal');
  }

  expect(answers).toHaveLength(2);
  expect(drawn).toBe(0);
});

// spec 15.12; transcoding 10.1, 10.2; RFC 9112 §9.6
test('serves no request pipelined behind an answer that closes its connection, whatever closes it, and closes that connection', async () => {
  await using fixture = await startTranscoding({ maximumBodyBytes: 16 });
  const { port } = fixture;
  const own = `127.0.0.1:${String(port)}`;
  const echo = `POST /api/Transcoding/echo HTTP/1.1\r\nhost: ${own}\r\ncontent-type: application/json\r\n`;
  const body = '{"aString":"0123"}';
  const drawn: string[] = [];

  fixture.memory.on('connection', (...[, handle]) => {
    drawn.push(handle);
  });

  for (const [first, status, calls] of [
    // a refusal of a request that declares a body, whatever of it came, its connection closed in
    // stages
    [
      `POST /api/Transcoding/echo HTTP/1.1\r\nhost: elsewhere.test\r\ncontent-type: application/json\r\n` +
        `content-length: 2\r\n\r\n{}`,
      403,
      0,
    ],
    // a body declared past maximumBodyBytes, then one past it as it comes
    [`${echo}content-length: ${String(body.length)}\r\n\r\n${body}`, 413, 0],
    [`${echo}transfer-encoding: chunked\r\n\r\n12\r\n${body}\r\n0\r\n\r\n`, 413, 0],
  ] as const) {
    drawn.length = 0;

    const socket = opened(port, `${first}GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\n\r\n`);
    const chunks: Buffer[] = [];

    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    await new Promise((resolve) => {
      socket.on('close', resolve);
    });

    // one answer, which closes its connection, and the call it made alone
    const came = Buffer.concat(chunks).toString('latin1');

    expect(came).toMatch(new RegExp(`^HTTP/1\\.1 ${String(status)} `, 'u'));
    expect(came.split('HTTP/1.1 ')).toHaveLength(2);
    expect(came.toLowerCase()).toContain('connection: close');
    expect(drawn).toHaveLength(calls);
  }
});

// RFC 9112 §9.3
test('serves a request pipelined behind an answer that keeps its connection, in its turn', async () => {
  await using fixture = await startTranscoding();
  const own = `127.0.0.1:${String(fixture.port)}`;
  const socket = opened(fixture.port, `GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\n\r\n`.repeat(2));
  const chunks: Buffer[] = [];
  const received = (): string => {
    return Buffer.concat(chunks).toString('latin1');
  };

  socket.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  await until(() => {
    return received().split('HTTP/1.1 ').length === 3;
  });
  socket.destroy();

  // the book, twice, each kept alive
  expect(received()).toMatch(/^HTTP\/1\.1 200 [^]*HTTP\/1\.1 200 /u);
  expect(received().toLowerCase()).not.toContain('connection: close');
});

// spec 15.12; transcoding 10.1; RFC 9112 §3.2; RFC 3986 §3.2.2
test('answers 400 unmarked a Host whose brackets hold no IPv6 address and closes its connection, whatever its hosts', async () => {
  const bookOf = (authority: string, fields = ''): string => {
    return `GET /v1/books/2 HTTP/1.1\r\nhost: ${authority}\r\n${fields}\r\n`;
  };
  const authorities = [
    '[abcd]',
    '[1234]',
    '[:::::]',
    '[::1::2]',
    '[12345::1]',
    '[::1.2.3]',
    '[::1.2.3.04]',
    '[ffff]:0',
  ];

  for (const hosts of [['*'], ['api.example']]) {
    await using fixture = await startTranscoding({ hosts });
    const answers: unknown[] = [];

    for (const authority of authorities) {
      answers.push([authority, await closingAnswerOf(fixture.port, bookOf(authority))]);
    }

    expect(answers).toEqual(
      authorities.map((authority) => {
        return [authority, [400, null]];
      })
    );
    // brackets that hold one are a host
    expect(
      (await rawAnswerOf(fixture.port, bookOf('[::1.2.3.4]', 'connection: close\r\n'))).answer
    ).toEqual([200, null]);
  }
});

// RFC 9112 §3.2; spec 15.12; transcoding 10.1
test("serves at a gateway no request whose target is in none of HTTP's four forms", async () => {
  await using fixture = await startTranscoding();
  const bookAt = (target: string): string => {
    return `GET ${target} HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n`;
  };
  const answers: unknown[] = [];

  for (const target of [
    'http:localhost/',
    'localhost/',
    '?x',
    'localhost:80',
    'x:y',
    'mailto:a@b',
    'a',
  ]) {
    answers.push([target, await closingAnswerOf(fixture.port, bookAt(target))]);
  }

  expect(answers).toEqual([
    ['http:localhost/', [400, null]],
    ['localhost/', [400, null]],
    ['?x', [400, null]],
    ['localhost:80', [400, null]],
    ['x:y', [400, null]],
    ['mailto:a@b', [400, null]],
    ['a', [400, null]],
  ]);
  expect((await rawAnswerOf(fixture.port, bookAt('http://localhost/v1/books/2'))).answer).toEqual([
    200,
    null,
  ]);
});

// spec 15.12; transcoding 10.1; RFC 9110 §8.6
test('answers 400 unmarked a Content-Length past 2⁶³ − 1, before its host is judged, and closes its connection', async () => {
  await using fixture = await startTranscoding();
  const echoOf = (length: string, fields = ''): string => {
    return (
      `POST /api/Transcoding/echo HTTP/1.1\r\nhost: elsewhere.test\r\ncontent-type: application/json\r\n` +
      `${fields}content-length: ${length}\r\n\r\n`
    );
  };

  // 2⁶³ − 1 is a length: the host is judged
  expect(
    (await rawAnswerOf(fixture.port, echoOf('9223372036854775807', 'connection: close\r\n'))).answer
  ).toEqual([403, 'host-refused']);

  // 2⁶³, in 19 digits and in 23; 19 nines; 2⁶⁴ − 2 and 2⁶⁴ − 1, which Node's parser hands on; and
  // 2⁶⁴ and 23 nines, which it answers itself
  const answers: unknown[] = [];

  for (const length of [
    '9223372036854775808',
    '00009223372036854775808',
    '9'.repeat(19),
    '18446744073709551614',
    '18446744073709551615',
    '18446744073709551616',
    '9'.repeat(23),
  ]) {
    answers.push(await closingAnswerOf(fixture.port, echoOf(length)));
  }

  expect(answers).toEqual(
    Array.from({ length: 7 }, () => {
      return [400, null];
    })
  );
});

// spec 15.12; RFC 9112 §9.3
test('stops reading requests pipelined behind a stream, and keeps its socket', async () => {
  await using fixture = await startTranscoding();
  const own = `127.0.0.1:${String(fixture.port)}`;
  const { read, socket } = await rawSocketOn(fixture.port);

  // * a stream that never ends, then a thousand requests pipelined behind it at a time, until a
  // write is not taken
  socket.write(`GET /v1/watch HTTP/1.1\r\nhost: ${own}\r\naccept: text/event-stream\r\n\r\n`);

  const taken = await takenUntilStalled(
    socket,
    `GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\n\r\n`.repeat(1_000)
  );

  const stalledAt = taken.octets;

  expect(stalledAt).toBeLessThan(MOST_TAKEN);

  // its socket neither ended nor reset, nothing more taken of it, and the gateway still serves
  await sleep(1_000);
  await settled();

  expect([read.isClosed, taken.octets]).toEqual([false, stalledAt]);
  expect(
    (
      await exchanged(
        fixture.port,
        `GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\nconnection: close\r\n\r\n`
      )
    ).status
  ).toBe(200);
  socket.destroy();
});

// spec 15.12; transcoding 10.2; RFC 9112 §9.3
test('answers every request pipelined behind a call in its turn once its timeout ends it, and keeps its socket', async () => {
  await using fixture = await startTranscoding({ timeout: 500 });
  const own = `127.0.0.1:${String(fixture.port)}`;
  const { read, socket } = await rawSocketOn(fixture.port);
  const book = `GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\n\r\n`;

  // * a call that hangs, then 6,000 requests behind it in one write: past one read of Node's
  socket.write(
    `POST /api/Transcoding/hang HTTP/1.1\r\nhost: ${own}\r\ncontent-type: application/json\r\n` +
      `content-length: 2\r\n\r\n{}${book.repeat(PIPELINED)}`
  );
  expect(await answeredOn(read, PIPELINED + 1)).toHaveLength(PIPELINED + 1);

  // the socket kept: one more answered on it
  socket.write(book);
  expect(await answeredOn(read, PIPELINED + 2)).toHaveLength(PIPELINED + 2);

  expect(statusesOf(read.text)).toEqual([
    '504',
    ...Array.from({ length: PIPELINED + 1 }, () => {
      return '200';
    }),
  ]);
  expect(read.isClosed).toBe(false);
  socket.destroy();
});

// spec 15.12; transcoding 8.6, 8.7
test('frees the place of a stream within two heartbeats once its client leaves with a request pipelined behind it', async () => {
  await using fixture = await startTranscoding({ heartbeat: 250, maximumConnectionsPerAddress: 1 });
  const own = `127.0.0.1:${String(fixture.port)}`;
  const watch = `GET /v1/watch HTTP/1.1\r\nhost: ${own}\r\naccept: text/event-stream\r\n\r\n`;
  // the status a stream from the same address is answered, once its head came
  const streamStatus = async (): Promise<string | undefined> => {
    const socket = opened(fixture.port, watch);

    try {
      return statusesOf(await readUntil(socket, '\r\n\r\n'))[0];
    } finally {
      socket.destroy();
    }
  };

  // * a stream, then a request pipelined behind it in the same write, then its client gone
  const stream = opened(fixture.port, `${watch}GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\n\r\n`);

  await readUntil(stream, '\r\n\r\n');
  stream.destroy();

  const closedAt = performance.now();
  const within = 2 * 250 + 1_000;
  let status = await streamStatus();

  // its place freed as its exchange ends, which no event of this side tells: asked again until a
  // stream is taken, never decided by a delay
  while (status !== '200' && performance.now() - closedAt < within) {
    status = await streamStatus();
  }

  expect(status).toBe('200');
  expect(performance.now() - closedAt).toBeLessThan(within);
});

// spec 15.12; RFC 9112 §9.3
test("answers every request pipelined behind a call on a mounted gateway in its turn, the application's own among them", async () => {
  await using fixture = await startTranscoding();
  await using mounted = createHTTPGateway({
    routes: HTTP_ROUTES,
    timeout: 500,
    transport: fixture.memory,
  });
  // * the application answers its own path 202, so that its answers and the gateway's alternate
  const application = createNodeServer((request, response) => {
    if (!mounted.listener(request, response)) {
      response.writeHead(202, { 'content-length': '0' });
      response.end();
    }
  });

  await new Promise<void>((resolve) => {
    application.listen(0, '127.0.0.1', resolve);
  });

  try {
    const address = application.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const own = `127.0.0.1:${String(port)}`;
    const { read, socket } = await rawSocketOn(port);
    const pair =
      `GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\n\r\n` +
      `GET /own HTTP/1.1\r\nhost: ${own}\r\n\r\n`;

    // a call that hangs, then 6,000 requests behind it in one write, the gateway's and the
    // application's in turn
    socket.write(
      `POST /api/Transcoding/hang HTTP/1.1\r\nhost: ${own}\r\ncontent-type: application/json\r\n` +
        `content-length: 2\r\n\r\n{}${pair.repeat(PIPELINED / 2)}`
    );
    expect(await answeredOn(read, PIPELINED + 1)).toHaveLength(PIPELINED + 1);

    expect(statusesOf(read.text)).toEqual([
      '504',
      ...Array.from({ length: PIPELINED }, (_, index) => {
        return index % 2 === 0 ? '200' : '202';
      }),
    ]);
    expect(read.isClosed).toBe(false);
    socket.destroy();
  } finally {
    application.closeAllConnections();
    await new Promise((resolve) => {
      application.close(resolve);
    });
  }
});

// spec 15.12; transcoding 10.2; RFC 9112 §9.5
test('keeps its connection behind a refusal of a request that declares no body, first on its socket, and serves the request behind it', async () => {
  await using fixture = await startTranscoding();
  const own = `127.0.0.1:${String(fixture.port)}`;

  for (const [first, status] of [
    [`GET /v1/books/2 HTTP/1.1\r\nhost: elsewhere.test\r\n\r\n`, '403'],
    [`GET /v1/nowhere HTTP/1.1\r\nhost: ${own}\r\n\r\n`, '404'],
    [`DELETE /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\n\r\n`, '405'],
    [`POST /api/Transcoding/echo HTTP/1.1\r\nhost: ${own}\r\ncontent-length: 0\r\n\r\n`, '415'],
  ] as const) {
    const socket = opened(fixture.port, `${first}GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\n\r\n`);
    const came = await readUntil(socket, 'A tale');

    socket.destroy();

    // the refusal, kept alive, then the book
    expect(
      came
        .split('HTTP/1.1 ')
        .slice(1)
        .map((answer) => {
          return answer.slice(0, 3);
        })
    ).toEqual([status, '200']);
    expect(came.toLowerCase()).not.toContain('connection: close');
  }
});

// spec 15.12; transcoding 10.2; RFC 9112 §9.6
test('closes in stages a refusal of a body still coming, its client reading the refusal as it goes on sending', async () => {
  await using fixture = await startTranscoding({ maximumBodyBytes: 16 });
  const own = `127.0.0.1:${String(fixture.port)}`;
  const echo = `POST /api/Transcoding/echo HTTP/1.1\r\nhost: ${own}\r\ncontent-type: application/json\r\n`;
  const more = 'a'.repeat(64);

  for (const [head, each, status] of [
    // a refusal of its own before the body, a body declared past maximumBodyBytes, then one past it
    // as it comes
    [
      'POST /api/Transcoding/echo HTTP/1.1\r\nhost: elsewhere.test\r\ncontent-type: application/json\r\n' +
        'content-length: 1000000\r\n\r\n',
      more,
      '403',
    ],
    [`${echo}content-length: 1000000\r\n\r\n`, more, '413'],
    [`${echo}transfer-encoding: chunked\r\n\r\n`, `40\r\n${more}\r\n`, '413'],
  ] as const) {
    const socket = opened(fixture.port, `${head}${each}`);
    const chunks: Buffer[] = [];
    const received = (): string => {
      return Buffer.concat(chunks).toString('latin1');
    };
    // * its client sends on as it reads, until its socket closes
    const sending = setInterval(() => {
      if (!socket.destroyed) {
        socket.write(each);
      }
    }, 20);
    const closed = new Promise((resolve) => {
      socket.on('close', resolve);
    });

    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });

    try {
      await until(() => {
        return received().includes('\r\n\r\n') && received().endsWith('}');
      }, 5_000);

      const answered = performance.now();

      await closed;

      // the refusal whole, which closes its connection, then its close within the linger's 2 s
      expect(received()).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `, 'u'));
      expect(received().toLowerCase()).toContain('connection: close');
      expect(performance.now() - answered).toBeLessThan(4_000);
    } finally {
      clearInterval(sending);
      socket.destroy();
    }
  }
});

// spec 15.12; transcoding 10.2; RFC 9112 §9.3, §9.6
test('serves no request pipelined behind a stream asked over HTTP/1.0 kept alive, whose head closes its connection for want of a length', async () => {
  await using fixture = await startTranscoding();
  const own = `127.0.0.1:${String(fixture.port)}`;
  const drawn: string[] = [];

  fixture.memory.on('connection', (...[, handle]) => {
    drawn.push(handle);
  });

  const socket = opened(
    fixture.port,
    `GET /v1/watch HTTP/1.0\r\nhost: ${own}\r\naccept: text/event-stream\r\nconnection: keep-alive\r\n\r\n` +
      `GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\n\r\n`
  );
  const came = await readUntil(socket, '\r\n\r\n');

  // * the request behind given its time
  await sleep(200);
  socket.destroy();

  // the stream's head, which closes its connection, and its call alone
  expect(came).toMatch(/^HTTP\/1\.[01] 200 /u);
  expect(came.toLowerCase()).toContain('connection: close');
  expect(came.toLowerCase()).not.toContain('keep-alive');
  expect(drawn).toHaveLength(1);
});

// spec 15.12; transcoding 8.1, 8.3, 11.1; RFC 9110 §8.6; RFC 9112 §9.3
test('keeps an HTTP/1.0 connection kept alive behind an answer of no length, a HEAD of a stream, a 204 or a 304, and serves the request behind it', async () => {
  await using fixture = await startTranscoding();
  const own = `127.0.0.1:${String(fixture.port)}`;
  const kept = `HTTP/1.0\r\nhost: ${own}\r\nconnection: keep-alive\r\n`;
  const stream = 'accept: text/event-stream\r\n';

  for (const [first, status] of [
    [`HEAD /v1/watch ${kept}${stream}\r\n`, '200'],
    [`GET /v1/watch ${kept}${stream}last-event-id: 3\r\n\r\n`, '204'],
    [`GET /openapi.json ${kept}if-none-match: *\r\n\r\n`, '304'],
  ] as const) {
    const socket = opened(fixture.port, `${first}GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\n\r\n`);
    const came = await readUntil(socket, 'A tale');

    socket.destroy();

    // the answer of no length, kept alive, then the book
    expect(
      came.match(/HTTP\/1\.[01] \d{3} /gu)?.map((line) => {
        return line.slice(9, 12);
      })
    ).toEqual([status, '200']);
    expect(came.toLowerCase()).not.toContain('connection: close');
  }

  // one that does not ask it kept alive, closed behind its head
  const unkept = opened(
    fixture.port,
    `HEAD /v1/watch HTTP/1.0\r\nhost: ${own}\r\naccept: text/event-stream\r\n\r\n` +
      `GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\n\r\n`
  );
  const chunks: Buffer[] = [];

  unkept.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  await new Promise((resolve) => {
    unkept.on('close', resolve);
  });

  const alone = Buffer.concat(chunks).toString('latin1');

  expect(alone).toMatch(/^HTTP\/1\.[01] 200 /u);
  expect(alone.match(/HTTP\/1\.[01] \d{3} /gu)).toHaveLength(1);
  expect(alone.toLowerCase()).not.toContain('keep-alive');
});

// spec 15.12; RFC 9112 §9.6
test('answers a request that carries close with its own answer, and reads nothing behind it', async () => {
  await using fixture = await startTranscoding();
  const own = `127.0.0.1:${String(fixture.port)}`;

  for (const [first, status] of [
    [`GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\nconnection: close\r\n\r\n`, '200'],
    [
      `POST /api/Transcoding/echo HTTP/1.1\r\nhost: ${own}\r\ncontent-type: application/json\r\n` +
        'content-length: 2\r\nconnection: close\r\n\r\n{}',
      '200',
    ],
    [`GET /v1/books/2 HTTP/1.1\r\nhost: elsewhere.test\r\nconnection: close\r\n\r\n`, '403'],
  ] as const) {
    const socket = opened(fixture.port, `${first}GET /v1/books/2 HTTP/1.1\r\nhost: ${own}\r\n\r\n`);
    const chunks: Buffer[] = [];

    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    await new Promise((resolve) => {
      socket.on('close', resolve);
    });

    // its own answer alone, which closes its connection
    const came = Buffer.concat(chunks).toString('latin1');

    expect(came).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `, 'u'));
    expect(came.split('HTTP/1.1 ')).toHaveLength(2);
    expect(came.toLowerCase()).toContain('connection: close');
  }
});

test('resets over HTTP/2 the stream of a request whose target or a field it reads holds an octet past visible ASCII, PROTOCOL_ERROR, nothing written', async () => {
  await using fixture = await startTranscoding();
  await using gateway = createHTTPGateway({
    createServer: (listener) => {
      return createHTTP2Server((request, response) => {
        listener(request, response);
      });
    },
    routes: HTTP_ROUTES,
    transport: fixture.memory,
  });
  const { port } = await gateway.start({ address: '127.0.0.1' });
  const session = connectHTTP2(`http://127.0.0.1:${String(port)}`);

  session.on('error', () => {});

  // its status and body, or the code its stream was reset with when none came
  const answerOf = (headers: Record<string, string>) => {
    return new Promise<[number, string] | number>((resolve) => {
      const stream = session.request({ ':method': 'GET', ...headers });
      let status: number | undefined;
      const body: Buffer[] = [];

      stream.once('response', (response) => {
        status = response[':status'];
      });
      stream.on('data', (bytes: Buffer) => {
        body.push(bytes);
      });
      stream.on('error', () => {});
      stream.once('close', () => {
        resolve(
          status === undefined ? stream.rstCode : [status, Buffer.concat(body).toString('utf8')]
        );
      });
      stream.end();
    });
  };

  try {
    // ! nghttp2 resets a control character in :path before the gateway reads the request; é, the one
    // octet of its Latin-1 code, a NUL percent-encoded in its path, a path no route matches among
    // them, and a field it reads past ASCII the gateway resets, before its path is matched
    expect(
      await Promise.all(
        [
          { ':path': '/v1/books/a\u0001b' },
          { ':path': '/v1/books/é' },
          { ':path': '/v1/books/a%00b' },
          { ':path': '/nowhere%00' },
          { ':path': '/v1/books/2', accept: 'café' },
        ].map(answerOf)
      )
    ).toEqual(
      Array.from({ length: 5 }, () => {
        return http2Constants.NGHTTP2_PROTOCOL_ERROR;
      })
    );
    // a field it does not read holds opaque data
    expect(await answerOf({ ':path': '/v1/books/2', cookie: 'city=Montréal' })).toEqual([
      200,
      '{"name":"2","title":"A tale"}',
    ]);
    // what its target percent-encodes is no octet of it
    expect(await answerOf({ ':path': '/v1/books/a%01b' })).toEqual([
      200,
      '{"name":"a\\u0001b","title":"A tale"}',
    ]);
  } finally {
    session.close();
  }
});

test('resets over HTTP/2 at a gateway the stream of a request whose :authority is no host, PROTOCOL_ERROR, nothing written', async () => {
  for (const hosts of [['bead.test'], ['*']]) {
    await using fixture = await startSecureTranscoding({ hosts });
    const { gateway, port } = fixture;
    const reported = reportedBy(gateway);
    let drawn = 0;

    fixture.memory.on('connection', () => {
      drawn += 1;
    });

    const resets = await Promise.all(
      NO_HOST_FORMS.map(({ authority, fields }) => {
        return rawResetOverHTTP2(port, fields, { authority, path: '/v1/books/2' });
      })
    );

    expect(resets, String(hosts)).toEqual(
      Array.from({ length: NO_HOST_FORMS.length }, () => {
        return http2Constants.NGHTTP2_PROTOCOL_ERROR;
      })
    );
    expect(drawn).toBe(0);
    // its own authority, an IP literal every hosts takes
    expect(await bookOverHTTP2(port)).toBe(200);
    expect(drawn).toBe(1);

    // ! Node resets each over the socket before the gateway reads it: the request as Node's server
    // would hand it over, so the gateway's own reading and its order are held
    const fake = createFakeHTTPServer();

    fake.createServer(
      expectingListenerOf((request, response) => {
        gateway.listener(request, response);
      }),
      { address: '127.0.0.1' }
    );

    expect(
      [
        { ':authority': '' },
        { ':authority': '', host: '' },
        { host: '' },
        { host: ['localhost', 'localhost'] },
        { host: ['localhost', ''] },
        {},
        { ':authority': '', expect: 'foo' },
        { host: '', expect: 'foo' },
        { expect: 'foo' },
      ].map((headers) => {
        const { response } = fake.exchange({
          headers,
          httpVersionMajor: 2,
          method: 'GET',
          url: '/v1/books/2',
        });

        return [response.status, response.isDestroyed];
      }),
      String(hosts)
    ).toEqual(
      Array.from({ length: 9 }, () => {
        return [undefined, true];
      })
    );
    expect(drawn).toBe(1);
    expect(reported).toEqual([]);
  }
});

test('resets over HTTP/2 at a gateway the stream of a request whose :scheme is empty, PROTOCOL_ERROR, nothing written', async () => {
  await using fixture = await startSecureTranscoding();
  const { port } = fixture;
  let drawn = 0;

  fixture.memory.on('connection', () => {
    drawn += 1;
  });

  expect(await rawResetOverHTTP2(port, [], { path: '/v1/books/2', scheme: '' })).toBe(
    http2Constants.NGHTTP2_PROTOCOL_ERROR
  );
  expect(drawn).toBe(0);
  expect(await bookOverHTTP2(port)).toBe(200);
});

test('resets over HTTP/2 at a gateway the stream of a request whose empty :authority comes beside a host, PROTOCOL_ERROR, nothing written', async () => {
  for (const hosts of [['bead.test'], ['*']]) {
    await using fixture = await startSecureTranscoding({ hosts });
    const { gateway, port } = fixture;
    let drawn = 0;

    fixture.memory.on('connection', () => {
      drawn += 1;
    });

    expect(
      await rawResetOverHTTP2(port, [['host', 'bead.test']], {
        authority: '',
        path: '/v1/books/2',
      }),
      String(hosts)
    ).toBe(http2Constants.NGHTTP2_PROTOCOL_ERROR);

    // ! Node resets it before the gateway reads it: the request as Node's server would hand it over
    const fake = createFakeHTTPServer();

    fake.createServer(
      (request, response) => {
        gateway.listener(request, response);
      },
      { address: '127.0.0.1' }
    );

    const { response } = fake.exchange({
      headers: { ':authority': '', host: 'bead.test' },
      httpVersionMajor: 2,
      method: 'GET',
      url: '/v1/books/2',
    });

    expect([response.status, response.isDestroyed], String(hosts)).toEqual([undefined, true]);
    expect(drawn).toBe(0);
  }
});

// spec 15.12
test('resets over HTTP/2 the stream of a request carrying a connection-specific field, a transfer-encoding with a content-length beside it or none, a keep-alive, a proxy-connection or an upgrade', async () => {
  await using fixture = await startSecureTranscoding();
  const { port } = fixture;
  const drawn: string[] = [];

  fixture.memory.on('connection', (...[, handle]) => {
    drawn.push(handle);
  });

  // ! nghttp2 resets each before the gateway reads the request (RFC 9113 §8.2.2)
  expect(
    await Promise.all(
      [
        [['transfer-encoding', 'chunked']],
        [
          ['transfer-encoding', 'chunked'],
          ['content-length', '0'],
        ],
        [
          ['content-length', '0'],
          ['transfer-encoding', 'chunked'],
        ],
        [['transfer-encoding', 'identity']],
        [['keep-alive', 'timeout=5']],
        [['proxy-connection', 'keep-alive']],
        [['upgrade', 'websocket']],
      ].map((fields) => {
        return rawResetOverHTTP2(port, fields as [string, string][], ECHO_OVER_HTTP2);
      })
    )
  ).toEqual(
    Array.from({ length: 7 }, () => {
      return http2Constants.NGHTTP2_PROTOCOL_ERROR;
    })
  );
  expect(drawn).toEqual([]);
  // none of them, a route answered
  expect(await bookOverHTTP2(port)).toBe(200);
});

// spec 15.12
test('resets over HTTP/2 the stream of a request carrying a connection, or a te other than trailers in lower case, and serves one whose te is trailers', async () => {
  await using fixture = await startSecureTranscoding();
  const { port } = fixture;
  const drawn: string[] = [];

  fixture.memory.on('connection', (...[, handle]) => {
    drawn.push(handle);
  });

  // ! nghttp2 resets a connection and a te other than trailers before the gateway reads the
  // request, but hands trailers on in any case: the gateway resets Trailers (RFC 9113 §8.2.2)
  expect(
    await Promise.all(
      [
        ['connection', 'keep-alive'],
        ['connection', 'close'],
        ['te', 'gzip'],
        ['te', 'trailers, gzip'],
        ['te', 'Trailers'],
      ].map((field) => {
        return rawResetOverHTTP2(port, [field as [string, string]], ECHO_OVER_HTTP2);
      })
    )
  ).toEqual(
    Array.from({ length: 5 }, () => {
      return http2Constants.NGHTTP2_PROTOCOL_ERROR;
    })
  );
  expect(drawn).toEqual([]);
  // trailers in lower case, a route answered
  expect(await bookOverHTTP2(port, { te: 'trailers' })).toBe(200);
});

// spec 15.12; transcoding 10.1
test('resets over HTTP/2 the stream of a request whose Content-Length names one number twice', async () => {
  await using fixture = await startSecureTranscoding();
  const drawn: string[] = [];

  fixture.memory.on('connection', (_, handle) => {
    drawn.push(handle);
  });

  for (const lengths of [
    ['0', '0'],
    ['0', '00'],
  ]) {
    const fields = lengths.map((length) => {
      return ['content-length', length] as const;
    });

    expect(await rawResetOverHTTP2(fixture.port, fields, ECHO_OVER_HTTP2)).toBe(
      http2Constants.NGHTTP2_PROTOCOL_ERROR
    );
  }

  expect(drawn).toEqual([]);
  expect(await bookOverHTTP2(fixture.port, { 'content-length': '0' })).toBe(200);
});

// spec 15.12; transcoding 10.1; RFC 9110 §8.6
test('resets over HTTP/2 the stream of a request whose Content-Length passes 2⁶³ − 1', async () => {
  await using fixture = await startSecureTranscoding();
  const drawn: string[] = [];

  fixture.memory.on('connection', (_, handle) => {
    drawn.push(handle);
  });

  for (const length of ['9223372036854775808', '9'.repeat(19), '00009223372036854775808']) {
    // * its body never comes: the gateway judges the length without an END_STREAM mismatch
    expect(
      await rawResetOverHTTP2(fixture.port, [['content-length', length]], {
        ...ECHO_OVER_HTTP2,
        isOpen: true,
      })
    ).toBe(http2Constants.NGHTTP2_PROTOCOL_ERROR);
  }

  expect(drawn).toEqual([]);
});

// spec 15.12
test('closes a kept-alive socket idle past headers timeout at its own listener without another response', async () => {
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      return createNodeServer(listener);
    },
    headersTimeout: 1_000,
  });
  const { read, socket } = await rawSocketOn(fixture.port);

  try {
    socket.write(`GET /v1/books/2 HTTP/1.1\r\nhost: 127.0.0.1:${String(fixture.port)}\r\n\r\n`);
    await expect
      .poll(() => {
        return read.text.endsWith('"title":"A tale"}');
      })
      .toBe(true);
    expect(read.text).toMatch(/^HTTP\/1\.1 200 /u);
    const answer = read.text;

    expectIdleEnd(await closedAfter(socket));
    expect(read.text).toBe(answer);
  } finally {
    socket.destroy();
  }
});

// spec 15.12
test('holds a kept-alive socket at its own listener to keep-alive timeout, and one silent from its open to headers timeout', async () => {
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      return createNodeServer(listener);
    },
    headersTimeout: 10_000,
    keepAliveTimeout: 1_000,
  });
  const kept = await rawSocketOn(fixture.port);
  const silent = await rawSocketOn(fixture.port);

  try {
    const staying = closedAfter(silent.socket, 4_500);

    kept.socket.write(
      `GET /v1/books/2 HTTP/1.1\r\nhost: 127.0.0.1:${String(fixture.port)}\r\n\r\n`
    );
    await expect
      .poll(() => {
        return kept.read.text.endsWith('"title":"A tale"}');
      })
      .toBe(true);
    const answer = kept.read.text;

    expectIdleEnd(await closedAfter(kept.socket));
    expect(kept.read.text).toBe(answer);
    expect(await staying).toBeUndefined();
  } finally {
    kept.socket.destroy();
    silent.socket.destroy();
  }
});

// spec 15.12
test('gives a head begun behind the answer to a call with a body its headers timeout at its own listener', async () => {
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      return createNodeServer(listener);
    },
    headersTimeout: 8_000,
    keepAliveTimeout: 1_000,
    timeout: 1_000,
  });
  const own = `127.0.0.1:${String(fixture.port)}`;
  const { read, socket } = await rawSocketOn(fixture.port);

  try {
    socket.write(
      `POST /api/Transcoding/hang HTTP/1.1\r\nhost: ${own}\r\ncontent-type: application/json\r\n` +
        'content-length: 2\r\n\r\n{}'
    );
    await expect
      .poll(() => {
        return fixture.counts.hanging;
      })
      .toBe(1);
    socket.write('GET /v1/books/2 HTTP');
    await expect
      .poll(() => {
        return statusesOf(read.text);
      })
      .toEqual(['504']);
    const answered = performance.now();

    await closedAfter(socket, 12_000);
    expect(statusesOf(read.text)).toEqual(['504', '408']);
    // past its keep-alive timeout, 15.12's 2 seconds, a platform's check and a second more, where Node
    // counts its headers timeout from the head's first byte, before that answer
    expect(performance.now() - answered).toBeGreaterThan(5_000);
  } finally {
    socket.destroy();
  }
});

// spec 15.12
test("ends an HTTP/2 session at its own listener that reads no request's head within headers timeout", async () => {
  await using fixture = await startSecureTranscoding({ headersTimeout: 1_000 });
  const ends = await idleEndsOverHTTP2(fixture.port, [Buffer.alloc(0), PREFACE_AND_SETTINGS]);

  for (const [index, elapsed] of ends.entries()) {
    expectIdleEnd(elapsed, `socket ${String(index)}`);
  }
});

test("refuses a route off its template's grammar, and listens once", async () => {
  await using fixture = await startTranscoding();
  const echo = HTTP_ROUTES.find((init) => {
    return init.procedure === TranscodingProcedures.echo;
  });

  if (echo === undefined) {
    throw new Error('no echo in the route table');
  }

  const crooked: IHttpRouteInit = { ...echo, routes: [{ method: 'GET', template: '/v1/{name' }] };
  const ownOf = (): IHTTPGateway => {
    return createHTTPGateway({
      createServer: (listener) => {
        return createNodeServer(listener);
      },
      routes: HTTP_ROUTES,
      transport: fixture.memory,
    });
  };

  // * a template off http.proto's grammar is refused as the gateway is built, naming its route
  expect(() => {
    return createHTTPGateway({ routes: [crooked], transport: fixture.memory });
  }).toThrow(new ProgrammerError("echo's route GET /v1/{name: a variable that does not close"));

  // one that listens on localhost, its loopbacks, listens once; one that listens on none stops at once
  await using gateway = ownOf();
  const listening = await gateway.start();

  await expect(gateway.start()).rejects.toThrow(new ProgrammerError('a gateway listens once'));
  expect(listening.address).toBe('localhost');
  expect((await send(listening.port, { method: 'GET', path: '/v1/books/2' })).status).toBe(200);

  // a port another listener holds: its listen fails, and it listens on none
  await using held = ownOf();
  const { port } = await held.start({ address: '127.0.0.1' });
  await using second = ownOf();

  await expect(second.start({ address: '127.0.0.1', port })).rejects.toMatchObject({
    code: 'EADDRINUSE',
  });
  await second.stop();

  await using never = ownOf();

  await never.stop();
});

test('refuses a route table of two routes of one method that tie, naming both', async () => {
  await using fixture = await startTranscoding();
  const echo = HTTP_ROUTES.find((init) => {
    return init.procedure === TranscodingProcedures.echo;
  });

  if (echo === undefined) {
    throw new Error('no echo in the route table');
  }

  const tying: IHttpRouteInit = {
    ...echo,
    routes: [{ method: 'GET', template: '/v1/books/{id}' }],
  };
  const beside: IHttpRouteInit = {
    ...echo,
    routes: [{ body: '*', method: 'POST', template: '/v1/books/{id}' }],
  };

  // * two tables built apart and joined: the tie no builder saw is refused as the gateway is built
  expect(() => {
    return createHTTPGateway({ routes: [...HTTP_ROUTES, tying], transport: fixture.memory });
  }).toThrow(
    new ProgrammerError("echo's route GET /v1/books/{id} ties getBook's route GET /v1/books/{name}")
  );

  // a route of another method at that template ties none
  await using gateway = createHTTPGateway({
    routes: [...HTTP_ROUTES, beside],
    transport: fixture.memory,
  });

  await gateway.stop();
});

// transcoding 3.9
test("refuses a gateway's routes for each route's own rules before a tie between two", async () => {
  await using fixture = await startTranscoding();
  const initOf = (procedure: IHttpRouteInit['procedure']): IHttpRouteInit => {
    const init = HTTP_ROUTES.find((each) => {
      return each.procedure === procedure;
    });

    if (init === undefined) {
      throw new Error('no such procedure in the route table');
    }

    return init;
  };
  const echo = initOf(TranscodingProcedures.echo);
  const p: IHttpRouteInit = { ...echo, routes: [{ method: 'GET', template: '/a' }] };
  const q: IHttpRouteInit = { ...echo, routes: [{ method: 'GET', template: '/a' }] };
  const r: IHttpRouteInit = {
    ...initOf(TranscodingProcedures.getBook),
    routes: [{ method: 'GET', template: '/a/**/b' }],
  };

  // * r's template breaks its own rule, after the tie of p and q: its rule is judged first
  expect(() => {
    return createHTTPGateway({ routes: [p, q, r], transport: fixture.memory });
  }).toThrow(new ProgrammerError("getBook's route GET /a/**/b: a ** that is not its last segment"));

  // without it, the tie is the refusal
  expect(() => {
    return createHTTPGateway({ routes: [p, q], transport: fixture.memory });
  }).toThrow(new ProgrammerError("echo's route GET /a ties echo's route GET /a"));
});

test('answers as the endpoint an application maps, and a caller of no address as local', async () => {
  await using fixture = await startTranscoding();
  const drawn: string[] = [];

  fixture.server.transport.on('connection', (...[, connectionHandle]) => {
    drawn.push(connectionHandle);
  });

  // * an application's server mounts it
  await using mounted = createHTTPGateway({ routes: HTTP_ROUTES, transport: fixture.memory });

  const application = createNodeServer((request, response) => {
    if (request.url === '/own') {
      response.end('its own');

      return;
    }

    // an exchange handed on with no remote address, as a test host's: its caller is local
    const handed: IHTTPRequestLike =
      request.headers['x-handed'] === 'local'
        ? (Object.create(request, { socket: { value: {} } }) as IHTTPRequestLike)
        : request;

    // ! where C#'s endpoint, its application's fallback, answers 404 path-unknown, a handler
    // gives back to its server each path it serves none of
    if (!mounted.listener(handed, response)) {
      response.writeHead(404);
      response.end("the application's own");
    }
  });

  await new Promise<void>((resolve) => {
    application.listen(0, '127.0.0.1', resolve);
  });

  try {
    const address = application.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const book = '{"name":"2","title":"A tale"}';

    expect((await send(port, { method: 'GET', path: '/own' })).body).toBe('its own');
    expect((await send(port, { method: 'GET', path: '/v1/books/2' })).body).toBe(book);
    expect(await send(port, { method: 'GET', path: '/nope' })).toMatchObject({
      body: "the application's own",
      status: 404,
    });
    expect(
      await send(port, { headers: { 'x-handed': 'local' }, method: 'GET', path: '/v1/books/2' })
    ).toMatchObject({ body: book, status: 200 });
    expect(drawn.at(-1)).toMatch(/^type=MEMORY;ip=local;/u);
  } finally {
    application.closeAllConnections();
    await new Promise((resolve) => {
      application.close(resolve);
    });
  }

  // one given no document serves none: its path goes back to the server it is mounted on
  const request: IHTTPRequestLike = {
    destroy: () => {},
    headers: {},
    httpVersion: '1.1',
    httpVersionMajor: 1,
    method: 'GET',
    on: () => {},
    rawHeaders: [],
    socket: {},
    url: '/openapi.json',
  };

  expect(mounted.listener(request, {} as IHTTPResponseLike)).toBe(false);
});

test('leaves to its host a path it serves none of, given a createServer or none', async () => {
  await using fixture = await startTranscoding();
  const book = '{"name":"2","title":"A tale"}';

  for (const given of [{}, { createServer: createNodeServer }]) {
    const how = 'createServer' in given ? 'given one' : 'given none';
    await using gateway = createHTTPGateway({
      ...given,
      routes: HTTP_ROUTES,
      transport: fixture.memory,
    });
    const claimed: boolean[] = [];
    const host = createNodeServer((request, response) => {
      const isClaimed = gateway.listener(request, response);

      claimed.push(isClaimed);

      if (!isClaimed) {
        response.writeHead(404);
        response.end("the application's own");
      }
    });

    await new Promise<void>((resolve) => {
      host.listen(0, '127.0.0.1', resolve);
    });

    try {
      const { port } = host.address() as AddressInfo;

      expect(await send(port, { method: 'GET', path: '/v1/books/2' }), how).toMatchObject({
        body: book,
        status: 200,
      });
      expect(await send(port, { method: 'GET', path: '/nope' }), how).toMatchObject({
        body: "the application's own",
        status: 404,
      });
      expect(claimed, how).toEqual([true, false]);
    } finally {
      host.closeAllConnections();
      await new Promise((resolve) => {
        host.close(resolve);
      });
    }

    // * the listener its start opens has no host behind it: it answers that path too
    const own = await gateway.start({ address: '127.0.0.1' });

    expect(await send(own.port, { method: 'GET', path: '/v1/books/2' }), how).toMatchObject({
      body: book,
      status: 200,
    });

    const unknown = await send(own.port, { method: 'GET', path: '/nope' });

    expect([unknown.status, unknown.headers['bead-refusal']], how).toEqual([
      404,
      HTTP_REFUSALS.PATH,
    ]);
  }
});

test('answers each request at the edges of its gates', async () => {
  await using fixture = await startTranscoding();
  const { port } = fixture;

  // * a field of a control character: what HTTP refuses of its own, unmarked, its body empty
  const bell = await exchanged(
    port,
    octetsOf(port, { lines: ['GET /v1/books/2 HTTP/1.1', 'x-other: a\u0007b'] })
  );

  expect([bell.status, bell.headers['bead-refusal'], bell.body]).toEqual([400, undefined, '']);

  // an absolute-form target: its path and query, its authority aside
  const absolute = await exchanged(
    port,
    octetsOf(port, {
      lines: [`GET http://127.0.0.1:${String(port)}/v1/books/2?revision=3 HTTP/1.1`],
    })
  );

  expect(absolute).toMatchObject({
    body: '{"name":"2","title":"A tale","pages":"3"}',
    status: 200,
  });

  // a range of application/* weighed below text/event-stream: a stream; a weight it cannot read is 1
  for (const accept of [
    'application/*;q=0.5, text/event-stream',
    'text/event-stream;q=x;level, application/json',
    'text/event-stream;q=;q=0.0001;q=2, application/json',
  ]) {
    const stream = opened(
      port,
      octetsOf(port, {
        body: '{}',
        lines: [
          'POST /api/Transcoding/watch HTTP/1.1',
          'content-type: application/json',
          `accept: ${accept}`,
        ],
      })
    );

    expect(await readUntil(stream, 'data: {}\n\n'), accept).toContain(
      'event: result\nid: 1\ndata: {}\n\n'
    );
    stream.destroy();
  }

  // a raw route's query of empty parameters alone binds nothing, a charset quoted and an identity encoding are taken
  for (const lines of [
    ['POST /api/Transcoding/raw?& HTTP/1.1', 'content-type: application/octet-stream'],
    [
      'POST /api/Transcoding/raw HTTP/1.1',
      'content-type: application/octet-stream; charset="UTF-8"',
      'content-encoding: identity',
    ],
  ]) {
    expect(await exchanged(port, octetsOf(port, { body: 'hi', lines }))).toMatchObject({
      body: 'hi',
      status: 200,
    });
  }

  // a call that hangs and one beside it of the same address: each held, then each let go
  const abort = new AbortController();
  const hanging = send(port, { body: '{}', path: '/api/Transcoding/hang', signal: abort.signal });

  hanging.catch(() => {});
  await until(() => {
    return fixture.counts.hanging === 1;
  });
  expect((await send(port, { body: '{"anInt32":2}', path: '/api/Transcoding/echo' })).body).toBe(
    '{"anInt32":2}'
  );
  abort.abort();
  await expect(hanging).rejects.toThrow();
  await until(() => {
    return fixture.counts.cancelled === 1;
  });
});

test('serves its document to a HEAD and to a preflight that asks for no field', async () => {
  await using fixture = await startTranscoding({ origins: [ORIGIN] });

  expect(await send(fixture.port, { method: 'HEAD', path: '/openapi.json' })).toMatchObject({
    body: '',
    headers: { 'content-length': String(Buffer.byteLength(OPENAPI_DOCUMENT)) },
    status: 200,
  });

  // a preflight from an origin it lists that asks for no field: GET and HEAD, authorization and any other
  expect(
    await send(fixture.port, {
      headers: { 'access-control-request-method': 'GET', origin: ORIGIN },
      method: 'OPTIONS',
      path: '/openapi.json',
    })
  ).toMatchObject({
    headers: {
      'access-control-allow-headers': 'authorization, *',
      'access-control-allow-methods': 'GET, HEAD',
    },
    status: 204,
  });
});

test('refuses a message that leaves a proto2 required field unset before calling its peer, and binds one set at its default', async () => {
  const schema = UninterpretedOption_NamePartSchema;
  await using memory = createMemoryTransportServer();
  await memory.start();
  await using gateway = createHTTPGateway({
    createServer: createNodeServer,
    routes: HTTP_ROUTES.filter((init) => {
      return init.procedure === TranscodingProcedures.raw;
    }).map((init) => {
      return {
        ...init,
        request: schema,
        procedure: { ...init.procedure, request: protoCodecOf(schema) },
      };
    }),
    transport: memory,
  });
  const reported = reportedBy(gateway);
  let connections = 0;
  const requests: number[][] = [];

  memory.on('connection', () => {
    connections += 1;
  });
  memory.on('message', ({ data }, connectionHandle) => {
    const envelope = readEnvelope(bytesOf(data), {
      failures: SERVER_FAILURES,
      maximumEnvelopeBytes: LIMIT_DEFAULTS.maximumEnvelopeBytes,
    });

    if (envelope?.kind !== EnvelopeKind.REQUEST) {
      return;
    }

    requests.push([...envelope.payload]);
    void memory.send(
      {
        data: writeEnvelope({
          header: { callId: envelope.header.callId, kind: EnvelopeKind.RESULT },
          kind: EnvelopeKind.RESULT,
          payload: new TextEncoder().encode('ok'),
        }),
      },
      connectionHandle
    );
  });
  const { port } = await gateway.start({ address: '127.0.0.1' });
  const missing = await send(port, { body: '{}', path: '/api/Transcoding/raw' });

  // * step 4 of transcoding 5.2: the client's own request, 400, at the first field unset by number
  expect(missing.status).toBe(400);
  expect(missing.headers['content-type']).toBe('application/problem+json');
  expect(missing.headers['bead-refusal']).toBeUndefined();
  expect(missing.body).toBe(
    '{"code":50,"detail":"a required field unset","pointer":"#/namePart","scope":"protocol","status":400,"title":"PAYLOAD_UNDECODABLE","type":"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE"}'
  );
  expect(reported).toEqual([]);
  expect(connections).toBe(0);
  expect(requests).toEqual([]);

  for (const body of [
    '{"namePart":"Ada","isExtension":false}',
    '{"namePart":"","isExtension":false}',
  ]) {
    const answered = await send(port, { body, path: '/api/Transcoding/raw' });

    expect(answered.status).toBe(200);
    expect(answered.headers['content-type']).toBe('application/octet-stream');
    expect(answered.headers['bead-refusal']).toBeUndefined();
    expect(answered.body).toBe('ok');
  }
  expect(requests).toEqual([
    [10, 3, 65, 100, 97, 16, 0],
    [10, 0, 16, 0],
  ]);
  expect(connections).toBe(2);
  expect(reported).toEqual([]);
  await until(() => {
    return memory.clients.length === 0;
  });
});

test('answers 502 to a result that leaves a required field unset, and reports it', async () => {
  // * the bytes its server echoes, `10 01`, a Needs of a count and no name (spec 17.9.7)
  await using fixture = await startTranscoding({
    routes: HTTP_ROUTES.map((init) => {
      return init.procedure === TranscodingProcedures.raw
        ? {
            ...init,
            procedure: { ...init.procedure, result: protoCodecOf(NeedsSchema) },
            result: NeedsSchema,
          }
        : init;
    }),
  });
  const reported = reportedBy(fixture.gateway);
  const answered = await send(fixture.port, {
    body: '\u0010\u0001',
    headers: { 'content-type': 'application/octet-stream' },
    path: '/api/Transcoding/raw',
  });

  expect(answered).toMatchObject({
    body: '{"code":50,"scope":"protocol","status":502,"title":"PAYLOAD_UNDECODABLE","type":"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE"}',
    status: 502,
  });
  expect(reported).toEqual(['a required field unset']);
});

test("writes an event's data through the runtime reader, its records checked", async () => {
  await using memory = createMemoryTransportServer();
  await memory.start();
  await using gateway = createHTTPGateway({
    createServer: createNodeServer,
    routes: HTTP_ROUTES.map((init) => {
      return init.procedure === TranscodingProcedures.watch
        ? {
            ...init,
            notification: EdgesSchema,
            procedure: { ...init.procedure, notification: protoCodecOf(EdgesSchema) },
          }
        : init;
    }),
    transport: memory,
  });
  const reported = reportedBy(gateway);
  // * `at`, a message, as a varint: protobuf-es reads it, an empty Timestamp, and 17.9.5 refuses it
  const unchecked = new Uint8Array([8, 0]);

  expect(fromBinary(EdgesSchema, unchecked).at).toBeDefined();
  memory.on('message', ({ data }, connectionHandle) => {
    const envelope = readEnvelope(bytesOf(data), {
      failures: SERVER_FAILURES,
      maximumEnvelopeBytes: LIMIT_DEFAULTS.maximumEnvelopeBytes,
    });

    if (envelope?.kind !== EnvelopeKind.REQUEST) {
      return;
    }

    const { callId } = envelope.header;

    void memory.send(
      {
        data: writeEnvelope({
          header: { callId, kind: EnvelopeKind.RESULT },
          kind: EnvelopeKind.RESULT,
          payload: new Uint8Array(),
        }),
      },
      connectionHandle
    );

    for (const payload of [new Uint8Array([0x70, 1]), unchecked]) {
      void memory.send(
        {
          data: writeEnvelope({
            header: { callId, kind: EnvelopeKind.NOTIFICATION },
            kind: EnvelopeKind.NOTIFICATION,
            payload,
          }),
        },
        connectionHandle
      );
    }
  });
  const { port } = await gateway.start({ address: '127.0.0.1' });
  const answered = await send(port, {
    body: '{}',
    headers: { accept: 'text/event-stream' },
    path: '/api/Transcoding/watch',
  });

  expect(answered.status).toBe(200);
  expect(answered.body).toBe(
    'event: result\nid: 1\ndata: {}\n\nid: 2\ndata: {"ints":[1]}\n\nevent: failure\nid: 3\ndata: {"code":50,"scope":"protocol","status":502,"title":"PAYLOAD_UNDECODABLE","type":"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE"}\n\n'
  );
  expect(reported).toHaveLength(1);
  await until(() => {
    return memory.clients.length === 0;
  });
});

test('reports one send-bound drop when consecutive stream frames exceed the bound', async () => {
  await using memory = createMemoryTransportServer();
  await memory.start();
  await using gateway = createHTTPGateway({
    createServer: createNodeServer,
    heartbeat: Infinity,
    maximumUnsentBytes: 1,
    routes: HTTP_ROUTES.map((init) => {
      return init.procedure === TranscodingProcedures.watch
        ? {
            ...init,
            result: 'json',
            notification: 'json',
            procedure: {
              ...init.procedure,
              result: TranscodingProcedures.json.result,
              notification: TranscodingProcedures.json.result,
            },
          }
        : init;
    }),
    transport: memory,
  });
  const reported = reportedBy(gateway);
  let requests = 0;
  let frames = 0;
  memory.on('message', ({ data }, connectionHandle) => {
    const envelope = readEnvelope(bytesOf(data), {
      failures: SERVER_FAILURES,
      maximumEnvelopeBytes: LIMIT_DEFAULTS.maximumEnvelopeBytes,
    });
    if (envelope?.kind !== EnvelopeKind.REQUEST) {
      return;
    }
    requests += 1;
    const { callId } = envelope.header;
    void memory.send(
      {
        data: writeEnvelope({
          header: { callId, kind: EnvelopeKind.RESULT },
          kind: EnvelopeKind.RESULT,
          payload: new TextEncoder().encode('{}'),
        }),
      },
      connectionHandle
    );
    frames += 1;
    for (let index = 0; index < 3; index += 1) {
      void memory.send(
        {
          data: writeEnvelope({
            header: { callId, kind: EnvelopeKind.NOTIFICATION },
            kind: EnvelopeKind.NOTIFICATION,
            payload: new TextEncoder().encode('{"value":1}'),
          }),
        },
        connectionHandle
      );
      frames += 1;
    }
    void memory.send(
      {
        data: writeEnvelope({
          failure: SERVER_FAILURES.sessionRequired,
          header: { callId, kind: EnvelopeKind.FAILURE },
          kind: EnvelopeKind.FAILURE,
        }),
      },
      connectionHandle
    );
    frames += 1;
  });
  const { port } = await gateway.start({ address: '127.0.0.1' });
  const received = await receivedOn(
    port,
    octetsOf(port, {
      body: '{}',
      lines: [
        'POST /api/Transcoding/watch HTTP/1.1',
        'content-type: application/json',
        'accept: text/event-stream',
      ],
    })
  );
  await until(() => {
    return memory.clients.length === 0;
  });
  expect(received).toBe(0);
  expect(requests).toBe(1);
  expect(frames).toBe(5);
  expect(reported).toEqual(['the response is dropped: maximumUnsentBytes 1 byte']);
});

test('writes native JSON results and notifications in stream order', async () => {
  await using memory = createMemoryTransportServer();
  await memory.start();
  await using gateway = createHTTPGateway({
    createServer: createNodeServer,
    heartbeat: Infinity,
    routes: HTTP_ROUTES.map((init) => {
      return init.procedure === TranscodingProcedures.watch
        ? {
            ...init,
            result: 'json',
            notification: 'json',
            procedure: {
              ...init.procedure,
              result: TranscodingProcedures.json.result,
              notification: TranscodingProcedures.json.result,
            },
          }
        : init;
    }),
    transport: memory,
  });
  const reported = reportedBy(gateway);
  const result = '{"label":"Été","count":1.00}';
  const notification = '["雪",null,true]';
  let requests = 0;

  memory.on('message', ({ data }, connectionHandle) => {
    const envelope = readEnvelope(bytesOf(data), {
      failures: SERVER_FAILURES,
      maximumEnvelopeBytes: LIMIT_DEFAULTS.maximumEnvelopeBytes,
    });

    if (envelope?.kind !== EnvelopeKind.REQUEST) {
      return;
    }

    requests += 1;
    const { callId } = envelope.header;

    for (const outgoing of [
      {
        header: { callId, kind: EnvelopeKind.RESULT },
        kind: EnvelopeKind.RESULT,
        payload: new TextEncoder().encode(result),
      },
      {
        header: { callId, kind: EnvelopeKind.NOTIFICATION },
        kind: EnvelopeKind.NOTIFICATION,
        payload: new TextEncoder().encode(notification),
      },
    ] as const) {
      void memory.send(
        {
          data: writeEnvelope(outgoing),
        },
        connectionHandle
      );
    }
    void memory.send(
      {
        data: writeEnvelope({
          failure: SERVER_FAILURES.sessionRequired,
          header: { callId, kind: EnvelopeKind.FAILURE },
          kind: EnvelopeKind.FAILURE,
        }),
      },
      connectionHandle
    );
  });
  const { port } = await gateway.start({ address: '127.0.0.1' });
  const answered = await send(port, {
    body: '{}',
    headers: { accept: 'text/event-stream' },
    path: '/api/Transcoding/watch',
  });
  const prefix = `event: result\nid: 1\ndata: ${result}\n\nid: 2\ndata: ${notification}\n\nevent: failure\nid: 3\ndata: `;

  expect(answered.status).toBe(200);
  expect(answered.headers['content-type']).toBe('text/event-stream');
  expect(answered.headers['bead-refusal']).toBeUndefined();
  expect(answered.body.slice(0, prefix.length)).toBe(prefix);
  expect(JSON.parse(answered.body.slice(prefix.length).trim())).toMatchObject({
    scope: 'protocol',
    status: 401,
    title: 'SESSION_REQUIRED',
  });
  expect(requests).toBe(1);
  expect(reported).toEqual([]);
  await until(() => {
    return memory.clients.length === 0;
  });
});

test('ends a stream whose notification its stock library refuses with 502 as its last event', async () => {
  // * ticks' notification told it is an Edges: a Tick's remaining, field 1 a varint, where an Edges' at is a message
  await using fixture = await startTranscoding({
    routes: HTTP_ROUTES.map((init) => {
      return init.procedure === TranscodingProcedures.ticks
        ? {
            ...init,
            notification: EdgesSchema,
            procedure: { ...init.procedure, notification: TranscodingProcedures.echoEdges.result },
          }
        : init;
    }),
  });
  const reported = reportedBy(fixture.gateway);
  const ticks = await send(fixture.port, {
    body: '{"from":2}',
    headers: { accept: 'text/event-stream' },
    path: '/api/Transcoding/ticks',
  });
  const begun =
    'event: result\nid: 1\ndata: {"ticks":2}\n\nevent: failure\nid: 2\ndata: {"code":50,"scope":"protocol","status":502,"title":"PAYLOAD_UNDECODABLE","type":"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE"}\n\n';

  expect(ticks.status).toBe(200);
  expect(ticks.body.slice(0, begun.length)).toBe(begun);
  expect(reported).toHaveLength(1);
});

// transcoding 10.2
test('reads a held body past its grace while its bytes keep its minimum rate', async () => {
  const reading = Promise.withResolvers<void>();
  const clock = createTestClock();
  await using fixture = await startTranscoding({
    bodyGracePeriod: 50,
    clock,
    minimumBodyBytesPerSecond: 1,
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        request.on('data', () => {
          reading.resolve();
        });
        listener(request, response);
      });
    },
  });
  const reported = reportedBy(fixture.gateway);
  const socket = opened(
    fixture.port,
    octetsOf(fixture.port, {
      lines: [
        'POST /api/Transcoding/echo HTTP/1.1',
        'content-type: application/json',
        'content-length: 2',
      ],
    }) + '{'
  );

  try {
    await reading.promise;
    // past its grace, and before the second its first byte is due in
    await clock.tickAsync(200);

    expect(fixture.memory.clients).toHaveLength(0);
    socket.write('}');
    const answered = await readUntil(socket, '\r\n\r\n{}');

    expect(answered).toMatch(/^HTTP\/1\.1 200 /u);
    expect(answered).toContain('content-type: application/json\r\n');
    expect(answered.endsWith('\r\n\r\n{}')).toBe(true);
    expect(reported).toEqual([]);
    await until(() => {
      return fixture.memory.clients.length === 0;
    });
  } finally {
    socket.destroy();
  }
});

test('ignores request callbacks after its body settles', async () => {
  let late = 0;
  await using fixture = await startTranscoding({
    bodyBytesBudget: 2,
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        request.on('end', () => {
          // * a mounted request can deliver callbacks after the body end.
          queueMicrotask(() => {
            if (late < 2) {
              late += 1;
              request.emit('data', Buffer.from('extra'));
              request.emit('error', new Error('a body callback after settlement'));
            }
          });
        });
        listener(request, response);
      });
    },
  });
  const reported = reportedBy(fixture.gateway);

  for (let request = 0; request < 2; request += 1) {
    const answered = await send(fixture.port, { body: '{}', path: '/api/Transcoding/echo' });

    expect(answered.status).toBe(200);
    expect(answered.body).toBe('{}');
    expect(answered.headers['bead-refusal']).toBeUndefined();
  }

  const refused = await send(fixture.port, { body: ' {}', path: '/api/Transcoding/echo' });

  expect(refused.status).toBe(503);
  expect(refused.headers['bead-refusal']).toBe('busy');
  expect(JSON.parse(refused.body)).toEqual({
    detail: 'the bodies under way hold bodyBytesBudget',
    status: 503,
    title: 'Service Unavailable',
    type: 'about:blank',
  });
  expect(late).toBe(2);
  expect(reported).toEqual([]);
  await until(() => {
    return fixture.memory.clients.length === 0;
  });
});

test('leaves a response whose application sends its headers before the gateway answers', async () => {
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        response.writeHead(202, { 'x-mounted': 'yes' });
        listener(request, response);
      });
    },
  });
  const reported = reportedBy(fixture.gateway);
  let drawn = 0;

  fixture.memory.on('connection', () => {
    drawn += 1;
  });
  const answered = await send(fixture.port, { method: 'GET', path: '/v1/books/2' });

  expect(answered.status).toBe(202);
  expect(answered.headers['x-mounted']).toBe('yes');
  expect(answered.headers['content-type']).toBeUndefined();
  expect(answered.body).toBe('');
  expect(drawn).toBe(1);
  expect(reported).toEqual([]);
  await until(() => {
    return fixture.memory.clients.length === 0;
  });
});

test("drops a notification while an unreadable notification holds its stream's end before the result", async () => {
  await using memory = createMemoryTransportServer();
  await memory.start();
  await using gateway = createHTTPGateway({
    createServer: createNodeServer,
    routes: HTTP_ROUTES.map((init) => {
      return init.procedure === TranscodingProcedures.watch
        ? {
            ...init,
            notification: EdgesSchema,
            procedure: { ...init.procedure, notification: TranscodingProcedures.echoEdges.result },
          }
        : init;
    }),
    transport: memory,
    window: 2,
  });
  const reported = reportedBy(gateway);
  let requests = 0;

  memory.on('message', ({ data }, connectionHandle) => {
    const envelope = readEnvelope(bytesOf(data), {
      failures: SERVER_FAILURES,
      maximumEnvelopeBytes: LIMIT_DEFAULTS.maximumEnvelopeBytes,
    });

    if (envelope?.kind !== EnvelopeKind.REQUEST) {
      return;
    }

    requests += 1;
    const { callId } = envelope.header;

    // * both callbacks precede the result: the first holds the end, the second must drop.
    for (const payload of [new Uint8Array([8, 1]), new Uint8Array()]) {
      void memory.send(
        {
          data: writeEnvelope({
            header: { callId, kind: EnvelopeKind.NOTIFICATION },
            kind: EnvelopeKind.NOTIFICATION,
            payload,
          }),
        },
        connectionHandle
      );
    }
    void memory.send(
      {
        data: writeEnvelope({
          header: { callId, kind: EnvelopeKind.RESULT },
          kind: EnvelopeKind.RESULT,
          payload: new Uint8Array(),
        }),
      },
      connectionHandle
    );
  });
  const { port } = await gateway.start({ address: '127.0.0.1' });
  const answered = await send(port, {
    body: '{}',
    headers: { accept: 'text/event-stream' },
    path: '/api/Transcoding/watch',
  });

  expect(answered.status).toBe(200);
  expect(answered.headers['content-type']).toBe('text/event-stream');
  expect(answered.body).toBe(
    'event: result\nid: 1\ndata: {}\n\nevent: failure\nid: 2\ndata: {"code":50,"scope":"protocol","status":502,"title":"PAYLOAD_UNDECODABLE","type":"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE"}\n\n'
  );
  expect(requests).toBe(1);
  expect(reported).toHaveLength(1);
  await until(() => {
    return memory.clients.length === 0;
  });
});

test('drops a late notification after an unreadable notification starts ending its stream', async () => {
  const firstWritten = Promise.withResolvers<void>();
  const chunks: string[] = [];
  await using fixture = await startTranscoding({
    window: 1,
    routes: HTTP_ROUTES.map((init) => {
      return init.procedure === TranscodingProcedures.watch
        ? {
            ...init,
            notification: EdgesSchema,
            procedure: { ...init.procedure, notification: TranscodingProcedures.echoEdges.result },
          }
        : init;
    }),
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        const write = response.write.bind(response);

        response.write = (
          chunk: Uint8Array,
          done?: BufferEncoding | ((error?: Error | null) => void)
        ): boolean => {
          chunks.push(new TextDecoder().decode(chunk));
          firstWritten.resolve();

          return write(chunk, typeof done === 'function' ? done : undefined);
        };
        listener(request, response);
      });
    },
  });
  const reported = reportedBy(fixture.gateway);
  const answering = send(fixture.port, {
    body: '{}',
    headers: { accept: 'text/event-stream' },
    path: '/api/Transcoding/watch',
  });

  await firstWritten.promise;
  await fixture.watched(1);
  const answered = await answering;

  await fixture.watched(0);
  expect(answered.status).toBe(200);
  expect(answered.body).toBe(
    'event: result\nid: 1\ndata: {}\n\nevent: failure\nid: 2\ndata: {"code":50,"scope":"protocol","status":502,"title":"PAYLOAD_UNDECODABLE","type":"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE"}\n\n'
  );
  expect(chunks).toHaveLength(2);
  expect(reported).toHaveLength(1);
  await until(() => {
    return fixture.memory.clients.length === 0;
  });
});

test('waits for a stream response to drain before writing its next event', async () => {
  const waiting = Promise.withResolvers<void>();
  const chunks: string[] = [];
  let drain: (() => void) | undefined;
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        const write = response.write.bind(response);

        response.write = (
          chunk: Uint8Array,
          done?: BufferEncoding | ((error?: Error | null) => void)
        ): boolean => {
          chunks.push(new TextDecoder().decode(chunk));
          const isTaken =
            chunks.length === 1
              ? write(chunk, () => {
                  waiting.resolve();
                })
              : write(chunk, typeof done === 'function' ? done : undefined);

          if (chunks.length === 1) {
            drain = () => {
              response.emit('drain');
            };
            return false;
          }

          return isTaken;
        };
        listener(request, response);
      });
    },
  });
  const reported = reportedBy(fixture.gateway);
  const socket = opened(
    fixture.port,
    octetsOf(fixture.port, {
      body: '{}',
      lines: [
        'POST /api/Transcoding/watch HTTP/1.1',
        'content-type: application/json',
        'accept: text/event-stream',
      ],
    })
  );

  try {
    await waiting.promise;
    const notifying = fixture.watched(2);

    expect(chunks).toEqual(['event: result\nid: 1\ndata: {}\n\n']);
    expect(drain).toBeDefined();
    drain?.();
    await notifying;
    await until(() => {
      return chunks.length === 2;
    });
    expect(chunks).toEqual([
      'event: result\nid: 1\ndata: {}\n\n',
      'id: 2\ndata: {"remaining":2}\n\n',
    ]);
    expect(reported).toEqual([]);
  } finally {
    socket.destroy();
  }
});

test('settles every held write once its response drains', async () => {
  const waiting = Promise.withResolvers<void>();
  const chunks: string[] = [];
  let drain: (() => void) | undefined;
  await using fixture = await startTranscoding({
    window: 2,
    heartbeat: Infinity,
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        const write = response.write.bind(response);

        response.write = (
          chunk: Uint8Array,
          done?: BufferEncoding | ((error?: Error | null) => void)
        ): boolean => {
          chunks.push(new TextDecoder().decode(chunk));
          const isTaken =
            chunks.length === 1
              ? write(chunk, () => {
                  waiting.resolve();
                })
              : write(chunk, typeof done === 'function' ? done : undefined);

          if (chunks.length === 1) {
            drain = () => {
              response.emit('drain');
            };
            return false;
          }

          return isTaken;
        };
        listener(request, response);
      });
    },
  });
  const credited = Promise.withResolvers<void>();
  fixture.server.router.on('debug', ({ header }) => {
    if (header.kind === EnvelopeKind.CREDIT && header.creditEnd >= 4) {
      credited.resolve();
    }
  });
  const reported = reportedBy(fixture.gateway);
  const socket = opened(
    fixture.port,
    octetsOf(fixture.port, {
      body: '{}',
      lines: [
        'POST /api/Transcoding/watch HTTP/1.1',
        'content-type: application/json',
        'accept: text/event-stream',
      ],
    })
  );

  try {
    await waiting.promise;
    const notifying = Promise.all([fixture.watched(2), fixture.watched(1)]);
    await notifying;
    await new Promise(setImmediate);

    expect(chunks).toEqual(['event: result\nid: 1\ndata: {}\n\n']);
    expect(drain).toBeDefined();
    drain?.();
    await credited.promise;
    expect(chunks).toEqual([
      'event: result\nid: 1\ndata: {}\n\n',
      'id: 2\ndata: {"remaining":2}\n\n',
      'id: 3\ndata: {"remaining":1}\n\n',
    ]);
    expect(reported).toEqual([]);
  } finally {
    socket.destroy();
  }
});

test('ignores a late write callback while the next stream write waits for its own completion', async () => {
  const chunks: string[] = [];
  const callbacks: ((error?: Error | null) => void)[] = [];
  const written = Array.from({ length: 3 }, () => {
    return Promise.withResolvers<void>();
  });
  let drain: (() => void) | undefined;
  await using fixture = await startTranscoding({
    window: 2,
    heartbeat: Infinity,
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        const write = response.write.bind(response);

        drain = () => {
          response.emit('drain');
        };
        response.write = (
          chunk: Uint8Array,
          done?: BufferEncoding | ((error?: Error | null) => void)
        ): boolean => {
          const index = chunks.length;

          chunks.push(new TextDecoder().decode(chunk));
          if (typeof done === 'function') {
            callbacks.push(done);
          }
          write(chunk, () => {
            written[index]?.resolve();
          });

          return false;
        };
        listener(request, response);
      });
    },
  });
  const credited = Promise.withResolvers<void>();
  fixture.server.router.on('debug', ({ header }) => {
    if (header.kind === EnvelopeKind.CREDIT && header.creditEnd >= 4) {
      credited.resolve();
    }
  });
  const reported = reportedBy(fixture.gateway);
  const socket = opened(
    fixture.port,
    octetsOf(fixture.port, {
      body: '{}',
      lines: [
        'POST /api/Transcoding/watch HTTP/1.1',
        'content-type: application/json',
        'accept: text/event-stream',
      ],
    })
  );

  try {
    await written[0]?.promise;
    await Promise.all([fixture.watched(2), fixture.watched(1)]);
    expect(callbacks).toHaveLength(1);
    expect(chunks).toEqual(['event: result\nid: 1\ndata: {}\n\n']);
    drain?.();
    await written[1]?.promise;

    expect(callbacks).toHaveLength(2);
    callbacks[0]?.(new Error('the first write completed late'));
    await new Promise(setImmediate);

    expect(chunks).toEqual([
      'event: result\nid: 1\ndata: {}\n\n',
      'id: 2\ndata: {"remaining":2}\n\n',
    ]);
    callbacks[1]?.();
    await written[2]?.promise;

    expect(callbacks).toHaveLength(3);
    callbacks[2]?.();
    await credited.promise;
    expect(chunks).toEqual([
      'event: result\nid: 1\ndata: {}\n\n',
      'id: 2\ndata: {"remaining":2}\n\n',
      'id: 3\ndata: {"remaining":1}\n\n',
    ]);
    expect(reported).toEqual([]);
  } finally {
    socket.destroy();
  }
});

test('releases a stream closed while its response waits for drainage', async () => {
  const waiting = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const chunks: string[] = [];
  const clock = createTestClock();
  await using fixture = await startTranscoding({
    clock,
    heartbeat: 1_000,
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        const write = response.write.bind(response);
        response.once('close', () => {
          released.resolve();
        });
        response.write = (chunk: Uint8Array): boolean => {
          chunks.push(new TextDecoder().decode(chunk));
          write(chunk);
          waiting.resolve();

          return false;
        };
        listener(request, response);
      });
    },
  });
  const reported = reportedBy(fixture.gateway);
  const socket = opened(
    fixture.port,
    octetsOf(fixture.port, {
      body: '{}',
      lines: [
        'POST /api/Transcoding/watch HTTP/1.1',
        'content-type: application/json',
        'accept: text/event-stream',
      ],
    })
  );

  try {
    await waiting.promise;
    socket.destroy();
    await released.promise;
    await until(() => {
      return fixture.memory.clients.length === 0;
    });
    await fixture.watched(2);
    await clock.tickAsync(1_000);

    expect(chunks).toEqual(['event: result\nid: 1\ndata: {}\n\n']);
    expect(reported).toEqual([]);
  } finally {
    socket.destroy();
  }
});

test('writes a comment on a quiet stream each heartbeat on its clock, and drops one past maximumUnsentBytes', async () => {
  const watch = {
    body: '{}',
    lines: [
      'POST /api/Transcoding/watch HTTP/1.1',
      'content-type: application/json',
      'accept: text/event-stream',
    ],
  };

  {
    const clock = createTestClock();
    await using fixture = await startTranscoding({ clock, heartbeat: 1_000 });
    const stream = opened(fixture.port, octetsOf(fixture.port, watch));

    await readUntil(stream, 'data: {}\n\n');

    // * nothing written for a heartbeat: a comment, which no EventSource dispatches
    const comment = readUntil(stream, ':\n\r\n');

    await clock.tickAsync(1_000);
    expect((await comment).endsWith(':\n\r\n')).toBe(true);
    stream.destroy();
  }

  // a stream's write past what its response may hold unsent: dropped, its socket aborted, nothing written
  await using bounded = await startTranscoding({ maximumUnsentBytes: 1 });
  const reported = reportedBy(bounded.gateway);
  expect(await receivedOn(bounded.port, octetsOf(bounded.port, watch))).toBe(0);
  expect(reported).toEqual(['the response is dropped: maximumUnsentBytes 1 byte']);
});

// transcoding 10.2
test('drops a response its reader leaves unread past its deadline, reported', async () => {
  for (const kind of ['answer', 'problem', 'document', 'event']) {
    const closed = Promise.withResolvers<void>();
    const chunks: Uint8Array[] = [];
    const statuses: number[] = [];
    let requests = 0;
    await using fixture = await startTranscoding({
      heartbeat: Infinity,
      maximumExchanges: 1,
      maximumConnections: 1,
      minimumSendBytesPerSecond: 1_000_000,
      sendGracePeriod: 1,
      createServer: (listener) => {
        return createNodeServer((request, response) => {
          requests += 1;
          if (requests > 1) {
            listener(request, response);
            return;
          }
          Object.defineProperty(response, 'writableLength', {
            get: () => {
              return chunks.length === 0 ? 0 : 1;
            },
          });
          response.write = (chunk: Uint8Array): boolean => {
            statuses.push(response.statusCode);
            chunks.push(chunk);
            return false;
          };
          response.once('close', () => {
            closed.resolve();
          });
          listener(request, response);
        });
      },
    });
    const reported = reportedBy(fixture.gateway);
    const path =
      kind === 'problem'
        ? '/missing'
        : kind === 'document'
          ? '/openapi.json'
          : kind === 'event'
            ? '/api/Transcoding/watch'
            : '/api/Transcoding/echo';
    const hasBody = kind === 'answer' || kind === 'event';
    // * no release competes with the deadline: the write stays held until its socket is aborted.
    const received = receivedOn(
      fixture.port,
      octetsOf(fixture.port, {
        ...(hasBody ? { body: '{}' } : {}),
        lines: [
          (hasBody ? 'POST ' : 'GET ') + path + ' HTTP/1.1',
          ...(hasBody ? ['content-type: application/json'] : []),
          ...(kind === 'event' ? ['accept: text/event-stream'] : []),
        ],
      })
    );
    await closed.promise;
    expect(await received).toBe(0);
    await until(() => {
      return fixture.memory.clients.length === 0;
    });
    await fixture.watched(2);
    expect(chunks).toHaveLength(1);
    expect(statuses).toEqual([kind === 'problem' ? 404 : 200]);
    expect(chunks[0]?.length).toBeGreaterThan(0);
    if (kind === 'event') {
      const probe = opened(
        fixture.port,
        octetsOf(fixture.port, {
          body: '{}',
          lines: [
            'POST /api/Transcoding/watch HTTP/1.1',
            'content-type: application/json',
            'accept: text/event-stream',
          ],
        })
      );
      try {
        await readUntil(probe, 'data: {}\n\n');
      } finally {
        probe.destroy();
      }
    } else {
      expect((await send(fixture.port, { path: '/api/Transcoding/echo', body: '{}' })).status).toBe(
        200
      );
    }
    await until(() => {
      return fixture.memory.clients.length === 0;
    });
    expect(reported).toEqual([
      'the response is dropped: minimumSendBytesPerSecond 1000000 after sendGracePeriod 1ms',
    ]);
  }
});

// RFC 9113 §8.1
test('resets over HTTP/2 the stream of an answer and of an event its reader leaves unread past its deadline, INTERNAL_ERROR', async () => {
  await using fixture = await startSecureTranscoding({
    minimumSendBytesPerSecond: 1_000_000,
    sendGracePeriod: 200,
  });
  const reported = reportedBy(fixture.gateway);
  // ! a window of 0: its reader takes no byte of a body, whatever the platform's buffers hold
  const session = connectHTTP2(`https://127.0.0.1:${String(fixture.port)}`, {
    ca: TLS_FIXTURE.cert,
    settings: { initialWindowSize: 0 },
  });

  session.on('error', () => {});

  try {
    for (const path of ['echo', 'watch']) {
      const stream = session.request({
        ':method': 'POST',
        ':path': `/api/Transcoding/${path}`,
        'content-type': 'application/json',
        ...(path === 'watch' ? { accept: 'text/event-stream' } : {}),
      });
      const read = { hasEnded: false, hasFailed: false };

      stream.on('data', () => {});
      stream.on('end', () => {
        read.hasEnded = true;
      });
      stream.on('error', () => {
        read.hasFailed = true;
      });
      stream.end('{}');
      await until(() => {
        return stream.closed;
      });
      // * its read fails: `NO_ERROR` would end it as a whole answer does
      expect([path, stream.rstCode, read.hasFailed, read.hasEnded]).toEqual([
        path,
        http2Constants.NGHTTP2_INTERNAL_ERROR,
        true,
        false,
      ]);
    }
  } finally {
    session.destroy();
  }
  expect(reported).toEqual(
    Array.from({ length: 2 }, () => {
      return 'the response is dropped: minimumSendBytesPerSecond 1000000 after sendGracePeriod 200ms';
    })
  );
});

// spec 15.12; transcoding 10.2; RFC 9113 §6.9.1
test("resets over HTTP/2 the response left unread past its deadline, and keeps one that waits behind it for their session's window", async () => {
  // a slice of the document takes 2.2 s at the rate, and the echo of 20,000 characters 0.7 s
  await using fixture = await startSecureTranscoding({
    document: ' '.repeat(1_048_576),
    minimumSendBytesPerSecond: 30_000,
    sendGracePeriod: 200,
  });
  const reported = reportedBy(fixture.gateway);

  // ! its streams' windows are wide, so what holds a response is its session's, 65,535 octets
  await using raw = await rawSessionOverHTTP2(fixture.port, { initialWindowSize: 8 * 1_048_576 });

  raw.request(1, { method: 'GET', path: '/openapi.json' });
  await raw.until((frames) => {
    return bodyOctetsOf(frames, 1) === 65_535;
  }, 5_000);
  raw.request(3, {
    body: new TextEncoder().encode(JSON.stringify({ aString: 'a'.repeat(20_000) })),
    fields: [['content-type', 'application/json']],
    path: '/api/Transcoding/echo',
  });
  await raw.until((frames) => {
    return streamEndOf(frames, 1).reset !== undefined || streamEndOf(frames, 3).reset !== undefined;
  }, 8_000);
  expect([streamEndOf(raw.frames, 1).reset, streamEndOf(raw.frames, 3).reset]).toEqual([
    http2Constants.NGHTTP2_INTERNAL_ERROR,
    undefined,
  ]);

  // its client gives the window back, and the second is read whole
  raw.widen(0, 65_535);
  await raw.until((frames) => {
    return streamEndOf(frames, 3).isWhole;
  }, 5_000);
  expect(bodyOctetsOf(raw.frames, 3)).toBeGreaterThan(20_000);
  expect(reported).toEqual([
    'the response is dropped: minimumSendBytesPerSecond 30000 after sendGracePeriod 200ms',
  ]);
});

// spec 15.12; RFC 9113 §8.1.1
test('sends no 100 over HTTP/2 to a request whose content-length is 0, answers it once its stream ends, and makes no call for one whose octets come', async () => {
  test.setTimeout(20_000);
  await using fixture = await startTranscoding({
    bodyGracePeriod: 5_000,
    createServer: (listener) => {
      return createHTTP2Server((request, response) => {
        listener(request, response);
      });
    },
  });
  let connections = 0;
  fixture.memory.on('connection', () => {
    connections += 1;
  });

  for (const body of [Buffer.alloc(0), Buffer.from('hello')]) {
    await using raw = await rawSessionOverHTTP2(fixture.port, { cleartext: true });
    raw.request(1, {
      fields: [
        ['content-type', 'application/octet-stream'],
        ['content-length', '0'],
        ['expect', '100-continue'],
      ],
      isOpen: true,
      path: '/api/Transcoding/raw',
    });

    if (body.length === 0) {
      await sleep(1_500);
      expect(raw.frames).toEqual([]);
      expect(connections).toBe(0);
    }

    raw.data(1, { body });

    if (body.length === 0) {
      await raw.until((frames) => {
        return streamEndOf(frames, 1).isWhole;
      }, 10_000);
      expect(
        raw.frames.flatMap(({ status }) => {
          return status === undefined ? [] : [status];
        })
      ).toEqual([200]);
    } else {
      // Node 26 ends the session, Node 24 the stream alone (RFC 9113 §8.1.1)
      const refused = () => {
        return raw.frames.flatMap(({ type, code }) => {
          return type === 'GOAWAY' || type === 'RST_STREAM' ? [`${type} ${String(code)}`] : [];
        });
      };

      await expect.poll(refused, { timeout: 5_000 }).toHaveLength(1);
      await sleep(1_500);
      expect([
        [`GOAWAY ${String(http2Constants.NGHTTP2_INTERNAL_ERROR)}`],
        [`RST_STREAM ${String(http2Constants.NGHTTP2_PROTOCOL_ERROR)}`],
      ]).toContainEqual(refused());
      expect(
        raw.frames.filter(({ type }) => {
          return type === 'HEADERS';
        })
      ).toEqual([]);
    }

    expect(connections).toBe(1);
  }
});

// spec 15.12; transcoding 10.2; RFC 9113 §6.9.1, §9.1
test('ends an HTTP/2 session at its own listener whose client never gives its window back within 2 seconds of headers timeout past a response it read whole', async () => {
  // ! the response fills its session's window, 65,535 octets, which its client never gives back
  await using fixture = await startSecureTranscoding({
    document: ' '.repeat(65_535),
    headersTimeout: 2_000,
  });
  await using raw = await rawSessionOverHTTP2(fixture.port);

  raw.request(1, { method: 'GET', path: '/openapi.json' });
  await raw.until((frames) => {
    return bodyOctetsOf(frames, 1) === 65_535;
  }, 5_000);
  await raw.until((frames) => {
    return frames.some(({ type }) => {
      return type === 'GOAWAY';
    });
  }, 7_000);
});

// spec 15.12; transcoding 10.2; RFC 9113 §9.1
test("ends an HTTP/2 session at its own listener whose socket takes nothing more within 2 seconds of headers timeout past its last response's drop, each reported at its deadline", async () => {
  test.skip(process.platform === 'win32', 'Windows takes the one write of any response whole');
  const sockets = new Set<Socket>();
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      const server = createSecureServer(TLS_FIXTURE, (request, response) => {
        listener(request, response);
      }) as HTTP2TestServer;

      server.on('connection', (socket) => {
        sockets.add(socket);
        socket.once('close', () => {
          sockets.delete(socket);
        });
      });

      return server;
    },
    document: ' '.repeat(33_554_432),
    headersTimeout: 2_000,
    minimumSendBytesPerSecond: 1_000_000_000,
    sendGracePeriod: 200,
  });
  const reported = reportedBy(fixture.gateway);
  await using relay = await createSlowRelay(fixture.port, { bytesPerSecond: 100_000_000 });
  const session = connectHTTP2(`https://127.0.0.1:${String(relay.port)}`, {
    ca: TLS_FIXTURE.cert,
    settings: { initialWindowSize: 134_217_728 },
  });

  session.on('error', () => {});

  try {
    await once(session, 'remoteSettings');
    session.setLocalWindowSize(134_217_728);

    // * its client reads its socket no more, and asks on
    relay.hold();

    // * both asked in one turn: Node reads no more of a session whose write its socket holds
    for (const stream of [1, 2].map(() => {
      return session.request({ ':path': '/openapi.json' });
    })) {
      stream.on('error', () => {});
    }

    // each at its deadline, a second of check and the 2 s of 15.12 past the one ahead of it
    for (const count of [1, 2]) {
      await until(() => {
        return reported.length === count;
      }, 3_200);
      expect(sockets.size).toBe(1);
    }

    const dropped = performance.now();

    // headers timeout, the 2 s of 15.12 and those of its close
    await until(() => {
      return sockets.size === 0;
    }, 7_000);
    expect(performance.now() - dropped).toBeGreaterThan(1_900);
    expect(reported).toEqual(
      Array.from({ length: 2 }, () => {
        return 'the response is dropped: minimumSendBytesPerSecond 1000000000 after sendGracePeriod 200ms';
      })
    );
  } finally {
    session.destroy();
  }
});

// spec 15.12; transcoding 10.2
test('keeps a client that reads all along through a small response then a large one on one socket', async () => {
  test.setTimeout(60_000);
  const document = ' '.repeat(16 * 1_048_576);
  await using fixture = await startTranscoding({
    document,
    minimumSendBytesPerSecond: 5_000,
    sendGracePeriod: 1_000,
  });
  const reported = reportedBy(fixture.gateway);

  // the small one has 1 s, and a slice of the document 13 s. The client reads 300,000 bytes a
  // second for 5 s, then freely: the grace, a second of check, one of a platform's heartbeat and the
  // 2 s of 15.12
  await using relay = await createSlowRelay(fixture.port, { bytesPerSecond: 300_000 });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const lengthOf = async (path: string, body?: string): Promise<number> => {
    const asking = httpRequest({
      agent,
      headers: { 'content-type': 'application/json' },
      host: '127.0.0.1',
      method: body === undefined ? 'GET' : 'POST',
      path,
      port: relay.port,
    });

    asking.end(body);

    const [answer] = (await once(asking, 'response')) as [IncomingMessage];
    let length = 0;

    for await (const chunk of answer) {
      length += (chunk as Buffer).length;
    }

    return length;
  };

  try {
    expect(await lengthOf('/api/Transcoding/echo', '{}')).toBeGreaterThan(0);

    const freed = setTimeout(relay.free, 5_000);

    expect(await lengthOf('/openapi.json')).toBe(document.length);
    clearTimeout(freed);
    expect(reported).toEqual([]);
  } finally {
    agent.destroy();
  }
});

test('counts the slices its body has not taken with the one it would add', async () => {
  for (const bound of [5, 6]) {
    const chunks: string[] = [];
    await using fixture = await startTranscoding({
      document: '{}',
      maximumUnsentBytes: bound,
      createServer: (listener) => {
        return createNodeServer((request, response) => {
          const write = response.write.bind(response);
          Object.defineProperty(response, 'writableLength', {
            get: () => {
              return 4;
            },
          });
          response.write = (
            chunk: Uint8Array,
            done?: BufferEncoding | ((error?: Error | null) => void)
          ): boolean => {
            chunks.push(new TextDecoder().decode(chunk));
            return write(chunk, typeof done === 'function' ? done : undefined);
          };
          listener(request, response);
        });
      },
    });
    const reported = reportedBy(fixture.gateway);
    const received = await receivedOn(
      fixture.port,
      octetsOf(fixture.port, { lines: ['GET /openapi.json HTTP/1.1'] })
    );
    if (bound === 5) {
      expect(received).toBe(0);
      expect(chunks).toEqual([]);
      expect(reported).toEqual(['the response is dropped: maximumUnsentBytes 5 bytes']);
    } else {
      expect(received).toBeGreaterThan(0);
      expect(chunks).toEqual(['{}']);
      expect(reported).toEqual([]);
    }
  }
});

// transcoding 10.2
test('drops a response past maximum unsent bytes before its head, reported', async () => {
  for (const kind of ['answer', 'problem', 'document', 'event']) {
    await using fixture = await startTranscoding({ maximumUnsentBytes: 1, heartbeat: Infinity });
    const reported = reportedBy(fixture.gateway);
    const path =
      kind === 'problem'
        ? '/missing'
        : kind === 'document'
          ? '/openapi.json'
          : kind === 'event'
            ? '/api/Transcoding/watch'
            : '/api/Transcoding/echo';
    const hasBody = kind === 'answer' || kind === 'event';
    const received = await receivedOn(
      fixture.port,
      octetsOf(fixture.port, {
        ...(hasBody ? { body: '{}' } : {}),
        lines: [
          (hasBody ? 'POST ' : 'GET ') + path + ' HTTP/1.1',
          ...(hasBody ? ['content-type: application/json'] : []),
          ...(kind === 'event' ? ['accept: text/event-stream'] : []),
        ],
      })
    );
    expect(received).toBe(0);
    await until(() => {
      return fixture.memory.clients.length === 0;
    });
    await fixture.watched(2);
    expect(reported).toEqual(['the response is dropped: maximumUnsentBytes 1 byte']);
  }
});

// transcoding 10.2
test('bounds an accepted slice until its pending bytes are flushed', async () => {
  const closed = Promise.withResolvers<void>();
  const sizes: number[] = [];
  await using fixture = await startTranscoding({
    minimumSendBytesPerSecond: 1_000_000,
    sendGracePeriod: 1,
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        Object.defineProperty(response, 'writableLength', {
          get: () => {
            return sizes.length === 0 ? 0 : 65536;
          },
        });
        response.write = (bytes: Uint8Array): boolean => {
          sizes.push(bytes.length);
          return true;
        };
        response.once('close', () => {
          closed.resolve();
        });
        listener(request, response);
      });
    },
  });
  const reported = reportedBy(fixture.gateway);
  const received = receivedOn(
    fixture.port,
    octetsOf(fixture.port, {
      body: 'a'.repeat(3 * 65536 + 7),
      lines: ['POST /api/Transcoding/raw HTTP/1.1', 'content-type: application/octet-stream'],
    })
  );
  await closed.promise;
  expect(await received).toBe(0);
  await until(() => {
    return fixture.memory.clients.length === 0;
  });
  expect(sizes).toEqual([65536]);
  expect(reported).toEqual([
    'the response is dropped: minimumSendBytesPerSecond 1000000 after sendGracePeriod 1ms',
  ]);
});

test('writes a document through a host that exposes no pending-byte count', async () => {
  const body = 'a'.repeat(2 * 64 * 1024 + 7);
  const sizes: number[] = [];
  let ends = 0;
  await using fixture = await startTranscoding({
    document: body,
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        const host: IHTTPResponseLike = {
          get headersSent() {
            return response.headersSent;
          },
          get writableFinished() {
            return response.writableFinished;
          },
          destroy: () => {
            response.destroy();
          },
          end: (data?: Uint8Array) => {
            ends += 1;
            response.end(data);
          },
          on: response.on.bind(response),
          setHeader: response.setHeader.bind(response),
          write: (chunk) => {
            sizes.push(chunk.length);
            return response.write(chunk);
          },
          writeHead: response.writeHead.bind(response),
        };
        expect(host.writableLength).toBeUndefined();
        listener(request, host);
      });
    },
  });
  const reported = reportedBy(fixture.gateway);
  const received = await send(fixture.port, { method: 'GET', path: '/openapi.json' });

  expect(received.status).toBe(200);
  expect(received.headers['content-type']).toBe('application/json');
  expect(received.body).toBe(body);
  expect(sizes).toEqual([65536, 65536, 7]);
  expect(ends).toBe(1);
  expect(reported).toEqual([]);
});

test('finishes a document whose write callback completes inline despite its false return', async () => {
  const body = 'a'.repeat(64 * 1024 + 7);

  for (const error of [undefined, null]) {
    const sizes: number[] = [];
    await using fixture = await startTranscoding({
      document: body,
      createServer: (listener) => {
        return createNodeServer((request, response) => {
          const write = response.write.bind(response);

          response.write = (
            chunk: Uint8Array,
            done?: BufferEncoding | ((error?: Error | null) => void)
          ): boolean => {
            sizes.push(chunk.length);
            write(chunk);
            if (typeof done === 'function') {
              done(error);
            }

            return false;
          };
          listener(request, response);
        });
      },
    });
    const reported = reportedBy(fixture.gateway);
    const received = await send(fixture.port, { method: 'GET', path: '/openapi.json' });

    expect(received.status).toBe(200);
    expect(received.body).toBe(body);
    expect(sizes).toEqual([65536, 7]);
    expect(reported).toEqual([]);
  }
});

test('finishes accepted document slices with no pending bytes before their callbacks', async () => {
  const body = 'a'.repeat(2 * 64 * 1024 + 7);
  const sizes: number[] = [];
  const callbacks: ((error?: Error | null) => void)[] = [];
  let ends = 0;
  await using fixture = await startTranscoding({
    document: body,
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        const write = response.write.bind(response);
        const end = response.end.bind(response);

        Object.defineProperty(response, 'writableLength', {
          get: () => {
            return 0;
          },
        });
        response.write = (
          chunk: Uint8Array,
          done?: BufferEncoding | ((error?: Error | null) => void)
        ): boolean => {
          sizes.push(chunk.length);
          write(chunk);
          if (typeof done === 'function') {
            callbacks.push(done);
          }
          // a prior slice's callback settles while this slice owns the writer
          if (callbacks.length > 1) {
            callbacks[callbacks.length - 2]?.(new Error('a prior slice completed late'));
          }

          return true;
        };
        response.end = () => {
          ends += 1;
          return end();
        };
        listener(request, response);
      });
    },
  });
  const reported = reportedBy(fixture.gateway);
  const received = await send(fixture.port, { method: 'GET', path: '/openapi.json' });

  expect(received.status).toBe(200);
  expect(received.body).toBe(body);
  expect(sizes).toEqual([65536, 65536, 7]);
  expect(callbacks).toHaveLength(3);
  expect(ends).toBe(1);
  expect(reported).toEqual([]);
  callbacks[2]?.();
});

test('stops a document silently when its client goes during a write', async () => {
  for (const inline of [true, false]) {
    const waiting = Promise.withResolvers<void>();
    const sizes: number[] = [];
    let complete: ((error?: Error | null) => void) | undefined;
    let destroy: (() => void) | undefined;
    let isDestroyed = (): boolean => {
      return false;
    };
    let ends = 0;
    await using fixture = await startTranscoding({
      document: 'a'.repeat(2 * 64 * 1024 + 7),
      createServer: (listener) => {
        return createNodeServer((request, response) => {
          const end = response.end.bind(response);

          destroy = () => {
            response.destroy();
          };
          isDestroyed = () => {
            return response.destroyed;
          };
          response.end = () => {
            ends += 1;
            return end();
          };
          response.write = (
            chunk: Uint8Array,
            done?: BufferEncoding | ((error?: Error | null) => void)
          ): boolean => {
            sizes.push(chunk.length);
            if (typeof done === 'function') {
              complete = done;
              if (inline) {
                done(new Error('the document write failed'));
              }
            }
            waiting.resolve();

            return false;
          };
          listener(request, response);
        });
      },
    });
    const reported = reportedBy(fixture.gateway);
    const received = receivedOn(
      fixture.port,
      octetsOf(fixture.port, { lines: ['GET /openapi.json HTTP/1.1'] })
    );

    try {
      await waiting.promise;
      expect(complete).toBeDefined();
      if (!inline) {
        complete?.(new Error('the document write failed'));
      }
      await new Promise(setImmediate);

      expect(sizes).toEqual([65536]);
      expect(ends).toBe(0);
      expect(reported).toEqual([]);
      expect(isDestroyed()).toBe(true);
    } finally {
      destroy?.();
    }
    expect(await received).toBe(0);
  }
});

test('stops a document when its response write throws', async () => {
  const sizes: number[] = [];
  let ends = 0;
  await using fixture = await startTranscoding({
    document: 'a'.repeat(2 * 64 * 1024 + 7),
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        const end = response.end.bind(response);

        response.write = (chunk: Uint8Array): boolean => {
          sizes.push(chunk.length);
          throw new Error('the document write failed');
        };
        response.end = () => {
          ends += 1;
          return end();
        };
        listener(request, response);
      });
    },
  });
  const reported = reportedBy(fixture.gateway);
  const received = await receivedOn(
    fixture.port,
    octetsOf(fixture.port, { lines: ['GET /openapi.json HTTP/1.1'] })
  );

  expect(received).toBe(0);
  expect(sizes).toEqual([65536]);
  expect(ends).toBe(0);
  expect(reported).toEqual(['the document write failed']);
});

test('stops a stream when its response write throws', async () => {
  const chunks: string[] = [];
  const clock = createTestClock();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  testProcess.on('unhandledRejection', onUnhandled);

  try {
    await using fixture = await startTranscoding({
      clock,
      heartbeat: 1_000,
      createServer: (listener) => {
        return createNodeServer((request, response) => {
          const write = response.write.bind(response);

          response.write = (
            chunk: Uint8Array,
            done?: BufferEncoding | ((error?: Error | null) => void)
          ): boolean => {
            chunks.push(new TextDecoder().decode(chunk));

            // * its result goes; the write of its first notification throws
            if (chunks.length > 1) {
              throw new Error('the stream write failed');
            }

            return write(chunk, typeof done === 'function' ? done : undefined);
          };
          listener(request, response);
        });
      },
    });
    const reported = reportedBy(fixture.gateway);
    const socket = opened(
      fixture.port,
      octetsOf(fixture.port, {
        body: '{}',
        lines: [
          'POST /api/Transcoding/watch HTTP/1.1',
          'content-type: application/json',
          'accept: text/event-stream',
        ],
      })
    );
    let isClosed = false;

    socket.on('close', () => {
      isClosed = true;
    });

    try {
      await readUntil(socket, 'data: {}\n\n');
      await fixture.watched(2);
      await until(() => {
        return chunks.length === 2;
      });
      await clock.tickAsync(1_000);
      await fixture.watched(1);
      await sleep(50);

      expect(chunks).toEqual([
        'event: result\nid: 1\ndata: {}\n\n',
        'id: 2\ndata: {"remaining":2}\n\n',
      ]);
      expect(reported).toEqual(['the stream write failed']);
      expect(unhandled).toEqual([]);
      await until(() => {
        return isClosed && fixture.memory.clients.length === 0;
      });
    } finally {
      socket.destroy();
    }
  } finally {
    testProcess.off('unhandledRejection', onUnhandled);
  }
});

test('writes whole answers and documents in slices of at most 64 KiB', async () => {
  const body = 'a'.repeat(3 * 64 * 1024 + 7);
  for (const kind of ['answer', 'document']) {
    const sizes: number[] = [];
    await using fixture = await startTranscoding({
      document: body,
      createServer: (listener) => {
        return createNodeServer((request, response) => {
          const write = response.write.bind(response);
          response.write = (
            chunk: Uint8Array,
            done?: BufferEncoding | ((error?: Error | null) => void)
          ): boolean => {
            sizes.push(chunk.length);
            return write(chunk, typeof done === 'function' ? done : undefined);
          };
          listener(request, response);
        });
      },
    });
    const reported = reportedBy(fixture.gateway);
    const received = await send(
      fixture.port,
      kind === 'document'
        ? { method: 'GET', path: '/openapi.json' }
        : {
            path: '/api/Transcoding/raw',
            headers: { 'content-type': 'application/octet-stream' },
            body,
          }
    );
    expect(received.status).toBe(200);
    expect(received.body).toBe(body);
    expect(sizes).toEqual([65536, 65536, 65536, 7]);
    expect(reported).toEqual([]);
  }
});

test('stops heartbeats after their write loses its response', async () => {
  const written = Promise.withResolvers<void>();
  const chunks: string[] = [];
  const clock = createTestClock();
  await using fixture = await startTranscoding({
    clock,
    heartbeat: 1_000,
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        const write = response.write.bind(response);

        response.write = (
          chunk: Uint8Array,
          done?: BufferEncoding | ((error?: Error | null) => void)
        ): boolean => {
          const text = new TextDecoder().decode(chunk);

          chunks.push(text);

          if (text === ':\n') {
            response.destroy();

            return false;
          }

          const taken = write(chunk, typeof done === 'function' ? done : undefined);

          written.resolve();

          return taken;
        };
        listener(request, response);
      });
    },
  });
  const reported = reportedBy(fixture.gateway);
  const socket = opened(
    fixture.port,
    octetsOf(fixture.port, {
      body: '{}',
      lines: [
        'POST /api/Transcoding/watch HTTP/1.1',
        'content-type: application/json',
        'accept: text/event-stream',
      ],
    })
  );

  try {
    await written.promise;
    await clock.tickAsync(1_000);
    await until(() => {
      return fixture.memory.clients.length === 0;
    });
    await clock.tickAsync(1_000);
    await fixture.watched(2);

    expect(chunks).toEqual(['event: result\nid: 1\ndata: {}\n\n', ':\n']);
    expect(reported).toEqual([]);
  } finally {
    socket.destroy();
  }
});

test('writes its comment a heartbeat after its last write, and none while writes go', async () => {
  const clock = createTestClock();
  await using fixture = await startTranscoding({ clock, heartbeat: 1_000 });
  const stream = opened(
    fixture.port,
    octetsOf(fixture.port, {
      body: '{}',
      lines: [
        'POST /api/Transcoding/watch HTTP/1.1',
        'content-type: application/json',
        'accept: text/event-stream',
      ],
    })
  );

  await readUntil(stream, 'data: {}\n\n');
  await clock.tickAsync(600);

  const first = readUntil(stream, '"remaining":2');

  await fixture.watched(2);
  await first;
  await clock.tickAsync(600);

  // * 1.2 s after the result, 0.6 s after the notification: no comment came before this one
  const second = readUntil(stream, '"remaining":1');

  await fixture.watched(1);
  expect(await second).not.toContain(':\n\r\n');

  const comment = readUntil(stream, ':\n\r\n');

  await clock.tickAsync(1_000);
  expect((await comment).endsWith(':\n\r\n')).toBe(true);
  stream.destroy();
});

test('answers a route on its own listener with its result, one connection an exchange', async () => {
  await using fixture = await startTranscoding();
  const handles: string[] = [];
  fixture.memory.on('connection', (...[, handle]) => {
    handles.push(handle);
  });
  const answered = await send(fixture.port, {
    path: '/api/Transcoding/text',
    body: 'hi',
    headers: { 'content-type': 'text/plain' },
  });
  expect(answered).toMatchObject({
    status: 200,
    body: 'hi',
    headers: {
      'content-type': 'text/plain;charset=utf-8',
      'cache-control': 'no-store',
      vary: 'Origin',
      'x-content-type-options': 'nosniff',
    },
  });
  expect(handles).toHaveLength(1);
  expect(handles[0]).toMatch(/^type=MEMORY;ip=127\.0\.0\.1;/u);
  await until(() => {
    return fixture.memory.clients.length === 0;
  });
});

test('refuses by its gates in their order, each marked', async () => {
  await using fixture = await startTranscoding();
  let calls = 0;
  fixture.memory.on('connection', () => {
    calls += 1;
  });
  for (const [method, path, headers, body, status, refusal, allow] of [
    ['GET', '/v1/watch', { host: 'elsewhere.test' }, undefined, 403, 'host-refused', undefined],
    ['GET', '/missing', {}, undefined, 404, 'path-unknown', undefined],
    ['GET', '/api/Transcoding/text', {}, undefined, 405, 'method-refused', 'POST'],
    ['POST', '/openapi.json', {}, undefined, 405, 'method-refused', 'GET, HEAD'],
    [
      'POST',
      '/api/Transcoding/text',
      { 'content-type': 'application/json' },
      '{}',
      415,
      'type-refused',
      undefined,
    ],
    [
      'GET',
      '/v1/watch',
      { 'content-type': 'application/json', 'content-length': '2' },
      '{}',
      400,
      'malformed',
      undefined,
    ],
  ] as const) {
    const answered = await send(fixture.port, {
      method,
      path,
      headers,
      ...(body === undefined ? {} : { body }),
    });
    expect(answered.status).toBe(status);
    expect(answered.headers['bead-refusal']).toBe(refusal);
    expect(answered.headers.allow).toBe(allow);
    expect(answered.headers['content-type']).toBe('application/problem+json');
  }
  expect(calls).toBe(0);
});

test('serves its document with its tag, a 304 to a request that holds it, and its head to a HEAD', async () => {
  await using fixture = await startTranscoding();
  const served = await send(fixture.port, { method: 'GET', path: '/openapi.json' });
  const tag = '"' + createHash('sha256').update(OPENAPI_DOCUMENT).digest('hex') + '"';
  expect(served).toMatchObject({
    status: 200,
    body: OPENAPI_DOCUMENT,
    headers: { etag: tag, 'cache-control': 'no-cache' },
  });
  const matched = await send(fixture.port, {
    method: 'GET',
    path: '/openapi.json',
    headers: { 'if-none-match': '"other", W/' + tag },
  });
  expect(matched).toMatchObject({ status: 304, body: '' });
  const head = await send(fixture.port, { method: 'HEAD', path: '/openapi.json' });
  expect(head).toMatchObject({
    status: 200,
    body: '',
    headers: { 'content-length': String(Buffer.byteLength(OPENAPI_DOCUMENT)) },
  });
});

test('refuses a window of 0, a member given in its policy and beside it, and two routes that tie', () => {
  const transport = createMemoryTransportServer();
  expect(() => {
    return createHTTPGateway({ routes: HTTP_ROUTES, transport, window: 0 });
  }).toThrow(new ProgrammerError('window is a whole number above 0, not 0'));
  expect(() => {
    return createHTTPGateway({
      routes: HTTP_ROUTES,
      transport,
      policy: httpPolicyOf({ hosts: ['a.test'] }),
      hosts: ['b.test'],
    });
  }).toThrow(new ProgrammerError('hosts is given in the policy and beside it: give it once'));
  const route = HTTP_ROUTES[0];
  expect(() => {
    return createHTTPGateway({ routes: [...HTTP_ROUTES, route], transport });
  }).toThrow(
    new ProgrammerError(
      "echo's route POST /api/Transcoding/echo ties echo's route POST /api/Transcoding/echo"
    )
  );
});

test('listens once until it stops and never once disposed', async () => {
  await using fixture = await startTranscoding();
  const start = { address: '127.0.0.1', findOpenPort: true };
  await expect(fixture.gateway.start(start)).rejects.toThrow(
    new ProgrammerError('a gateway listens once')
  );
  await fixture.gateway.stop();
  const address = await fixture.gateway.start(start);
  expect((await send(address.port, { method: 'GET', path: '/openapi.json' })).status).toBe(200);
  await fixture.gateway[Symbol.asyncDispose]();
  await expect(fixture.gateway.start(start)).rejects.toThrow(
    new ProgrammerError('the gateway is disposed')
  );
});

/**
 * A gateway on a memory transport whose listeners bind only once `bound` is called: a start binds
 * until then. Each server it built is kept, to read whether it listens.
 */
const heldGatewayOf = () => {
  const memory = createMemoryTransportServer();
  const servers: Server[] = [];
  const gate = Promise.withResolvers<void>();
  const gateway = createHTTPGateway({
    document: OPENAPI_DOCUMENT,
    createServer: (listener) => {
      const server = createNodeServer(listener);
      const listen = server.listen.bind(server);

      // its listen held until the gate opens
      // oxlint-disable-next-line bead/options-last -- Node's own, `listen(port, host, callback)`
      server.listen = ((port: number, host: string, callback?: () => void) => {
        void gate.promise.then(() => {
          listen(port, host, callback);
        });

        return server;
      }) as typeof server.listen;
      servers.push(server);

      return server;
    },
    routes: HTTP_ROUTES,
    transport: memory,
  });

  return { bound: gate.resolve, gateway, memory, servers };
};

test('fails a start its stop or its dispose met, and listens on none once that settles', async () => {
  for (const how of ['stop', 'dispose'] as const) {
    const { bound, gateway, memory, servers } = heldGatewayOf();
    // ! its port probed once it let it go: one below the ephemeral range, which no other test's bind
    // of port 0 takes meanwhile
    const port = await drawnNonEphemeral();
    const settled: string[] = [];
    const starting = gateway.start({ address: '127.0.0.1', port }).catch((reason: unknown) => {
      settled.push('start');

      return reason;
    });

    await expect
      .poll(() => {
        return servers.length;
      })
      .toBe(1);

    const ending = (how === 'stop' ? gateway.stop() : gateway[Symbol.asyncDispose]()).then(() => {
      settled.push(how);
    });

    await nextTask();
    // * it waits for the bind begun
    expect(settled, how).toEqual([]);
    bound();
    await ending;
    expect(await isFreeOn('127.0.0.1', port), `${how}, at once`).toBe(true);

    const reason = await starting;

    expect(settled, how).toEqual([how, 'start']);
    expect(reason, how).toBeInstanceOf(GenericError);
    expect((reason as Error).message, how).toBe('the gateway stopped as it started');
    // * past Node's one-second check: a listener that came back is seen
    await sleep(2_500);
    expect(await isFreeOn('127.0.0.1', port), `${how}, later`).toBe(true);
    await gateway[Symbol.asyncDispose]();
    await memory.stop();
  }
});

test('settles a second dispose with the first', async () => {
  const { bound, gateway, memory, servers } = heldGatewayOf();
  const settled: string[] = [];
  const starting = gateway.start({ address: '127.0.0.1' }).catch(() => {});

  await expect
    .poll(() => {
      return servers.length;
    })
    .toBe(1);

  const disposed = ['first', 'second'].map(async (which) => {
    await gateway[Symbol.asyncDispose]();
    settled.push(which);
  });

  await nextTask();
  // the first held by the start that binds
  expect(settled).toEqual([]);
  bound();
  await Promise.all(disposed);
  expect(settled).toEqual(['first', 'second']);
  await starting;
  await memory.stop();
});

test('takes nothing on its own listener once its stop began', async () => {
  const { asked, hold, release } = holdIPv6Listen();
  const port = await drawnNonEphemeral();
  const memory = createMemoryTransportServer();
  let calls = 0;

  // one connection a call
  memory.on('connection', () => {
    calls += 1;
  });
  await memory.start();

  const gateway = createHTTPGateway({
    createServer: (listener) => {
      const server = createNodeServer(listener);

      hold(server);

      return server;
    },
    routes: HTTP_ROUTES,
    transport: memory,
  });
  const starting = gateway.start({ port }).catch(() => {});

  await asked;

  const before = await rawSocketOn(port);
  const ending = gateway.stop();

  try {
    const after = await rawSocketOn(port);
    const call = octetsOf(port, {
      body: '{}',
      lines: ['POST /api/Transcoding/echo HTTP/1.1', 'content-type: application/json'],
    });

    for (const { read, socket } of [before, after]) {
      socket.write(call);
      await until(() => {
        return read.isClosed;
      });
      expect(read.text).toBe('');
    }

    // * past Node's one-second check: a call made late is counted
    await sleep(2_500);
    expect(calls).toBe(0);
  } finally {
    // ! its stop waits for the bind held
    release();
    await ending;
  }

  await starting;
  await memory.stop();
});

/** The connections `fixture`'s server drew: one a call its gateways made. */
const callsOf = (fixture: ITranscodingFixture): (() => number) => {
  let calls = 0;

  fixture.memory.on('connection', () => {
    calls += 1;
  });

  return () => {
    return calls;
  };
};

/**
 * Three exchanges under way at the gateway on `port`, each on a socket of its own: a call that
 * waits, a stream with one event sent, and a request whose body has one byte to come, its 100 read.
 */
const underWayOn = async (port: number, counts: ITranscodingFixture['counts']) => {
  const [call, stream, late] = await Promise.all([
    rawSocketOn(port),
    rawSocketOn(port),
    rawSocketOn(port),
  ]);
  const hanging = counts.hanging + 1;
  const head = (path: string, fields: readonly string[]): string => {
    return [
      `POST /api/Transcoding/${path} HTTP/1.1`,
      `host: 127.0.0.1:${String(port)}`,
      'content-type: application/json',
      'content-length: 2',
      ...fields,
      '',
      '',
    ].join('\r\n');
  };

  call.socket.write(`${head('hang', [])}{}`);
  stream.socket.write(`${head('watch', ['accept: text/event-stream'])}{}`);
  late.socket.write(`${head('echo', ['expect: 100-continue'])}{`);
  await until(() => {
    return (
      counts.hanging === hanging &&
      stream.read.text.includes('event: result\nid: 1\n') &&
      late.read.text === 'HTTP/1.1 100 Continue\r\n\r\n'
    );
  });

  return { call, late, stream };
};

/** Asserts that each exchange of `underWayOn` ended unanswered, its connection closed. */
const expectCut = async (
  { call, late, stream }: Awaited<ReturnType<typeof underWayOn>>,
  how: string
): Promise<void> => {
  await expect
    .poll(
      () => {
        return [call.read.isClosed, stream.read.isClosed, late.read.isClosed];
      },
      { message: how }
    )
    .toEqual([true, true, true]);
  expect(call.read.text, `${how}, the call`).toBe('');
  expect(late.read.text, `${how}, the late body`).toBe('HTTP/1.1 100 Continue\r\n\r\n');
  expect(stream.read.text, `${how}, the stream`).toMatch(/^HTTP\/1\.1 200 OK\r\n/u);
  // cut before its end: no last chunk, and no event of a failure
  expect(stream.read.text, `${how}, the stream`).not.toMatch(/\r\n0\r\n\r\n$|event: failure/u);
};

test('ends at its stop each exchange its application routes to it, its listener never started', async () => {
  for (const how of ['stop', 'dispose'] as const) {
    await using fixture = await startTranscoding();
    const gateway = createHTTPGateway({ routes: HTTP_ROUTES, transport: fixture.memory });
    const application = createNodeServer((request, response) => {
      gateway.listener(request, response);
    });

    application.listen(0, '127.0.0.1');
    await once(application, 'listening');

    const { port } = application.address() as AddressInfo;

    try {
      const calls = callsOf(fixture);
      const underWay = await underWayOn(port, fixture.counts);

      await (how === 'stop' ? gateway.stop() : gateway[Symbol.asyncDispose]());
      await sleep(900);
      underWay.late.socket.write('}');
      await expectCut(underWay, how);
      expect(fixture.counts.cancelled, how).toBe(1);
      // * past Node's one-second check: a call of the late body would be made by now
      await sleep(2_500);
      expect(calls(), how).toBe(2);
      // its application's listener goes on, and what it routes to the gateway is answered
      expect(
        await send(port, { body: '{"anInt32":1}', path: '/api/Transcoding/echo' }),
        how
      ).toMatchObject({ body: '{"anInt32":1}', status: 200 });
    } finally {
      application.close();
      application.closeAllConnections();
    }
  }
});

test('resets over HTTP/2 at its stop the stream of each exchange its application routes to it, INTERNAL_ERROR', async () => {
  await using fixture = await startTranscoding();
  const gateway = createHTTPGateway({ routes: HTTP_ROUTES, transport: fixture.memory });
  const application = createHTTP2Server((request, response) => {
    gateway.listener(request, response);
  });

  application.listen(0, '127.0.0.1');
  await once(application, 'listening');

  const { port } = application.address() as AddressInfo;
  const session = connectHTTP2(`http://127.0.0.1:${String(port)}`);

  session.on('error', () => {});

  const asked = (path: string, fields: Record<string, string> = {}) => {
    const stream = session.request({
      ':method': 'POST',
      ':path': `/api/Transcoding/${path}`,
      'content-type': 'application/json',
      ...fields,
    });
    const read = { hasEnded: false, hasFailed: false, text: '' };

    stream.on('data', (chunk: Buffer) => {
      read.text += chunk.toString('utf8');
    });
    stream.on('end', () => {
      read.hasEnded = true;
    });
    stream.on('error', () => {
      read.hasFailed = true;
    });
    stream.end('{}');

    return { read, stream };
  };

  try {
    const call = asked('hang');
    const watch = asked('watch', { accept: 'text/event-stream' });

    await until(() => {
      return fixture.counts.hanging === 1 && watch.read.text.includes('event: result\nid: 1\n');
    });
    await gateway.stop();
    await until(() => {
      return call.stream.closed && watch.stream.closed;
    });

    // * each read fails: `NO_ERROR` would end it as a whole answer does
    for (const { read, stream } of [call, watch]) {
      expect([stream.rstCode, read.hasFailed, read.hasEnded]).toEqual([
        http2Constants.NGHTTP2_INTERNAL_ERROR,
        true,
        false,
      ]);
    }
  } finally {
    session.destroy();
    application.close();
  }
});

test('ends at its stop each exchange under way on its own listener and half a head, an answer already whole still read whole', async () => {
  for (const how of ['stop', 'dispose'] as const) {
    const document = 'a'.repeat(200);
    const written = Promise.withResolvers<void>();
    await using fixture = await startTranscoding({
      createServer: (listener) => {
        return createNodeServer((request, response) => {
          if (request.url === '/openapi.json') {
            response.on('close', written.resolve);
          }

          listener(request, response);
        });
      },
      document,
    });
    const underWay = await underWayOn(fixture.port, fixture.counts);
    const half = await rawSocketOn(fixture.port);
    const whole = connect(fixture.port, '127.0.0.1');
    const read = { isClosed: false, text: '' };

    half.socket.write('POST /api/Transcoding/echo HTTP/1.1\r\nhost: 127');
    // ! paused before it connects: what comes waits in its socket
    whole.pause();
    whole.write(`GET /openapi.json HTTP/1.1\r\nhost: 127.0.0.1:${String(fixture.port)}\r\n\r\n`);
    // its answer left the gateway whole
    await written.promise;

    const from = performance.now();

    await (how === 'stop' ? fixture.gateway.stop() : fixture.gateway[Symbol.asyncDispose]());
    expect(performance.now() - from, how).toBeLessThan(5_000);
    await expectCut(underWay, how);
    await until(() => {
      return half.read.isClosed;
    });
    expect(half.read.text, how).toBe('');
    await sleep(200);
    whole.on('data', (chunk: Buffer) => {
      read.text += chunk.toString('latin1');
    });
    whole.on('close', () => {
      read.isClosed = true;
    });
    whole.resume();
    await until(() => {
      return read.isClosed;
    });
    expect(read.text, how).toMatch(/^HTTP\/1\.1 200 OK\r\n/u);
    expect(read.text.slice(read.text.indexOf('\r\n\r\n') + 4), how).toBe(document);
  }
});

// spec 15.7; transcoding 10.2
test('ends at its stop an HTTP/1.1 connection whose client reads nothing of its answer', async () => {
  const answered = Promise.withResolvers<void>();
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        listener(request, response);
        answered.resolve();
      });
    },
    // * at its default pace it has hours to be taken
    document: ' '.repeat(16 * 1_048_576),
  });
  const stalled = connect(fixture.port, '127.0.0.1');
  let isClosed = false;

  // ! paused before it connects: what comes waits in its socket
  stalled.pause();
  stalled.on('error', () => {});
  stalled.on('close', () => {
    isClosed = true;
  });

  try {
    stalled.write(`GET /openapi.json HTTP/1.1\r\nhost: 127.0.0.1:${String(fixture.port)}\r\n\r\n`);
    await answered.promise;
    await sleep(300);
    expect(isClosed, 'its connection kept until the stop').toBe(false);
    await fixture.gateway.stop();
    // * reading would free the socket: a write fails once its server let it go. ! An empty line alone,
    // which its server skips before a request (RFC 9112 §2.2): it closes the socket of any other octet
    await until(() => {
      stalled.write('\r\n');

      return isClosed;
    }, 4_000);
  } finally {
    stalled.destroy();
  }
});

test('refuses a second start while its first binds, a gateway listens once', async () => {
  const { bound, gateway, memory, servers } = heldGatewayOf();
  const starting = gateway.start({ address: '127.0.0.1' });

  await expect
    .poll(() => {
      return servers.length;
    })
    .toBe(1);
  await expect(gateway.start({ address: '127.0.0.1' })).rejects.toThrow(
    new ProgrammerError('a gateway listens once')
  );
  bound();

  const { port } = await starting;

  expect((await send(port, { method: 'GET', path: '/openapi.json' })).status).toBe(200);
  expect(servers).toHaveLength(1);
  await gateway[Symbol.asyncDispose]();
  await memory.stop();
});

test("judges a start's disposal, then its address, then whether it listens", async () => {
  const { bound, gateway, memory } = heldGatewayOf();
  const elsewhere = 'example.test';
  const addressRefusal = new ProgrammerError(
    `a server listens on an IP address, or on localhost, both loopbacks, not "${elsewhere}"`
  );

  bound();
  await gateway.start({ address: '127.0.0.1' });
  // listening: its address judged first
  await expect(gateway.start({ address: elsewhere })).rejects.toThrow(addressRefusal);
  await expect(gateway.start({ address: '127.0.0.1' })).rejects.toThrow(
    new ProgrammerError('a gateway listens once')
  );
  await gateway[Symbol.asyncDispose]();
  // disposed: its disposal judged first
  await expect(gateway.start({ address: elsewhere })).rejects.toThrow(
    new ProgrammerError('the gateway is disposed')
  );
  await memory.stop();
});

test('reads a body whole, its charge given back', async () => {
  await using fixture = await startTranscoding({
    maximumBodyBytes: 16,
    bodyBytesBudget: 4,
    minimumBodyBytesPerSecond: 240,
  });
  for (let index = 0; index < 2; index += 1) {
    const answered = await exchanged(
      fixture.port,
      octetsOf(fixture.port, {
        lines: [
          'POST /api/Transcoding/raw HTTP/1.1',
          'content-type: application/octet-stream',
          'transfer-encoding: chunked',
        ],
        body: '2\r\nab\r\n2\r\ncd\r\n0\r\n\r\n',
      })
    );
    expect(answered).toMatchObject({ status: 200, body: 'abcd' });
  }
});

test('refuses a body past its bound, past the budget, behind its rate or failed', async () => {
  for (const [options, status, refusal] of [
    [{ maximumBodyBytes: 3 }, 413, 'too-large'],
    [{ maximumBodyBytes: 16, bodyBytesBudget: 3 }, 503, 'busy'],
    [
      { maximumBodyBytes: 16, minimumBodyBytesPerSecond: 240, bodyGracePeriod: 50 },
      408,
      'too-slow',
    ],
  ] as const) {
    await using fixture = await startTranscoding(options);
    const slow = status === 408;
    const answered = await exchanged(
      fixture.port,
      octetsOf(fixture.port, {
        lines: [
          'POST /api/Transcoding/raw HTTP/1.1',
          'content-type: application/octet-stream',
          slow ? 'content-length: 10' : 'transfer-encoding: chunked',
        ],
        body: slow ? '' : '2\r\nab\r\n2\r\ncd\r\n0\r\n\r\n',
      }) + (slow ? 'a' : '')
    );
    expect(answered.status).toBe(status);
    expect(answered.headers['bead-refusal']).toBe(refusal);
    expect(
      await send(fixture.port, {
        path: '/api/Transcoding/raw',
        body: 'ab',
        headers: { 'content-type': 'application/octet-stream' },
      })
    ).toMatchObject({ status: 200, body: 'ab' });
  }
  const read = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  await using fixture = await startTranscoding({
    bodyBytesBudget: 3,
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        request.on('data', () => {
          read.resolve();
        });
        response.on('close', () => {
          ended.resolve();
        });
        listener(request, response);
      });
    },
  });
  const socket = opened(
    fixture.port,
    octetsOf(fixture.port, {
      lines: [
        'POST /api/Transcoding/raw HTTP/1.1',
        'content-type: application/octet-stream',
        'content-length: 4',
      ],
      body: '',
    }) + 'a'
  );
  try {
    await read.promise;
    socket.destroy();
    await ended.promise;
    expect(
      await send(fixture.port, {
        path: '/api/Transcoding/raw',
        body: 'abc',
        headers: { 'content-type': 'application/octet-stream' },
      })
    ).toMatchObject({ status: 200, body: 'abc' });
  } finally {
    socket.destroy();
  }
});

test('reads a held body past its grace while its bytes keep its rate, until its exchange ends', async () => {
  const read = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  const clock = createTestClock();
  await using fixture = await startTranscoding({
    maximumBodyBytes: 16,
    bodyBytesBudget: 1024,
    minimumBodyBytesPerSecond: 1,
    bodyGracePeriod: 50,
    clock,
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        request.on('data', () => {
          read.resolve();
        });
        response.on('close', () => {
          ended.resolve();
        });
        listener(request, response);
      });
    },
  });
  const reported = reportedBy(fixture.gateway);
  const socket = opened(
    fixture.port,
    octetsOf(fixture.port, {
      lines: [
        'POST /api/Transcoding/raw HTTP/1.1',
        'content-type: application/octet-stream',
        'content-length: 4',
      ],
      body: '',
    }) + 'a'
  );
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  try {
    await read.promise;
    // past its grace, and before the second its first byte is due in
    await clock.tickAsync(200);
    expect(chunks).toEqual([]);
    expect(fixture.memory.clients).toEqual([]);
    socket.destroy();
    await ended.promise;
    expect(reported).toEqual([]);
    expect(
      await send(fixture.port, {
        path: '/api/Transcoding/raw',
        body: 'abcd',
        headers: { 'content-type': 'application/octet-stream' },
      })
    ).toMatchObject({ status: 200, body: 'abcd' });
  } finally {
    socket.destroy();
  }
});

test('answers a mounted HEAD that asks a stream with an ended body and frees its place', async () => {
  await using fixture = await startTranscoding();
  await using mounted = createHTTPGateway({
    routes: HTTP_ROUTES,
    transport: fixture.memory,
    maximumConnectionsPerAddress: 1,
    heartbeat: Infinity,
  });
  const application = createNodeServer((request, response) => {
    mounted.listener(request, response);
  });
  await new Promise<void>((resolve) => {
    application.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = application.address();
    if (address === null || typeof address === 'string') {
      throw new Error('the mounted listener has a port');
    }
    const { port } = address;
    const head = await send(port, {
      method: 'HEAD',
      path: '/v1/watch',
      headers: { accept: 'text/event-stream' },
    });
    expect(head).toMatchObject({
      status: 200,
      body: '',
      headers: { 'content-type': 'text/event-stream' },
    });
    expect(head.headers['content-length']).toBeUndefined();
    await until(() => {
      return fixture.memory.clients.length === 0;
    });
    const socket = opened(
      port,
      [
        'GET /v1/watch HTTP/1.1',
        `host: 127.0.0.1:${String(port)}`,
        'accept: text/event-stream',
        '',
        '',
      ].join('\r\n')
    );
    try {
      const stream = await readUntil(socket, 'data: {}\n\n');
      expect(stream).toMatch(/^HTTP\/1\.1 200 /u);
      expect(stream).toContain('event: result\nid: 1\ndata: {}\n\n');
    } finally {
      socket.destroy();
    }
    await until(() => {
      return fixture.memory.clients.length === 0;
    });
  } finally {
    application.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      application.close((error) => {
        if (error === undefined) {
          resolve();
        } else {
          reject(error);
        }
      });
    });
  }
});

test('drops on its own listener a response its reader stalls past its deadline, reported', async () => {
  const document = ' '.repeat(16 * 1_048_576);
  await using fixture = await startTranscoding({
    document,
    minimumSendBytesPerSecond: 100_000_000,
    sendGracePeriod: 1,
  });
  const reported = reportedBy(fixture.gateway);
  const socket = opened(
    fixture.port,
    ['GET /openapi.json HTTP/1.1', `host: 127.0.0.1:${String(fixture.port)}`, '', ''].join('\r\n')
  );
  socket.pause();
  let received = 0;
  const ended = new Promise<void>((resolve) => {
    socket.once('close', () => {
      resolve();
    });
  });
  socket.on('data', (bytes: Buffer) => {
    received += bytes.length;
  });
  try {
    await until(() => {
      return reported.length !== 0;
    });
    expect(reported).toEqual([
      'the response is dropped: minimumSendBytesPerSecond 100000000 after sendGracePeriod 1ms',
    ]);
    socket.resume();
    await ended;
    expect(received).toBeLessThan(document.length);
  } finally {
    socket.destroy();
  }
});

// spec 15.12; RFC 9110 §10.1.1
test('leaves Expect to an application whose server listens to checkContinue itself, its listener added before or after start: one 100, the request handed on once', async () => {
  // * past the 10 seconds a client waits for its 100, so that one that never comes fails by its poll
  test.setTimeout(30_000);
  for (const isLate of [false, true]) {
    let viaCheck = 0;
    let viaRequest = 0;
    let addLate = (): void => {};
    await using fixture = await startTranscoding({
      createServer: (listener) => {
        const server = createNodeServer((request, response) => {
          if (request.headers.expect !== undefined) {
            viaRequest += 1;
          }

          listener(request, response);
        });
        // * as Node's documentation shows it: the application writes its own 100
        const own = (request: IncomingMessage, response: ServerResponse): void => {
          viaCheck += 1;
          response.writeContinue();
          listener(request, response);
        };

        if (isLate) {
          addLate = () => {
            server.on('checkContinue', own);
          };
        } else {
          server.on('checkContinue', own);
        }

        return server;
      },
    });

    addLate();

    const text = await continuedOn(fixture.port, {
      body: '{}',
      head: [
        'POST /api/Transcoding/echo HTTP/1.1',
        `host: 127.0.0.1:${String(fixture.port)}`,
        'content-type: application/json',
        'expect: 100-continue',
        'content-length: 2',
        'connection: close',
        '',
        '',
      ].join('\r\n'),
    });

    // * read once the answer is read and the socket ended: a second hand-on comes in the same turn
    expect(statusesOf(text), isLate ? 'added after start' : 'added before').toEqual(['100', '200']);
    expect(text.endsWith('{}')).toBe(true);
    expect(viaCheck + viaRequest, 'the times the gateway took the request').toBe(1);
  }
});

// spec 15.12
test("hands a request that expects 100 to the listener the application's createServer wraps", async () => {
  let seen = 0;
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        if (request.headers.expect !== undefined) {
          seen += 1;
        }

        listener(request, response);
      });
    },
  });
  const own = `host: 127.0.0.1:${String(fixture.port)}`;
  const echoOf = (expect: string): string => {
    return [
      'POST /api/Transcoding/echo HTTP/1.1',
      own,
      'content-type: application/json',
      `expect: ${expect}`,
      'content-length: 2',
      'connection: close',
      '',
      '{}',
    ].join('\r\n');
  };
  const statuses: string[][] = [];

  for (const octets of [
    `GET /v1/books/2 HTTP/1.1\r\n${own}\r\nexpect: 100-continue\r\nconnection: close\r\n\r\n`,
    echoOf('100-continue'),
    echoOf('100-Continue'),
    echoOf('100-continue, foo'),
  ]) {
    const socket = opened(fixture.port, octets);
    const chunks: Buffer[] = [];

    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    await once(socket, 'close');
    statuses.push(statusesOf(Buffer.concat(chunks).toString('latin1')));
  }

  expect(statuses).toEqual([['200'], ['100', '200'], ['100', '200'], ['417']]);
  expect(seen, 'the requests its listener saw').toBe(4);
});

// spec 15.12; transcoding 10.1
test("mounted on a server routeExpectations took, judges Expect as on its own server: no 100 before a refusal from its head, and its 417 after HTTP's own refusals", async () => {
  test.setTimeout(30_000);
  await using fixture = await startTranscoding();
  await using mounted = createHTTPGateway({ routes: HTTP_ROUTES, transport: fixture.memory });

  for (const routeBeforeListen of [true, false]) {
    const application = createNodeServer((request, response) => {
      mounted.listener(request, response);
    });
    if (routeBeforeListen) {
      routeExpectations(application);
    }

    await new Promise<void>((resolve) => {
      application.listen(0, '127.0.0.1', resolve);
    });
    try {
      routeExpectations(application);
      routeExpectations(application);
      const address = application.address();

      if (address === null || typeof address === 'string') {
        throw new Error('the application listens on the loopback');
      }

      const { port } = address;
      const head = echoHeadOf(port, { expects: ['100-continue'], isClosing: true });
      const read = await continuedOn(port, { body: '{x', head });
      const refusal = await closedTextOn(
        port,
        head.replace('content-type: application/json', 'content-type: text/plain')
      );

      expect(statusesOf(read)).toEqual(['100', '400']);
      expect(statusesOf(refusal)).toEqual(['415']);

      for (const [options, status] of [
        [{ authority: 'a@b', expects: ['foo'] }, '400'],
        [{ expects: ['foo'] }, '417'],
        [{ expects: [','] }, '200'],
      ] as const) {
        const octets = echoHeadOf(port, { ...options, isClosing: true });
        expect(statusesOf(await closedTextOn(port, octets + '{}'))).toEqual([status]);
      }
    } finally {
      application.closeAllConnections();
      await new Promise<void>((resolve) => {
        application.close(() => {
          resolve();
        });
      });
    }
  }
});

// spec 15.12; Node's parser hands on each octet, whoever made the server
test("mounted on an application's server, takes an octet past ASCII in a field or a trailer it does not read, and answers 400 unmarked one in a field it reads", async () => {
  await using fixture = await startTranscoding();
  await using mounted = createHTTPGateway({ routes: HTTP_ROUTES, transport: fixture.memory });
  const application = createNodeServer((request, response) => {
    mounted.listener(request, response);
  });

  await new Promise<void>((resolve) => {
    application.listen(0, '127.0.0.1', resolve);
  });

  try {
    const address = application.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    // each character is one octet: é is the lone 0xE9, and é in UTF-8 its two
    const answerOf = async (
      field: string,
      framed = 'content-length: 2\r\n\r\n{}'
    ): Promise<string> => {
      const text = await closedTextOn(
        port,
        [
          'POST /api/Transcoding/echo HTTP/1.1',
          `host: 127.0.0.1:${String(port)}`,
          'content-type: application/json',
          'connection: close',
          field,
          framed,
        ].join('\r\n')
      );

      return `${text.slice(9, 12)}${/^bead-refusal:/imu.test(text) ? ' marked' : ''}`;
    };
    const trailed = (trailer: string): Promise<string> => {
      return answerOf('transfer-encoding: chunked', `\r\n2\r\n{}\r\n0\r\n${trailer}\r\n\r\n`);
    };

    expect(await answerOf('cookie: city=Montr\u00e9al')).toBe('200');
    expect(await answerOf('cookie: city=\u00c3\u0089vry')).toBe('200');
    expect(await answerOf('x-other: a\u009bb')).toBe('200');
    expect(await answerOf('accept: \u00e9')).toBe('400');
    expect(await answerOf('connection: \u00c3\u00a9')).toBe('400');
    expect(await trailed('x-other: \u00e9')).toBe('200');
    expect(await trailed('connection: \u00e9')).toBe('200');
    expect(await trailed('connection: a\u0000b')).toBe('400');
  } finally {
    application.closeAllConnections();
    await new Promise<void>((resolve) => {
      application.close(() => {
        resolve();
      });
    });
  }
});

// spec 15.12; transcoding 10.1
test('mounted on a server that does not listen to checkContinue, leaves Expect to it: one 100, then its refusal', async () => {
  // * past the 10 seconds a client waits for its 100, so that one that never comes fails by its poll
  test.setTimeout(30_000);
  await using fixture = await startTranscoding();
  await using mounted = createHTTPGateway({ routes: HTTP_ROUTES, transport: fixture.memory });
  const application = createNodeServer((request, response) => {
    mounted.listener(request, response);
  });

  await new Promise<void>((resolve) => {
    application.listen(0, '127.0.0.1', resolve);
  });

  try {
    const address = application.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    // * Node's server sends its 100 as the head comes; the gateway reads the body after it, and
    // refuses what its binding cannot read, its own 100 never sent
    const text = await continuedOn(port, {
      body: '{x',
      head: [
        'POST /api/Transcoding/echo HTTP/1.1',
        `host: 127.0.0.1:${String(port)}`,
        'content-type: application/json',
        'expect: 100-continue',
        'content-length: 2',
        'connection: close',
        '',
        '',
      ].join('\r\n'),
    });

    expect(statusesOf(text)).toEqual(['100', '400']);

    // * Node's own 417 before the gateway hears the request: to foo beside a host HTTP refuses,
    // and to a value that holds no member
    for (const [authority, value] of [
      ['a@b', 'foo'],
      [`127.0.0.1:${String(port)}`, ','],
    ] as const) {
      const refused = await closedTextOn(
        port,
        `${echoHeadOf(port, { authority, expects: [value], isClosing: true })}{}`
      );

      expect(statusesOf(refused), `${authority} ${value}`).toEqual(['417']);
    }
  } finally {
    application.closeAllConnections();
    await new Promise((resolve) => {
      application.close(resolve);
    });
  }
});

// spec 15.6, 15.12; transcoding 10.1; RFC 9110 §5.6.1.2, §10.1.1, §15.5.18; RFC 9113 §8.1
test("answers 417 on its own server to an Expect other than 100-continue alone after HTTP's own refusals and before its host, serves one that holds no member, and over HTTP/2 resets its stream NO_ERROR after the 417, its session kept", async () => {
  // * past the 10 seconds a client waits for its 100, so that one that never comes fails by its poll
  test.setTimeout(30_000);
  await using fixture = await startTranscoding();
  const { port } = fixture;

  // * its body declared and withheld, its connection not asked closed: the 417 first, no 100
  // before it, closing its connection, with none of the path's fields, then the socket's end
  for (const expects of [
    ['200-ok'],
    ['100-continue, foo'],
    ['100-continue', 'foo'],
    ['foo', '100-continue'],
    ['100-continue', '100-continue'],
    ['100-continue,'],
    ['100-continue', ''],
  ]) {
    const text = await closedTextOn(port, echoHeadOf(port, { expects }));
    const [head = '', body] = text.split('\r\n\r\n');
    const fields = head.toLowerCase().split('\r\n').slice(1);

    expect([statusesOf(text), body], expects.join(' | ')).toEqual([['417'], '']);
    expect(fields, expects.join(' | ')).toContain('connection: close');
    expect(
      fields.filter((field) => {
        return /^(?:bead-refusal|cache-control|vary|x-content-type-options):/u.test(field);
      }),
      expects.join(' | ')
    ).toEqual([]);
  }

  // one that holds no member, its body sent whole: its answer first, as with none
  for (const value of ['', ',']) {
    const text = await closedTextOn(
      port,
      `${echoHeadOf(port, { expects: [value], isClosing: true })}{}`
    );

    expect([statusesOf(text), text.endsWith('{}')], `expect: ${value}`).toEqual([['200'], true]);
  }

  // `100-continue` alone in any case: 100, then its body, then its answer
  const cased = await continuedOn(port, {
    body: '{}',
    head: echoHeadOf(port, { expects: ['100-Continue'], isClosing: true }),
  });

  expect(statusesOf(cased)).toEqual(['100', '200']);

  // HTTP's own 400 before it; the 417 before the host is judged, the lone token's 403 after it
  const answers: (string | undefined)[][] = [];

  for (const [authority, value] of [
    ['a@b', 'foo'],
    ['elsewhere.test', 'foo'],
    ['elsewhere.test', '100-continue'],
  ] as const) {
    const text = await closedTextOn(port, echoHeadOf(port, { authority, expects: [value] }));

    answers.push([...statusesOf(text), /\r\nbead-refusal: ([^\r]*)/iu.exec(text)?.[1]]);
  }

  expect(answers).toEqual([
    ['400', undefined],
    ['417', undefined],
    ['403', HTTP_REFUSALS.HOST],
  ]);

  // over HTTP/2, the stream left open: a whole 417, then its reset, then a book on its session
  await using secure = await startSecureTranscoding();
  await using raw = await rawSessionOverHTTP2(secure.port);

  raw.request(1, {
    fields: [
      ['content-type', 'application/json'],
      ['content-length', '8'],
      ['expect', 'foo'],
    ],
    isOpen: true,
    path: '/api/Transcoding/echo',
  });
  await raw.until((frames) => {
    return streamEndOf(frames, 1).isWhole;
  }, 10_000);
  // * the client never ends its stream: a reset read is the server's, within LINGER's bound
  await raw.until((frames) => {
    return streamEndOf(frames, 1).reset !== undefined;
  }, LINGER_MILLISECONDS);
  expect(streamEndOf(raw.frames, 1)).toEqual({
    isAfterReset: false,
    isWhole: true,
    reset: http2Constants.NGHTTP2_NO_ERROR,
    status: 417,
  });
  expect(await bookOn(raw, 3)).toBe(200);
});

// spec 15.12; transcoding 10.1; RFC 9112 §9.6
test('reads on behind its 417 to an Expect whose request to the gateway sends a large body at once, its client reading the 417', async () => {
  await using fixture = await startTranscoding();
  const body = Buffer.alloc(8_000_000);

  // * its 417 read whole, then its socket's end, a FIN or a reset: what it read on is dropped
  for (let run = 1; run <= 5; run += 1) {
    const text = await closedTextOn(
      fixture.port,
      Buffer.concat([
        Buffer.from(echoHeadOf(fixture.port, { expects: ['foo'], length: body.length }), 'latin1'),
        body,
      ])
    );
    const [head = '', rest] = text.split('\r\n\r\n');

    expect([statusesOf(text), rest], `run ${String(run)}`).toEqual([['417'], '']);
    expect(head.toLowerCase().split('\r\n'), `run ${String(run)}`).toContain('connection: close');
  }
});

// transcoding 10.1, 10.3; spec 15.12; RFC 9110 §10.1.1
test('refuses 503 past its bounds before any 100 its request expects', async () => {
  await using fixture = await startTranscoding({ maximumExchangesPerAddress: 1 });
  const abort = new AbortController();
  // * a call that hangs holds its address's one exchange, reached by the fixture's own count
  const hanging = send(fixture.port, {
    body: '{}',
    path: '/api/Transcoding/hang',
    signal: abort.signal,
  });

  hanging.catch(() => {});

  try {
    await until(() => {
      return fixture.counts.hanging === 1;
    });

    const text = await closedTextOn(
      fixture.port,
      echoHeadOf(fixture.port, { expects: ['100-continue'] })
    );
    const fields = text.split('\r\n\r\n')[0]?.toLowerCase().split('\r\n') ?? [];

    expect(statusesOf(text)).toEqual(['503']);
    expect(fields).toEqual(expect.arrayContaining(['bead-refusal: busy', 'retry-after: 1']));
  } finally {
    abort.abort();
  }
});

// transcoding 10.1; RFC 9113 §8.1
test('resets over HTTP/2 NO_ERROR the stream of a body refused 413 as it is read after its answer, its session kept', async () => {
  await using fixture = await startSecureTranscoding({ maximumBodyBytes: 1_024 });
  await using raw = await rawSessionOverHTTP2(fixture.port);

  // no length, and more than its bound sent, the stream left open: its 413 whole, then its reset
  raw.request(1, {
    body: Buffer.alloc(2_000, 0x20),
    fields: [['content-type', 'application/json']],
    isOpen: true,
    path: '/api/Transcoding/echo',
  });
  await raw.until((frames) => {
    return streamEndOf(frames, 1).isWhole;
  }, 10_000);
  await raw.until((frames) => {
    return streamEndOf(frames, 1).reset !== undefined;
  }, LINGER_MILLISECONDS);
  expect(streamEndOf(raw.frames, 1)).toEqual({
    isAfterReset: false,
    isWhole: true,
    reset: http2Constants.NGHTTP2_NO_ERROR,
    status: 413,
  });
  expect(await bookOn(raw, 3)).toBe(200);
});

// spec 15.12; RFC 9110 §10.1.1
test('sends 100 as an application route first reads its body and none after a final response', async () => {
  // * past the 10 seconds a client waits for its 100, so that one that never comes fails by its poll
  test.setTimeout(30_000);

  // over HTTP/1.1: a 100 as the route reads, then its answer; the answer alone from its head,
  // then the socket's end
  await using fixture = await startTranscoding({
    createServer: (listener) => {
      return createNodeServer((request, response) => {
        if (request.url?.startsWith('/app/') === true) {
          return (routeOfTheApplication(request, response), undefined);
        }

        listener(request, response);

        return undefined;
      });
    },
  });
  const read = await continuedOn(fixture.port, {
    body: 'hi',
    head: routedHeadOf('/app/read', { isClosing: true }),
  });

  expect([statusesOf(read), read.endsWith('\r\n\r\nhi')]).toEqual([['100', '200'], true]);
  expect(
    statusesOf(await closedTextOn(fixture.port, routedHeadOf('/app/head', { isClosing: false })))
  ).toEqual(['200']);

  // over HTTP/2, by order alone: a stream that answers from its head is never ended
  await using secure = await startTranscoding({
    createServer: (listener) => {
      return createSecureServer({ ...TLS_FIXTURE, allowHTTP1: true }, (request, response) => {
        if (request.url.startsWith('/app/')) {
          return (routeOfTheApplication(request, response), undefined);
        }

        listener(request, response);

        return undefined;
      });
    },
  });
  const session = connectHTTP2(`https://127.0.0.1:${String(secure.port)}`, {
    ca: TLS_FIXTURE.cert,
  });

  session.on('error', () => {});

  try {
    const heardOn = (path: string) => {
      const heard: string[] = [];
      const stream = session.request({
        ':method': 'POST',
        ':path': path,
        'content-length': '2',
        expect: '100-continue',
      });

      stream.on('continue', () => {
        heard.push('100');
      });
      stream.on('response', (fields) => {
        heard.push(String(fields[':status']));
      });
      stream.on('data', () => {});
      stream.on('error', () => {});

      return { heard, stream };
    };
    const reading = heardOn('/app/read');

    reading.stream.once('continue', () => {
      reading.stream.end('hi');
    });
    await until(() => {
      return reading.heard.length >= 2;
    }, 10_000);
    expect(reading.heard).toEqual(['100', '200']);

    const heading = heardOn('/app/head');

    await until(() => {
      return heading.heard.length >= 1;
    }, 10_000);
    expect(heading.heard).toEqual(['200']);
    heading.stream.close();
  } finally {
    session.close();
  }
});

// transcoding 7.8
test('answers an application failure the status its definitions give it, on a call and in a stream', async () => {
  // * a status the builder's list lacks, 451: the gateway takes any 7.8 does not refuse
  for (const status of [403, 451, 503]) {
    await using fixture = await startTranscoding({
      routes: HTTP_ROUTES.map((init) => {
        return { ...init, failureStatuses: { 1: status, 2: status } };
      }),
    });
    const failed = await send(fixture.port, {
      body: '{"detail":"no"}',
      path: '/api/Transcoding/fail',
    });

    expect(failed.status).toBe(status);
    expect(JSON.parse(failed.body)).toMatchObject({
      code: 1,
      detail: 'no',
      scope: 'application',
      status,
    });
    expect(failed.headers['cache-control']).toBe('no-store');

    const stream = await send(fixture.port, {
      body: '{"from":2}',
      headers: { accept: 'text/event-stream' },
      path: '/api/Transcoding/ticks',
    });
    const terminal = /event: failure\nid: \d+\ndata: (.+)/u.exec(stream.body)?.[1];

    expect(stream.status).toBe(200);
    expect(JSON.parse(terminal ?? 'null')).toMatchObject({ code: 2, scope: 'application', status });
  }
});

// transcoding 7.8
test('keeps the failure statuses it judged as it was built, whatever its caller changes after', async () => {
  const failureStatuses: Record<number, number> = { 1: 409 };
  await using fixture = await startTranscoding({
    routes: HTTP_ROUTES.map((init) => {
      return { ...init, failureStatuses };
    }),
  });

  // ! 401 with no WWW-Authenticate breaks RFC 9110 15.5.2: the gateway refuses it as it is built
  failureStatuses[1] = 401;

  const failed = await send(fixture.port, {
    body: '{"detail":"no"}',
    path: '/api/Transcoding/fail',
  });

  expect(failed.status).toBe(409);
});

// transcoding 7.8
test('refuses as it is built a failure status its response cannot keep, or of a code its catalogue lacks', () => {
  const tables: Record<string, number>[] = [
    ...[200, 399, 401, 405, 407, 408, 417, 421, 425, 426, 600, 999, 400.5].map((status) => {
      return { 1: status };
    }),
    { 99: 409 },
    { '01': 409 },
  ];

  for (const failureStatuses of tables) {
    expect(() => {
      return createHTTPGateway({
        routes: HTTP_ROUTES.map((init) => {
          return { ...init, failureStatuses };
        }),
        transport: createMemoryTransportServer(),
      });
    }, JSON.stringify(failureStatuses)).toThrow(/failure statuses take a code of its catalogue/u);
  }
});
