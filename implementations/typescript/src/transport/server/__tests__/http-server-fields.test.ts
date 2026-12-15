import { EventEmitter, once } from 'node:events';
import { createServer as createHTTPServer, type IncomingMessage } from 'node:http';
import {
  connect as connectHTTP2,
  createServer as createHTTP2Server,
  type Http2ServerRequest,
} from 'node:http2';
import { connect as connectTcp } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { EnvelopeKind } from '../../../router/shared/constants';
import { createTestClock, tcpSocketsClosed, timersBy } from '../../shared/__tests__/fixtures';
import { noop } from '../../shared/noop';
import {
  AFTER_HEADER,
  BEAD_MEDIA_TYPE,
  CONNECTION_TOKEN_HEADER,
  ENVELOPE_KINDS,
  LISTEN_HEADER,
  REFUSAL_HEADER,
  HTTP_REFUSALS,
  SEQUENCE_HEADER,
  WAIT_HEADER,
} from '../http-transport-server';
import {
  closingOf,
  continueBody,
  countOf,
  endClosing,
  hasBody,
  headerOf,
  ignoreExpectations,
  type IExchangeIn,
  inTurn,
  MAXIMUM_UNSERVED_REQUESTS,
  UNSERVED_REQUESTS_BUDGET,
  isBeadBody,
  isExpectationFailed,
  joinedOf,
  linesOf,
  listeningOf,
  routeExpectations,
  targetOf,
} from '../http-server-fields';
import type {
  IHTTPRequestLike,
  IHTTPResponseLike,
  IHTTPServerLike,
  TransportServerConnectionHandle,
} from '../types';
import {
  BEARER,
  PAGE,
  batchOf,
  bytesOf,
  envelopeOf,
  fieldsOf,
  host,
  namesOf,
  post,
  preflightAnswerOf,
  rawAnswerOf,
  rawConnectOf,
  refusalsOf,
  requestLikeOf,
  startScripted,
  startTransport,
  statusesOf,
} from './http-transport-server-fixtures';

// interfaces

// the part of a response a bare server's route writes, over HTTP/1 or HTTP/2
interface IRouteResponse {
  readonly headersSent: boolean;
  end(): unknown;
  writeContinue(): unknown;
  writeHead(status: number, headers?: Record<string, string>): unknown;
}

// helpers

/** The fields every response on the path carries but HTTP's own 400, and the one CORS names. */
const PATH_FIELDS = [
  'access-control-allow-origin',
  'cache-control',
  'vary',
  'x-content-type-options',
] as const;

/** What every answer to {@link PAGE} carries of CORS once its origin is judged, but a preflight's. */
const NAMED_ANSWER = Object.freeze({
  'access-control-allow-credentials': null,
  'access-control-allow-methods': null,
  'access-control-allow-headers': null,
  'access-control-max-age': null,
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'access-control-allow-origin': PAGE,
  'access-control-expose-headers': '*',
  vary: 'Origin',
});

/** What an answer that names no origin carries of CORS. */
const UNNAMED_ANSWER = Object.freeze({
  'access-control-allow-credentials': null,
  'access-control-allow-methods': null,
  'access-control-allow-headers': null,
  'access-control-max-age': null,
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'access-control-allow-origin': null,
  'access-control-expose-headers': null,
  vary: 'Origin',
});

/**
 * A fake of Node's HTTP/1 socket, as the bound of its read touches it: its pauses and resumes
 * counted, each resume telling its `resume` as Node's does, and its destroys counted.
 */
const pausableOf = (socket: { writableEnded?: boolean } = {}) => {
  const state = { destroys: 0, isPaused: false, pauses: 0, resumes: 0 };
  const emitter = Object.assign(new EventEmitter(), {
    ...socket,
    destroy: () => {
      state.destroys += 1;
    },
    pause: () => {
      state.isPaused = true;
      state.pauses += 1;
    },
    resume: () => {
      state.isPaused = false;
      state.resumes += 1;
      emitter.emit('resume');
    },
  });

  return { socket: emitter, state };
};

/** A request on `socket` handed to `inTurn` behind an answer under way; its response, to emit. */
const unservedOn = (socket: IHTTPRequestLike['socket'], serve: () => void): EventEmitter => {
  const request: IHTTPRequestLike = { ...requestLikeOf([]), httpVersionMajor: 1, socket };
  const response = Object.assign(new EventEmitter(), { socket: null });

  inTurn({ request, response: response as unknown as IHTTPResponseLike }, serve);

  return response;
};

// definition

test.describe('createHTTPTransportServer', () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  test('answers a request without a Host, with two, or with one that is no host, 400 as HTTP does, unmarked', async () => {
    // the status, the mark and the body of a connect whose `Host` lines are `hosts`, once the
    // server closed its socket; a body in chunks read whole
    const answerOf = async (port: number, hostLines: readonly string[]) => {
      const socket = connectTcp(port, host);
      let text = '';

      socket.on('data', (chunk: Buffer) => {
        text += chunk.toString('latin1');
      });
      await once(socket, 'connect');
      socket.write(
        'POST /bead HTTP/1.1\r\n' +
          hostLines
            .map((line) => {
              return `Host: ${line}\r\n`;
            })
            .join('') +
          `Content-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`
      );
      await once(socket, 'close');

      const [head = '', body = ''] = text.split(/\r\n\r\n(?<body>.*)/su);

      return [
        Number(head.split(' ')[1]),
        new RegExp(`${REFUSAL_HEADER}: (.*)\r\n`, 'iu').exec(head)?.[1] ?? null,
        /transfer-encoding: chunked/iu.test(head) && body === '0\r\n\r\n' ? '' : body,
      ];
    };

    // its head is the HTTP server's own, Node's for a `Host` missing, whether the server takes
    // every host or names some
    for (const hosts of [undefined, ['bead.test']]) {
      await using started = await startTransport({ hosts });
      const port = Number(new URL(started.url).port);
      const refusals = refusalsOf(started.server);

      expect(
        await Promise.all(
          [
            [],
            ['bead.test', 'elsewhere.test'],
            ['elsewhere.test', 'bead.test'],
            ['bead.test', 'bead.test'],
            ['bad host'],
          ].map((hostLines) => {
            return answerOf(port, hostLines);
          })
        )
      ).toEqual(
        Array.from({ length: 5 }, () => {
          return [400, null, ''];
        })
      );
      expect(namesOf(started.events, 'connection')).toEqual([]);
      expect(refusals).toEqual([]);
    }
  });
});

test.describe('createHTTPTransportServer, its edges', () => {
  test('checks every request field for visible bytes and edge whitespace before admission', async () => {
    const { events, fake, server } = await startScripted({ hosts: ['bead.test'] });
    const refusals = refusalsOf(server);
    const cases: [string, string, number, string | undefined][] = [
      ['origin', 'http://a.example\tb', 403, HTTP_REFUSALS.ORIGIN],
      ['x-other', 'x \ty', 201, undefined],
      ['x-other', '', 201, undefined],
    ];

    for (const name of ['host', 'origin', 'x-other', 'bead-after']) {
      for (const value of ['café', 'a\u0007b', 'x ']) {
        cases.push([name, value, 400, undefined]);
      }
    }

    try {
      for (const [name, value, status, reason] of cases) {
        const before = namesOf(events, 'connection').length;
        const { response } = fake.exchange({
          headers: { host: 'bead.test', 'content-type': BEAD_MEDIA_TYPE, [name]: value },
        });

        expect([response.status, response.headers?.[REFUSAL_HEADER]], `${name}: ${value}`).toEqual([
          status,
          reason,
        ]);
        expect(namesOf(events, 'connection')).toHaveLength(before + (status === 201 ? 1 : 0));
      }

      expect(server.clients).toHaveLength(2);
      expect(
        refusals.map((refusal) => {
          return refusal.reason;
        })
      ).toEqual([HTTP_REFUSALS.ORIGIN]);
    } finally {
      await server.stop();
    }
  });

  test('reads any target without throwing, a Content-Type given twice as no type, and HTTP/2’s authority as the host', async () => {
    const { fake, server } = await startScripted({ hosts: ['bead.example'] });
    const statusOf = (
      headers: Record<string, string | string[]>,
      { url, httpVersionMajor }: { httpVersionMajor?: number; url?: string } = {}
    ) => {
      const { response } = fake.exchange({
        headers: { host: 'bead.example', ...headers },
        ...(httpVersionMajor === undefined ? {} : { httpVersionMajor }),
        ...(url === undefined ? {} : { url }),
      });

      return [response.status, response.headers?.[REFUSAL_HEADER]];
    };
    const bead = { 'content-type': BEAD_MEDIA_TYPE };

    expect([
      statusOf({ 'content-type': [BEAD_MEDIA_TYPE, 'text/plain'] }),
      statusOf(bead, { url: '//:99999/bead' }),
      statusOf(bead, { url: '//[' }),
      statusOf(bead, { url: '/bead?after=1' }),
      statusOf({ ...bead, origin: 'not an origin' }),
      statusOf({ ...bead, host: 'rebound.example' }),
      // an HTTP/1.1 request with no host, which HTTP refuses of its own, unmarked
      statusOf({ 'content-type': BEAD_MEDIA_TYPE, host: [] as unknown as string }),
      // HTTP/2 names its host by its authority, and a browser's origin matches it
      statusOf(
        {
          ':authority': 'bead.example:8443',
          'content-type': BEAD_MEDIA_TYPE,
          host: undefined as unknown as string,
          origin: 'https://bead.example:8443',
        },
        { httpVersionMajor: 2 }
      ),
      statusOf({}),
      // HTTP/2's authority before a host beside it, one way and the other
      statusOf(
        { ':authority': 'bead.example', 'content-type': BEAD_MEDIA_TYPE, host: 'rebound.example' },
        { httpVersionMajor: 2 }
      ),
      statusOf(
        { ':authority': 'rebound.example', 'content-type': BEAD_MEDIA_TYPE, host: 'bead.example' },
        { httpVersionMajor: 2 }
      ),
      // a target in absolute-form names the authority, its Host ignored but for being one, its
      // path read after it, and its query by no exchange
      statusOf(bead, { url: 'http://bead.example:8443/bead' }),
      statusOf({ ...bead, host: 'rebound.example' }, { url: 'https://bead.example/bead' }),
      statusOf({ ...bead, host: 'bad host' }, { url: 'http://localhost/bead?after=1' }),
      // its scheme read in any case, and a target holding a #, which HTTP refuses of its own
      statusOf(bead, { url: 'HTTP://bead.example/bead' }),
      statusOf(bead, { url: 'hTtPs://bead.example/bead#after' }),
      statusOf(bead, { url: '/bead#/elsewhere' }),
      statusOf(bead, { url: 'http://rebound.example/bead' }),
      statusOf(bead, { url: 'http://bead.example' }),
      statusOf(bead, { url: 'http://bead.example?after=1' }),
      // and HTTP refuses one that names no host, a colon with no port and a userinfo among them,
      // another scheme's, or one beside two Host lines
      statusOf(bead, { url: 'http:///bead' }),
      statusOf(bead, { url: 'http://a%41.test/bead' }),
      statusOf(bead, { url: 'http://127.0.0.1:/bead' }),
      statusOf(bead, { url: 'http://user@bead.example/bead' }),
      statusOf(bead, { url: 'ftp://bead.example/bead' }),
      statusOf(
        { ...bead, host: ['bead.example', 'bead.example'] },
        { url: 'http://bead.example/bead' }
      ),
      statusOf({ ...bead, host: '' }),
      statusOf(bead, { url: '/' }),
      statusOf({ ...bead, host: 'rebound.example' }, { url: 'http://bead.example/bead' }),
      // its path matched as it came, an octet percent-encoded not the letter it encodes, %23 a
      // character of its path or its query
      statusOf(bead, { url: '/b%65ad' }),
      statusOf(bead, { url: '/bead%23' }),
      statusOf(bead, { url: '/bead?a%23b' }),
    ]).toEqual([
      [415, HTTP_REFUSALS.TYPE],
      [404, HTTP_REFUSALS.PATH],
      [404, HTTP_REFUSALS.PATH],
      [201, undefined],
      [403, HTTP_REFUSALS.ORIGIN],
      [403, HTTP_REFUSALS.HOST],
      [400, undefined],
      [201, undefined],
      [415, HTTP_REFUSALS.TYPE],
      [201, undefined],
      [403, HTTP_REFUSALS.HOST],
      [201, undefined],
      [201, undefined],
      [201, undefined],
      [201, undefined],
      [400, undefined],
      [400, undefined],
      [403, HTTP_REFUSALS.HOST],
      [404, HTTP_REFUSALS.PATH],
      [404, HTTP_REFUSALS.PATH],
      [400, undefined],
      [400, undefined],
      [400, undefined],
      [400, undefined],
      [400, undefined],
      [400, undefined],
      [403, HTTP_REFUSALS.HOST],
      [404, HTTP_REFUSALS.PATH],
      [201, undefined],
      [404, HTTP_REFUSALS.PATH],
      [404, HTTP_REFUSALS.PATH],
      [201, undefined],
    ]);
    // a target HTTP refuses names no path, read alone as it is never read past that refusal
    expect(
      ['ftp://bead.example/bead', '/bead?after=1'].map((url) => {
        return targetOf({ ...requestLikeOf([]), url });
      })
    ).toEqual([undefined, { path: '/bead' }]);

    // HTTP/2's authority that is no host resets its stream, nothing written
    const reset = fake.exchange({
      headers: { ':authority': 'localhost:', 'content-type': BEAD_MEDIA_TYPE },
      httpVersionMajor: 2,
    });

    expect([reset.response.status, reset.response.isDestroyed]).toEqual([undefined, true]);

    const { response } = fake.exchange({ headers: bead, httpVersion: '1.0' });
    const absolute = fake.exchange({
      headers: bead,
      httpVersion: '1.0',
      url: 'http://bead.example/bead',
    });
    // no target at all: the root, which is not the path
    const untargeted = fake.exchange({
      headers: { ...bead, host: 'bead.example' },
      url: undefined,
    });

    // no host at all, which an HTTP/1.0 request may name, where hosts are listed; and none beside
    // a target in absolute-form, which names it
    expect([response.status, absolute.response.status]).toEqual([403, 201]);
    expect(untargeted.response.headers?.[REFUSAL_HEADER]).toBe(HTTP_REFUSALS.PATH);
    await server.stop();
    await using started = await startTransport({ hosts: ['bead.example'] });
    const port = Number(new URL(started.url).port);

    const answerOf = async (target: string) => {
      const { answer } = await rawAnswerOf(
        port,
        `POST ${target} HTTP/1.1\r\nHost: bead.example\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`
      );

      return answer;
    };

    // a target with no authority, or holding what a page's browser always percent-encodes
    for (const target of ['http:///', '/be"ad', 'hTtP://127.0.0.1/be{}ad']) {
      expect(await answerOf(target), target).toEqual([400, null]);
    }
    expect(namesOf(started.events, 'connection')).toEqual([]);
    // its scheme in any case, and a # anywhere refused, whatever follows it
    expect(await answerOf('HTTP://127.0.0.1/elsewhere')).toEqual([404, HTTP_REFUSALS.PATH]);
    for (const target of ['/elsewhere#/bead', '/bead#x', 'http://127.0.0.1/bead#x']) {
      expect(await answerOf(target), target).toEqual([400, null]);
    }
    expect(namesOf(started.events, 'connection')).toEqual([]);
  });

  test('tells a header given empty from one absent: an empty token is malformed, an empty origin refused, an empty encoding taken as one absent, an empty listen none', async () => {
    const { connectScripted, fake, server } = await startScripted();
    const { connectionToken } = connectScripted();
    const statusOf = (headers: Record<string, string>) => {
      const { response } = fake.exchange({
        headers: { 'content-type': BEAD_MEDIA_TYPE, ...headers },
      });

      return [response.status, response.headers?.[REFUSAL_HEADER]];
    };

    expect([
      statusOf({ [CONNECTION_TOKEN_HEADER]: '' }),
      statusOf({ origin: '' }),
      statusOf({ [CONNECTION_TOKEN_HEADER]: connectionToken, 'content-encoding': '' }),
      statusOf({ [LISTEN_HEADER]: '' }),
    ]).toEqual([
      [400, HTTP_REFUSALS.MALFORMED],
      [403, HTTP_REFUSALS.ORIGIN],
      statusOf({ [CONNECTION_TOKEN_HEADER]: connectionToken }),
      [400, HTTP_REFUSALS.MALFORMED],
    ]);
    await server.stop();
  });
});

test.describe('createHTTPTransportServer, listening', () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  // spec 15.6, 15.9
  test('reads a listen’s counts from bead-after and bead-wait, a field given as several lines joined, and refuses 400 a listen without bead-after, whatever its target holds', async () => {
    const clock = createTestClock();
    const {
      connectScripted,
      events: startedEvents,
      fake,
      listenOf,
      server,
    } = await startScripted({
      clock,
      inactivityTimeout: Infinity,
    });
    const { connectionHandle, connectionToken } = connectScripted({ isListening: true });
    const notification = envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1 });
    const statusOf = (exchange: ReturnType<typeof listenOf>) => {
      return [exchange.response.status, exchange.response.headers?.[REFUSAL_HEADER]];
    };
    const at = (url: string, counts: Record<string, string>) => {
      return fake.exchange({
        headers: { [CONNECTION_TOKEN_HEADER]: connectionToken, ...counts },
        method: 'GET',
        url,
      });
    };

    await server.send({ data: notification }, connectionHandle);

    // Items of RFC 9651 whose bare item is an Integer of 0 or more, each field's lines joined
    // before they are read: two lines are a list, which no Item is
    expect([
      statusOf(listenOf(connectionToken, { after: ['0', '0'], wait: '0' })),
      statusOf(listenOf(connectionToken, { wait: ['0', '1'] })),
      statusOf(listenOf(connectionToken, { after: '0, 0' })),
      statusOf(listenOf(connectionToken, { after: '' })),
      statusOf(listenOf(connectionToken, { after: '1.0' })),
      statusOf(listenOf(connectionToken, { after: '"1"' })),
      statusOf(listenOf(connectionToken, { after: '-1' })),
      statusOf(listenOf(connectionToken, { after: '0', wait: '?1' })),
      statusOf(listenOf(connectionToken, { after: '0;X=1' })),
      // without bead-after, its counts in the query or not
      statusOf(listenOf(connectionToken, { after: null, wait: '0' })),
      statusOf(at('/bead?after=0&wait=0', {})),
    ]).toEqual(
      Array.from({ length: 11 }, () => {
        return [400, HTTP_REFUSALS.MALFORMED];
      })
    );

    // with it, whatever its query: its parameters ignored, -0 read as 0
    const brought = at('/bead?after=5&x=1', {
      [AFTER_HEADER]: '-0;x=1',
      [WAIT_HEADER]: '0;y="a;b"',
    });

    expect([
      brought.response.status,
      brought.response.headers?.[SEQUENCE_HEADER],
      [...(brought.response.body ?? [])],
    ]).toEqual([200, '1', batchOf(notification)]);

    for (const url of ['/bead?after=5&x=1', '/bead?', '/bead']) {
      const response = at(url, {
        [AFTER_HEADER]: '0',
        ...(url === '/bead' ? {} : { [WAIT_HEADER]: '0' }),
      }).response;

      expect([
        response.status,
        response.headers?.[SEQUENCE_HEADER],
        [...(response.body ?? [])],
      ]).toEqual([200, '1', batchOf(notification)]);
    }
    expect(statusOf(at('/bead', { [AFTER_HEADER]: '1;x=1', [WAIT_HEADER]: '0;y="a;b"' }))).toEqual([
      204,
      undefined,
    ]);

    // a bead-wait left out is 0, answered at once; one given, held as long
    const { armed } = timersBy(clock, () => {
      expect(statusOf(at('/bead?', { [AFTER_HEADER]: '1' }))).toEqual([204, undefined]);
    });
    let waiting: ReturnType<typeof at> | undefined;
    const held = timersBy(clock, () => {
      waiting = at('/bead', { [AFTER_HEADER]: '1', [WAIT_HEADER]: '500' });
    });

    expect([
      armed,
      held.armed.map(({ delay }) => {
        return delay;
      }),
    ]).toEqual([[], [500]]);
    expect(waiting?.response.status).toBeUndefined();
    clock.tick(500);
    expect(waiting?.response.status).toBe(204);
    expect(namesOf(startedEvents, 'close')).toEqual([]);
    await server.stop();
  });
});

/** A preflight from `origin` (Fetch §3.3.2): an `OPTIONS` naming the method it asks for, and its fields. */
const preflight = (
  url: string,
  {
    fields,
    method,
    origin = PAGE,
  }: { fields?: string | undefined; method: string; origin?: string }
) => {
  return fetch(url, {
    headers: {
      'access-control-request-method': method,
      origin,
      ...(fields === undefined ? {} : { 'access-control-request-headers': fields }),
    },
    method: 'OPTIONS',
  });
};

test.describe('createHTTPTransportServer, CORS', () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  // spec 15.6, 15.12
  test('answers a preflight from an origin it names 204, naming it, the methods, Authorization, the fields it asks for in its lines joined and any other field, for 7200 seconds, and tells no refusal', async () => {
    await using started = await startTransport({ origins: [PAGE] });
    const { events, server, url } = started;
    const refusals = refusalsOf(server);
    // what a page asks before a connect, before a listen at the connection's one URL, and of a
    // method the server does not take, which its browser refuses against the answer
    const asked = [
      'bead-listen,content-type,traceparent',
      'bead-listen,content-type,traceparent,sentry-trace,baggage',
      'bead-after,bead-connection-token,bead-wait',
      undefined,
    ];
    const answers = [
      await preflight(url, { fields: asked[0], method: 'POST' }),
      await preflight(url, { fields: asked[1], method: 'POST' }),
      await preflight(url, { fields: asked[2], method: 'GET' }),
      await preflight(url, { method: 'PUT' }),
    ];

    for (const [index, answer] of answers.entries()) {
      const expected = preflightAnswerOf(asked[index]);

      expect([answer.status, fieldsOf(answer.headers, expected), await bytesOf(answer)]).toEqual([
        204,
        expected,
        [],
      ]);
    }

    // what it asks in two field lines, joined as one value (RFC 9110 §5.3), and nothing asked
    // when the field is empty
    const scripted = await startScripted({ origins: [PAGE] });
    const preflightScripted = (lines: string[]) => {
      return scripted.fake.exchange({
        headers: {
          'access-control-request-headers': lines,
          'access-control-request-method': 'GET',
          origin: PAGE,
        },
        method: 'OPTIONS',
      }).response;
    };

    expect([
      preflightScripted(['bead-after', 'bead-wait']).headers?.['access-control-allow-headers'],
      preflightScripted(['']).headers?.['access-control-allow-headers'],
    ]).toEqual(['authorization, bead-after, bead-wait, *', 'authorization, *']);
    await scripted.server.stop();

    const port = Number(new URL(url).port);

    for (const lines of [
      'Access-Control-Request-Headers: bead-after\r\nAccess-Control-Request-Headers: bead-wait\r\n',
      'Access-Control-Request-Headers:\r\n',
    ]) {
      const answered = await rawAnswerOf(
        port,
        `OPTIONS /bead HTTP/1.1\r\nHost: ${host}:${String(port)}\r\nOrigin: ${PAGE}\r\nAccess-Control-Request-Method: GET\r\n${lines}\r\n`
      );
      const expected = preflightAnswerOf(
        lines.includes('bead-after') ? 'bead-after, bead-wait' : undefined
      );

      expect(answered.answer).toEqual([204, null]);
      expect(
        fieldsOf(
          {
            get: (name) => {
              return answered.fields.get(name);
            },
          },
          expected
        )
      ).toEqual(expected);
    }
    // no refusal, and no connection drawn
    expect(refusals).toEqual([]);
    expect([namesOf(events, 'connection'), server.clients]).toEqual([[], []]);

    const bare = await fetch(url, { headers: { origin: PAGE }, method: 'OPTIONS' });

    expect([bare.status, bare.headers.get(REFUSAL_HEADER)]).toEqual([405, HTTP_REFUSALS.METHOD]);
    expect(await bytesOf(bare)).toEqual([]);
    await expect
      .poll(() => {
        return refusals.length;
      })
      .toBe(1);
    expect(
      refusals.map(({ reason }) => {
        return reason;
      })
    ).toEqual([HTTP_REFUSALS.METHOD]);
  });

  // spec 15.4, 15.9, 15.12
  test('names an origin it names on every answer it writes to it once that origin is judged, a batch and a refusal among them, and exposes every field', async () => {
    await using started = await startTransport({ origins: [PAGE] });
    const { events, server, url } = started;
    const headers = { origin: PAGE };
    const named: unknown[] = [];
    const reasons: (string | null)[] = [];
    const name = async (answered: Response | Promise<Response>) => {
      const response = await answered;

      named.push([response.status, fieldsOf(response.headers, NAMED_ANSWER)]);
      reasons.push(response.headers.get(REFUSAL_HEADER));

      return response;
    };

    // a connect that listens, its token read
    const drawn = await name(post(url, { headers: { ...headers, [LISTEN_HEADER]: '?1' } }));
    const connectionToken = drawn.headers.get(CONNECTION_TOKEN_HEADER) ?? '';
    const connectionHandle = server.clients.at(-1)
      ?.connectionHandle as TransportServerConnectionHandle;

    // a request with its Authorization, its head going 40 ms after it is handed on, then answered
    const request = post(url, {
      body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 1 }),
      connectionToken,
      headers: { ...headers, authorization: BEARER },
    });
    const head = await name(request);

    await server.send({ data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 }) }, connectionHandle);
    expect(await bytesOf(head)).toEqual([...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 1 })]);

    // one answered as it is handed on, in one go
    server.on('message', ({ data }) => {
      if ((data as Uint8Array)[7] === 3) {
        void server.send(
          { data: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 3 }) },
          connectionHandle
        );
      }
    });
    for (const authorization of [undefined, BEARER]) {
      const response = await name(
        post(url, {
          body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 3 }),
          connectionToken,
          headers: { ...headers, ...(authorization === undefined ? {} : { authorization }) },
        })
      );

      expect(await bytesOf(response)).toEqual([
        ...envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 3 }),
      ]);
    }
    await name(
      post(url, {
        body: envelopeOf(ENVELOPE_KINDS.RESULT, { callId: 5 }),
        connectionToken,
        headers,
      })
    );

    // a batch
    await server.send(
      { data: envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1 }) },
      connectionHandle
    );
    const batch = await name(
      fetch(url, {
        headers: {
          ...headers,
          [AFTER_HEADER]: '0',
          [CONNECTION_TOKEN_HEADER]: connectionToken,
          [WAIT_HEADER]: '0',
        },
      })
    );

    expect(batch.headers.get(SEQUENCE_HEADER)).toBe('1');
    expect(await bytesOf(batch)).toEqual(
      batchOf(envelopeOf(EnvelopeKind.NOTIFICATION, { callId: 1 }))
    );
    const empty = await name(
      fetch(url, {
        headers: {
          ...headers,
          [AFTER_HEADER]: '1',
          [CONNECTION_TOKEN_HEADER]: connectionToken,
          [WAIT_HEADER]: '0',
        },
      })
    );

    expect(await bytesOf(empty)).toEqual([]);

    // refusals once the origin is judged: an OPTIONS that is no preflight, a body of another type,
    // a token that is none
    const bare = await name(fetch(url, { headers, method: 'OPTIONS' }));
    await name(
      post(url, { connectionToken, headers: { ...headers, 'content-type': 'text/plain' } })
    );
    await name(
      post(url, {
        body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 7 }),
        connectionToken,
        headers: { ...headers, 'content-type': 'text/plain' },
      })
    );
    await name(fetch(url, { headers, method: 'PUT' }));
    await name(post(url, { connectionToken: 'not-a-token', headers }));
    await name(
      fetch(url, {
        headers: { ...headers, [CONNECTION_TOKEN_HEADER]: 'not a token' },
        method: 'DELETE',
      })
    );

    // a DELETE, and an exchange after it
    await name(
      fetch(url, {
        headers: { ...headers, [CONNECTION_TOKEN_HEADER]: connectionToken },
        method: 'DELETE',
      })
    );
    await name(post(url, { connectionToken, headers }));
    await name(
      post(url, {
        body: envelopeOf(ENVELOPE_KINDS.REQUEST, { callId: 9 }),
        connectionToken,
        headers,
      })
    );

    expect(named).toEqual(
      [201, 200, 200, 200, 204, 200, 204, 405, 415, 415, 405, 400, 400, 204, 404, 404].map(
        (status) => {
          return [status, NAMED_ANSWER];
        }
      )
    );
    expect(reasons).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      HTTP_REFUSALS.METHOD,
      HTTP_REFUSALS.TYPE,
      HTTP_REFUSALS.TYPE,
      HTTP_REFUSALS.METHOD,
      HTTP_REFUSALS.MALFORMED,
      HTTP_REFUSALS.MALFORMED,
      null,
      HTTP_REFUSALS.CONNECTION_UNKNOWN,
      HTTP_REFUSALS.CONNECTION_UNKNOWN,
    ]);
    expect(bare.headers.get('allow')).toBe('GET, POST, DELETE');
    expect(namesOf(events, 'message')).toHaveLength(4);
  });

  // spec 15.6, 15.12
  test('names no origin to its own, to a request with none, to one it does not take, nor before the origin is judged, and varies every answer by Origin but HTTP’s own 400', async () => {
    await using started = await startTransport({ origins: [PAGE] });
    const { server, url } = started;
    const refusals = refusalsOf(server);
    const port = Number(new URL(url).port);
    const authority = `${host}:${String(port)}`;
    const answerOf = async (head: string) => {
      const { answer, fields } = await rawAnswerOf(port, head);

      return [
        ...answer,
        fieldsOf(
          {
            get: (field) => {
              return fields.get(field);
            },
          },
          UNNAMED_ANSWER
        ),
      ];
    };
    const unnamed = (status: number, reason: string | null) => {
      return [status, reason, UNNAMED_ANSWER];
    };

    expect([
      // its own origin, and none
      await answerOf(rawConnectOf(authority, `Origin: http://${authority}\r\n`)),
      await answerOf(rawConnectOf(authority)),
      // a preflight from its own origin, and from none: no CORS request, so a method it does not take
      await answerOf(
        `OPTIONS /bead HTTP/1.1\r\nHost: ${authority}\r\nOrigin: http://${authority}\r\n` +
          'Access-Control-Request-Method: POST\r\n\r\n'
      ),
      await answerOf(
        `OPTIONS /bead HTTP/1.1\r\nHost: ${authority}\r\nAccess-Control-Request-Method: POST\r\n\r\n`
      ),
      // an origin it does not take
      await answerOf(rawConnectOf(authority, 'Origin: https://elsewhere.test\r\n')),
      await answerOf(
        `OPTIONS /bead HTTP/1.1\r\nHost: ${authority}\r\nOrigin: https://elsewhere.test\r\nAccess-Control-Request-Method: POST\r\n\r\n`
      ),
      // a page it names, before its origin is judged: by a host it does not take, at another path
      await answerOf(
        `OPTIONS /bead HTTP/1.1\r\nHost: rebind.example\r\nOrigin: ${PAGE}\r\n` +
          'Access-Control-Request-Method: POST\r\n\r\n'
      ),
      await answerOf(
        `OPTIONS /elsewhere HTTP/1.1\r\nHost: ${authority}\r\nOrigin: ${PAGE}\r\n` +
          'Access-Control-Request-Method: POST\r\n\r\n'
      ),
      await answerOf(rawConnectOf(authority, `${CONNECTION_TOKEN_HEADER}: short\r\n`)),
    ]).toEqual([
      unnamed(201, null),
      unnamed(201, null),
      unnamed(405, HTTP_REFUSALS.METHOD),
      unnamed(405, HTTP_REFUSALS.METHOD),
      unnamed(403, HTTP_REFUSALS.ORIGIN),
      unnamed(403, HTTP_REFUSALS.ORIGIN),
      unnamed(403, HTTP_REFUSALS.HOST),
      unnamed(404, HTTP_REFUSALS.PATH),
      unnamed(400, HTTP_REFUSALS.MALFORMED),
    ]);
    expect(
      refusals.map(({ reason }) => {
        return reason;
      })
    ).toEqual([
      HTTP_REFUSALS.METHOD,
      HTTP_REFUSALS.METHOD,
      HTTP_REFUSALS.ORIGIN,
      HTTP_REFUSALS.ORIGIN,
      HTTP_REFUSALS.HOST,
      HTTP_REFUSALS.PATH,
      HTTP_REFUSALS.MALFORMED,
    ]);

    // HTTP's own 400, from a page it names: two hosts, and a field of an octet past ASCII
    for (const fields of [`Host: ${authority}\r\n`, 'X-Other: café\r\n', 'X-Other: a\u0007b\r\n']) {
      const { answer, fields: carried } = await rawAnswerOf(
        port,
        rawConnectOf(authority, `Origin: ${PAGE}\r\n${fields}`)
      );

      expect([
        ...answer,
        ...PATH_FIELDS.filter((field) => {
          return carried.has(field);
        }),
      ]).toEqual([400, null]);
    }
    const malformed = await rawAnswerOf(
      port,
      `POST http://localhost:/bead HTTP/1.1\r\nHost: ${authority}\r\nOrigin: ${PAGE}\r\nContent-Type: ${BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n`
    );

    expect(malformed.answer).toEqual([400, null]);
    expect(
      PATH_FIELDS.filter((field) => {
        return malformed.fields.has(field);
      })
    ).toEqual([]);
    expect(refusals).toHaveLength(7);
  });
});

test.describe('createHTTPTransportServer, the refusals it tells', () => {
  test.afterAll(async () => {
    await tcpSocketsClosed();
  });

  test('answers 400 unmarked, with none of the path’s fields, a field holding a control character other than HTAB or an octet past ASCII, and tells nothing', async () => {
    for (const origins of [undefined, ['http://a.example']]) {
      await using started = await startTransport({ origins });
      const refusals = refusalsOf(started.server);
      const port = Number(new URL(started.url).port);
      const authority = `${host}:${String(port)}`;
      // in Origin and in a field the transport never reads: an escape sequence, BEL, DEL, and an
      // octet past ASCII, written as the one octet 0xE9; Node's parser answers the first three
      const fields = [
        'Origin: http://a.example\u001B[2J\r\n',
        'X-Other: a\u0007b\r\n',
        'Origin: http://a.example\u007F\r\n',
        'Origin: http://café.example\r\n',
        'X-Other: café\r\n',
        `X-Other: ${Buffer.from('café', 'utf8').toString('latin1')}\r\n`,
      ];
      const answers: unknown[] = [];

      // each from a page the server names besides, which none of them names
      for (const field of fields) {
        for (const origin of ['', 'Origin: http://a.example\r\n']) {
          const { answer, fields: carried } = await rawAnswerOf(
            port,
            rawConnectOf(authority, `${origin}${field}`)
          );

          answers.push([
            ...answer,
            ...PATH_FIELDS.filter((name) => {
              return carried.has(name);
            }),
          ]);
        }
      }

      expect(answers).toEqual(
        fields.flatMap(() => {
          return [
            [400, null],
            [400, null],
          ];
        })
      );
      expect(refusals).toEqual([]);
      expect(namesOf(started.events, 'connection')).toEqual([]);

      // a tab is taken, and the origin judged as any other
      const tabbed = await rawAnswerOf(
        port,
        rawConnectOf(authority, 'Origin: http://a.example\tb\r\n')
      );

      expect(tabbed.answer).toEqual([403, HTTP_REFUSALS.ORIGIN]);
      expect(
        PATH_FIELDS.filter((name) => {
          return tabbed.fields.has(name);
        })
      ).toEqual(['cache-control', 'vary', 'x-content-type-options']);
      expect(refusals).toEqual([
        {
          address: host,
          authority,
          origin: 'http://a.example\tb',
          port: tabbed.localPort,
          reason: HTTP_REFUSALS.ORIGIN,
          status: 403,
        },
      ]);
    }
  });
});

test.describe('the fields a request carries', () => {
  test('reads a field by its first line or all of them, a count and a listen as RFC 9651 Items, and a body as its length or its coding says', () => {
    const counted = (values: string[]) => {
      return countOf(
        requestLikeOf(
          values.map((value) => {
            return [AFTER_HEADER, value] as const;
          })
        ),
        AFTER_HEADER
      );
    };
    const listening = (values: string[]) => {
      return listeningOf(
        requestLikeOf(
          values.map((value) => {
            return [LISTEN_HEADER, value] as const;
          })
        )
      );
    };
    const twice = requestLikeOf([
      ['Authorization', BEARER],
      ['authorization', 'Basic'],
    ]);

    expect(headerOf(twice, 'authorization')).toBe(BEARER);
    // a field Node keeps as an array, `set-cookie`'s, by its first line too
    expect(headerOf({ ...twice, headers: { 'set-cookie': ['a=1', 'b=2'] } }, 'set-cookie')).toBe(
      'a=1'
    );
    expect(linesOf(twice, 'authorization')).toEqual([BEARER, 'Basic']);
    expect([
      joinedOf(twice, 'authorization'),
      joinedOf(requestLikeOf([]), 'authorization'),
    ]).toEqual([`${BEARER}, Basic`, undefined]);
    expect([
      counted(['3']),
      counted(['0;p=1']),
      counted([]),
      counted(['-1']),
      counted(['1', '2']),
    ]).toEqual([3, 0, 0, undefined, undefined]);
    expect(countOf(requestLikeOf([]), AFTER_HEADER, { isRequired: true })).toBeUndefined();
    expect([listening(['?1']), listening(['?0']), listening([]), listening(['1'])]).toEqual([
      true,
      false,
      false,
      undefined,
    ]);
    expect(
      [
        [['Content-Length', '0']],
        [['Content-Length', '8']],
        [['Transfer-Encoding', 'chunked']],
        [],
      ].map((fields) => {
        return hasBody(requestLikeOf(fields as [string, string][]));
      })
    ).toEqual([false, true, true, false]);

    // a type in one line alone, and an encoding by its lines joined (spec 15.12)
    const bead = ['Content-Type', BEAD_MEDIA_TYPE] as const;

    expect(
      [
        [bead],
        [bead, ['Content-Encoding', 'IDENTITY']],
        [bead, ['Content-Type', BEAD_MEDIA_TYPE]],
        [bead, ['Content-Type', 'text/html']],
        [bead, ['Content-Encoding', 'identity'], ['Content-Encoding', 'identity']],
        [bead, ['Content-Encoding', 'identity, gzip']],
      ].map((fields) => {
        return isBeadBody(requestLikeOf(fields as [string, string][]));
      })
    ).toEqual([true, true, false, false, false, false]);
  });

  // spec 15.12; RFC 9110 §10.1.1
  test('routeExpectations owes a 100 only to a request that declares a body: none to no length, to 00, or to an HTTP/2 length of 0', () => {
    const server = new EventEmitter();
    const handed: object[] = [];

    server.on('request', (request: object) => {
      handed.push(request);
    });
    routeExpectations(server as unknown as IHTTPServerLike);
    routeExpectations(server as unknown as IHTTPServerLike);
    // a server with no emit of its own, which a test's fake may be, is left as it is
    routeExpectations({ on: server.on.bind(server) } as unknown as IHTTPServerLike);
    ignoreExpectations({ on: server.on.bind(server) });
    expect(
      [server.listenerCount('checkContinue'), server.listenerCount('checkExpectation')],
      'its listeners, a second call and a server with no emit registering none'
    ).toEqual([1, 1]);

    // what a request of `fields` meets as `event` fires: whether it is handed on, what its response
    // is written, its body awaited twice, its status, and Node's mark of a 100 still owed
    const metOn = (
      event: 'checkContinue' | 'checkExpectation',
      {
        fields,
        stream,
      }: { fields: [string, string][]; stream?: { endAfterHeaders: boolean } | undefined }
    ) => {
      const written: string[] = [];
      const request = {
        ...requestLikeOf(fields),
        ...(stream === undefined ? {} : { httpVersion: '2.0', httpVersionMajor: 2, stream }),
      };
      const response = {
        _expect_continue: true,
        statusCode: 200,
        end: () => {
          written.push('end');
        },
        writeContinue: () => {
          written.push('100');
        },
        writeHead: (status: number) => {
          written.push(`head ${String(status)}`);
        },
      } as unknown as IHTTPResponseLike & { _expect_continue: boolean; statusCode: number };

      server.emit(event, request, response);

      const isHanded = handed.includes(request);

      if (isHanded) {
        continueBody({ request, response });
        continueBody({ request, response });
      }

      return {
        isHanded,
        isOwed: response._expect_continue,
        status: response.statusCode,
        written,
      };
    };
    const continuing = ['Expect', '100-continue'] as [string, string];
    const open = { endAfterHeaders: false };

    // over HTTP/1.1: one 100 to a length past 0 or a coding, none to no length or 00, which keeps
    // its socket
    expect(
      [
        [continuing, ['Content-Length', '8']],
        [continuing, ['Transfer-Encoding', 'chunked']],
        [continuing],
        [continuing, ['Content-Length', '00']],
      ].map((fields) => {
        return metOn('checkContinue', { fields: fields as [string, string][] });
      })
    ).toEqual([
      { isHanded: true, isOwed: true, status: 200, written: ['100'] },
      { isHanded: true, isOwed: true, status: 200, written: ['100'] },
      { isHanded: true, isOwed: false, status: 200, written: [] },
      { isHanded: true, isOwed: false, status: 200, written: [] },
    ]);

    // over HTTP/2: one 100 to a stream left open with no length or one past 0, in any case; none
    // to a length of 0 or a stream its HEADERS ended
    expect([
      metOn('checkContinue', { fields: [continuing], stream: open }),
      metOn('checkExpectation', {
        fields: [
          ['Expect', '100-Continue'],
          ['Content-Length', '8'],
        ],
        stream: open,
      }),
      metOn('checkContinue', { fields: [continuing, ['Content-Length', '0']], stream: open }),
      metOn('checkContinue', { fields: [continuing], stream: { endAfterHeaders: true } }),
    ]).toEqual([
      { isHanded: true, isOwed: true, status: 200, written: ['100'] },
      { isHanded: true, isOwed: true, status: 200, written: ['100'] },
      { isHanded: true, isOwed: true, status: 200, written: [] },
      { isHanded: true, isOwed: true, status: 200, written: [] },
    ]);

    // any other value handed on as any request, owed no 100: its 417 is its transport's or its
    // gateway's to write, and one with no body keeps its socket
    expect([
      metOn('checkExpectation', { fields: [['Expect', '200-ok']] }),
      metOn('checkContinue', {
        fields: [
          ['Expect', '100-continue, foo'],
          ['Content-Length', '8'],
        ],
      }),
      metOn('checkExpectation', { fields: [['Expect', '100-continue, foo']], stream: open }),
    ]).toEqual([
      { isHanded: true, isOwed: false, status: 200, written: [] },
      { isHanded: true, isOwed: true, status: 200, written: [] },
      { isHanded: true, isOwed: true, status: 200, written: [] },
    ]);

    // an application's own listener answers the event: the request is not handed on, nor owed
    const own: object[] = [];

    server.on('checkContinue', (request: object) => {
      own.push(request);
    });
    expect(metOn('checkContinue', { fields: [continuing, ['Content-Length', '8']] })).toEqual({
      isHanded: false,
      isOwed: true,
      status: 200,
      written: [],
    });
    expect(own).toHaveLength(1);

    // a server that counts no listeners, as a test's fake may not, is taken as heard by this one
    // alone; a response with no writeContinue of its own is owed a 100 that writes nothing, and a
    // request handed on with no Expect is never judged failed
    const bare = new EventEmitter();
    const bareHanded: object[] = [];

    bare.on('request', (request: object) => {
      bareHanded.push(request);
    });
    routeExpectations({
      emit: bare.emit.bind(bare),
      on: bare.on.bind(bare),
    } as unknown as IHTTPServerLike);

    const silent = requestLikeOf([continuing, ['Content-Length', '8']]);
    const unexpecting = requestLikeOf([]);
    const silentResponse = { _expect_continue: true, statusCode: 200 };

    bare.emit('checkContinue', silent, silentResponse);
    continueBody({
      request: silent,
      response: silentResponse as unknown as IHTTPResponseLike,
    });
    bare.emit('checkExpectation', unexpecting, { _expect_continue: true, statusCode: 200 });
    expect([bareHanded, silentResponse._expect_continue]).toEqual([[silent, unexpecting], true]);
    expect([isExpectationFailed(silent), isExpectationFailed(unexpecting)]).toEqual([false, false]);
  });

  // spec 15.12; RFC 9110 §10.1.1
  test('routeExpectations owes a route’s 100 to its body’s first read, once whichever of the read and a writeContinue of its own comes first, sends a head the route set as it first reads, none once its answer began, and judges Expect for the requests it routes alone', async () => {
    // how long each client withholds its body, the route's reads and writes done by then
    const WITHHELD = 700;
    const judged: boolean[] = [];
    // the routes of a bare server: each reads its body to its end, then answers 200
    const route = (request: IncomingMessage | Http2ServerRequest, response: IRouteResponse) => {
      const answer = (): void => {
        if (!response.headersSent) {
          response.writeHead(200, { 'content-length': '0' });
        }

        response.end();
      };

      judged.push(isExpectationFailed(request));

      if (request.url === '/head') {
        answer();
        request.resume();
      } else if (request.url === '/pipe') {
        // * its head set before the body is read, then the body given back
        response.writeHead(200);
        request.pipe(response as unknown as NodeJS.WritableStream);
      } else if (request.url === '/continue-read') {
        response.writeContinue();
        request.on('data', noop);
        request.on('end', answer);
      } else {
        request.on('data', noop);
        request.on('end', answer);

        // * once the read began: Node calls `_read` before it emits `resume`
        if (request.url === '/read-continue') {
          request.once('resume', () => {
            response.writeContinue();
          });
        }
      }
    };
    const paths = ['/read', '/read-continue', '/continue-read', '/head', '/pipe'];
    // each status heard over HTTP/1.1, and those heard before the body went
    const http1 = createHTTPServer(route);
    const http2 = createHTTP2Server(route);

    routeExpectations(http1);
    routeExpectations(http2);
    await Promise.all(
      [http1, http2].map((server) => {
        return new Promise<void>((resolve) => {
          server.listen(0, host, resolve);
        });
      })
    );

    try {
      const portOn = (server: { address(): unknown }): number => {
        return (server.address() as { port: number }).port;
      };
      const overHTTP1 = async (path: string) => {
        const socket = connectTcp(portOn(http1), host);
        let text = '';
        let isClosed = false;

        socket.on('data', (chunk: Buffer) => {
          text += chunk.toString('latin1');
        });
        socket.on('error', noop);
        socket.on('close', () => {
          isClosed = true;
        });
        socket.write(
          `POST ${path} HTTP/1.1\r\nHost: ${host}\r\nExpect: 100-continue\r\nContent-Length: 2\r\n` +
            'Connection: close\r\n\r\n'
        );
        await sleep(WITHHELD);

        const before = statusesOf(text);

        socket.write('hi');
        await expect
          .poll(() => {
            return isClosed;
          })
          .toBe(true);
        socket.destroy();

        return [before, statusesOf(text)];
      };
      const session = connectHTTP2(`http://${host}:${String(portOn(http2))}`);

      session.on('error', noop);

      const overHTTP2 = async (path: string) => {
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
        stream.on('data', noop);
        stream.on('error', noop);
        await sleep(WITHHELD);

        const before = [...heard];

        stream.end('hi');
        await once(stream, 'close');

        return [before, heard];
      };

      try {
        for (const [name, over] of [
          ['HTTP/1.1', overHTTP1],
          ['HTTP/2', overHTTP2],
        ] as const) {
          const heard: string[][][] = [];

          for (const path of paths) {
            heard.push(await over(path));
          }

          // one 100 as the body is first read, whichever comes first; none to a head the route
          // wrote, which a read set before it sends at once
          expect(heard, name).toEqual([
            [['100'], ['100', '200']],
            [['100'], ['100', '200']],
            [['100'], ['100', '200']],
            [['200'], ['200']],
            [['200'], ['200']],
          ]);
        }
      } finally {
        session.close();
      }

      // a request routed whose Expect is no 100-continue alone is judged; one on a server nothing
      // routes, which its application's own listener hears, is not
      const unrouted = createHTTPServer(route);

      unrouted.on('checkExpectation', route);
      await new Promise<void>((resolve) => {
        unrouted.listen(0, host, resolve);
      });

      try {
        judged.length = 0;

        for (const server of [http1, unrouted]) {
          const socket = connectTcp(portOn(server), host);

          socket.on('error', noop);
          socket.write(
            `POST /head HTTP/1.1\r\nHost: ${host}\r\nExpect: foo\r\nContent-Length: 0\r\n` +
              'Connection: close\r\n\r\n'
          );
          socket.resume();
          await once(socket, 'close');
        }

        expect(judged).toEqual([true, false]);
      } finally {
        unrouted.close();
      }
    } finally {
      http1.closeAllConnections();
      http1.close();
      http2.close();
    }
  });
});

test.describe('an exchange that closes behind its answer', () => {
  // RFC 9112 §9.6; RFC 9113 §8.2.2
  test('closes the connection of an answer behind a body it does not read over HTTP/1, and over HTTP/2 writes no connection field and lingers no socket', () => {
    const clock = createTestClock();
    // what an exchange of `httpVersionMajor` writes, and the `finish` listeners its linger added
    const endedOver = (httpVersionMajor: number, end: (exchange: IExchangeIn) => void) => {
      const heads: [number, Record<string, string>][] = [];
      const request: IHTTPRequestLike = {
        ...requestLikeOf([['Content-Length', '8']]),
        httpVersionMajor,
        socket: Object.assign(new EventEmitter(), { destroy: noop }),
      };
      const response = Object.assign(new EventEmitter(), {
        headersSent: false,
        end: noop,
        writeHead: (status: number, headers: Record<string, string>) => {
          heads.push([status, headers]);
        },
      });

      end({ request, response: response as unknown as IHTTPResponseLike });

      return { heads, lingers: response.listenerCount('finish') };
    };

    expect(
      [1, 2].map((major) => {
        const { heads, lingers } = endedOver(major, (exchange) => {
          endClosing(exchange, { status: 413 }, { clock });
        });

        return [
          heads.map(([status, headers]) => {
            return [status, headers['connection']];
          }),
          lingers,
        ];
      })
    ).toEqual([
      [[[413, 'close']], 1],
      [[[413, undefined]], 0],
    ]);
    expect(
      [1, 2].map((major) => {
        let fields: Readonly<Record<string, string>> = {};
        const { lingers } = endedOver(major, (exchange) => {
          fields = closingOf(exchange, { clock });
        });

        return [fields, lingers];
      })
    ).toEqual([
      [{ connection: 'close' }, 1],
      [{}, 0],
    ]);
  });
});

test.describe('an exchange in its turn', () => {
  // RFC 9112 §9.3, §9.6
  test('serves an exchange at once over HTTP/2, over HTTP/1 once its answer holds its socket, and none on a socket whose write side ended', () => {
    const served: string[] = [];
    const exchangeOf = ({
      held,
      major = 1,
      socket = {},
    }: {
      held: object | null;
      major?: number;
      socket?: IHTTPRequestLike['socket'];
    }) => {
      const request: IHTTPRequestLike = { ...requestLikeOf([]), httpVersionMajor: major, socket };
      const response = Object.assign(new EventEmitter(), { socket: held });

      return { request, response: response as unknown as IHTTPResponseLike & EventEmitter };
    };
    const serving = (name: string, exchange: ReturnType<typeof exchangeOf>) => {
      inTurn(exchange, () => {
        served.push(name);
      });

      return exchange.response;
    };

    serving('HTTP/2', exchangeOf({ held: null, major: 2 }));
    serving('held', exchangeOf({ held: {} }));

    const waiting = serving('waiting', exchangeOf({ held: null }));

    serving('ended', exchangeOf({ held: {}, socket: { writableEnded: true } }));
    serving('destroyed', exchangeOf({ held: null, socket: { destroyed: true } }));

    expect(served).toEqual(['HTTP/2', 'held']);

    // * the answers before it ended, keeping its connection: Node hands it its socket
    waiting.emit('socket');

    expect(served).toEqual(['HTTP/2', 'held', 'waiting']);
  });

  // spec 15.12; RFC 9112 §9.3
  test('pauses a socket that holds more than MAXIMUM_UNSERVED_REQUESTS requests unserved, pauses it again as it resumes, and resumes it once half are left', () => {
    const served: number[] = [];
    const waiting = pausableOf();
    const responses = Array.from({ length: MAXIMUM_UNSERVED_REQUESTS + 1 }, (_, index) => {
      return unservedOn(waiting.socket, () => {
        served.push(index);
      });
    });

    // * past the bound its read stops, and the socket is kept
    expect(waiting.state).toEqual({ destroys: 0, isPaused: true, pauses: 1, resumes: 0 });

    // Node resumes it as it hands on a request it parsed: paused again
    waiting.socket.resume();

    expect([waiting.state.isPaused, waiting.state.pauses]).toEqual([true, 2]);

    // served, each counted off, in turn; paused until half are left, 16, then resumed
    for (const response of responses.slice(0, MAXIMUM_UNSERVED_REQUESTS / 2)) {
      response.emit('socket');
    }

    expect(waiting.state.isPaused).toBe(true);

    responses[MAXIMUM_UNSERVED_REQUESTS / 2]?.emit('socket');

    expect(waiting.state).toEqual({ destroys: 0, isPaused: false, pauses: 2, resumes: 2 });
    expect(served).toEqual(
      Array.from({ length: MAXIMUM_UNSERVED_REQUESTS / 2 + 1 }, (_, index) => {
        return index;
      })
    );

    // no longer held: a resume of Node's leaves it read
    waiting.socket.resume();

    expect([waiting.state.isPaused, waiting.state.pauses]).toEqual([false, 2]);
    waiting.socket.emit('close');
  });

  // spec 15.12; RFC 9112 §9.6
  test('holds a socket paused past MAXIMUM_UNSERVED_REQUESTS behind an answer that closes its connection, serving none', () => {
    const served: number[] = [];
    const closing = pausableOf({ writableEnded: true });
    const responses = Array.from({ length: MAXIMUM_UNSERVED_REQUESTS + 1 }, (_, index) => {
      return unservedOn(closing.socket, () => {
        served.push(index);
      });
    });

    expect(closing.state).toEqual({ destroys: 0, isPaused: true, pauses: 1, resumes: 0 });

    // never served, so never resumed by Bead: Node's resume is paused again
    for (const response of responses) {
      response.emit('socket');
    }

    closing.socket.resume();

    expect([served, closing.state.isPaused, closing.state.destroys]).toEqual([[], true, 0]);
    closing.socket.emit('close');
  });

  // spec 15.12
  test('destroys the socket whose request would take the requests unserved across sockets past UNSERVED_REQUESTS_BUDGET, and releases the count of a socket that closes', () => {
    const sockets: ReturnType<typeof pausableOf>[] = [];
    const served: number[] = [];
    // the answers held on the first socket, which a fake hands their socket after it closed
    const firstHeld: EventEmitter[] = [];
    let held = 0;

    try {
      // * sockets of 32 each, until one is destroyed rather than hold its request; past the budget, a
      // reader that never refuses fails below rather than run on
      for (let isRefused = false; !isRefused && held <= UNSERVED_REQUESTS_BUDGET;) {
        const each = pausableOf();

        sockets.push(each);

        for (let index = 0; index < MAXIMUM_UNSERVED_REQUESTS && !isRefused; index += 1) {
          const response = unservedOn(each.socket, noop);

          if (sockets.length === 1) {
            firstHeld.push(response);
          }

          isRefused = each.state.destroys > 0;
          held += isRefused ? 0 : 1;
        }
      }

      // ! the total is the process's, which a test before this one in its worker may hold part of:
      // the budget is met at or before this test's own count reaches it, then exactly
      expect(held).toBeLessThanOrEqual(UNSERVED_REQUESTS_BUDGET);
      expect(sockets.at(-1)?.state.destroys).toBe(1);

      // a socket that closes releases its whole count: as many places, and none more
      sockets[0]?.socket.emit('close');

      // its requests' answers that come after count nothing more off
      for (const response of firstHeld) {
        response.emit('socket');
      }

      const next = pausableOf();

      sockets.push(next);

      for (let index = 0; index < MAXIMUM_UNSERVED_REQUESTS; index += 1) {
        unservedOn(next.socket, () => {
          served.push(index);
        });
      }

      expect(next.state.destroys).toBe(0);

      const past = pausableOf();

      sockets.push(past);

      const refused = unservedOn(past.socket, () => {
        served.push(-1);
      });

      expect(past.state.destroys).toBe(1);

      // the request it refused is never served
      refused.emit('socket');

      expect(served).toEqual([]);
    } finally {
      for (const { socket } of sockets) {
        socket.emit('close');
      }
    }
  });
});
